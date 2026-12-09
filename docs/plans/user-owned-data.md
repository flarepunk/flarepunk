# Plan: user-owned data (Flarepunk stores nothing)

Status: draft for review. Scope: enhancements #1 (data plane in the user's account), #2 (no operator-held Cloudflare credentials) and #4 (no operator-readable project data), plus first-connect provisioning and schema management.

## Goal

After this change, Flarepunk's own infrastructure keeps no user data and no Cloudflare credentials at rest, and record contents never pass through it. Everything a user owns (projects, orgs, members, activity, the infra cache and the Cloudflare grant) lives in their own Cloudflare account, in a D1 database and a runtime Worker that Flarepunk deploys there on first connect.

## Target architecture

```
Browser (dashboard)
   │  1. sign-in redirect only
   ├──────────────► flarepunk cloud (stateless: OAuth code exchange + release manifest)
   │
   │  2. everything else
   └──────────────► runtime Worker in the user's account ──► Cloudflare API
                       ├─ D1 "flarepunk"   (projects, orgs, members, activity, cache, schema_migrations)
                       └─ secrets          (Cloudflare refresh token, session signing key)
```

- **flarepunk cloud** handles only the OAuth redirect and code exchange, because the OAuth client secret and the registered redirect URI belong to Flarepunk. It hands the result to the user's runtime and keeps nothing. It also serves the signed release manifest (runtime bundle hash and migrations).
- **runtime** (`apps/runtime`, which already exists) becomes the backend for both the dashboard and MCP. The ~120 `/cloud/v1/connect/*` routes move into it.
- **dashboard** stays at `app.flarepunk.com` as the single, Flarepunk-hosted UI. The runtime serves no UI. After sign-in, the dashboard learns the user's runtime URL and calls it cross-origin (CORS allowlist: `app.flarepunk.com`) with a short-lived bearer token held in memory, not a cookie, because browsers block third-party cookies on `*.workers.dev`.

## Phase 1: first-time connect and provisioning

### Sign-in screen copy (`apps/dashboard/src/screens/connect.tsx`)

Before the Cloudflare redirect, and only on first connect (no runtime found), show:

> **Your data stays in your Cloudflare account.** On first connect, Flarepunk creates a small D1 database and a Worker named `flarepunk-runtime` in the account you choose. Your projects, team and activity are stored there, not on Flarepunk servers. Both fit Cloudflare's free tier. You can delete them any time.

Add a "What we create" disclosure that lists the D1 name, the Worker name, the required scopes and a link to `docs/privacy.md`.

### Progress steps (replace the current 4-step list)

| # | Step | Detail shown while active | Cloudflare call |
|---|---|---|---|
| 1 | Authorize | "Approve access in Cloudflare." | OAuth redirect |
| 2 | Account selected | account name | `/accounts` |
| 3 | Create database | "Creating D1 `flarepunk` in your account." | `POST /accounts/{id}/d1/database` (`d1.write`) |
| 4 | Install runtime | "Deploying `flarepunk-runtime` (vX.Y.Z, sha256 …)." | Upload script with D1 binding plus secrets (`workers-scripts.edit`) |
| 5 | Prepare schema | "Applying N migrations." | Runtime `POST /admin/migrate` |
| 6 | Workers listed / Link | (existing behaviour) | via runtime |

On a returning connect, steps 3–5 collapse into one "Checking your runtime" step, which runs the upgrade check from Phase 3.

### Provisioning rules

- **Idempotent and resumable.** Look up an existing D1 database and Worker by name plus a marker setting (`settings.installation_id`) before creating anything. A rerun after a failure picks up at the first incomplete step.
- **Use D1 only, no KV.** D1 already covers projects, members, activity and the infra cache. KV would add a scope, a resource and eventual-consistency bugs for no gain. Revisit only if infra-cache read latency becomes a measured problem.
- **Runtime URL.** Use the account's `workers.dev` subdomain (`GET /accounts/{id}/workers/subdomain`), or create one if the account has none.
- **Secrets.** Write the refresh token, the session signing key and `installation_id` with `PUT /scripts/{name}/secrets`. Cloud discards them after this call.
- **Naming collisions.** If a `flarepunk` D1 or `flarepunk-runtime` Worker exists without our marker, stop and ask. Never overwrite it.

## Phase 2: move data and routes into the runtime

1. Port the `/cloud/v1/connect/*` handlers from `apps/cloud` to `apps/runtime`. They already take a token plus an account id, so the main change is where the token comes from.
2. Merge the cloud D1 tables that still matter (`projects`, `project_resources`, `project_previews`, `project_repos`, `activity`, `infra_cache`, orgs, memberships, invites) into the runtime schema as a new migration series.
3. Drop operator-key sealing (`TOKEN_ENCRYPTION_KEY`). Data at rest is in the user's own D1, so the operator can't read it. Keep optional field sealing under a runtime-held key so a leaked D1 export on its own doesn't expose details.
4. Move `apps/connect` (screenshots) into the runtime as an optional binding. It is skipped if the account has no Browser Run.
5. **Migrating existing hosted users.** On their next sign-in, provision the runtime, copy their rows from the cloud D1 into their D1 over a one-time authenticated call, verify the row counts, then delete the cloud rows. After a deadline, delete any remaining cloud data.

## Phase 3: schema and runtime version management

Flarepunk keeps the schema definition in the **release**, not in a database. Migrations stay in `packages/core/migrations/runtime`, are bundled into the runtime Worker, and are listed in a signed release manifest. Flarepunk doesn't need a database for this.

### Versions

- `RUNTIME_VERSION` (semver) and `SCHEMA_VERSION` (the highest migration number) are compiled into the runtime.
- Each user's D1 has a `schema_migrations(version, name, checksum, applied_at)` table.
- The dashboard declares `requires: { runtime: ">=X.Y", schema: N }`. This replaces the single `CONTRACT_VERSION` integer, although the header can stay as a fallback.

### On load (sign-in or page load)

1. The dashboard calls `GET runtime/health`, which returns `{ runtimeVersion, schemaVersion, pending }`.
2. **Pending migrations, current runtime.** The runtime applies them automatically before serving data. The dashboard shows "Updating your database…" as a step.
3. **Runtime older than the dashboard requires.** The dashboard asks the runtime to self-update:
   - The runtime fetches the release manifest, checks its signature and bundle sha256, and uploads the new bundle to itself (`workers-scripts.edit` with its own token).
   - The new code then runs step 2.
   - Show this as "Updating Flarepunk in your account (vA → vB)". If the user's settings require manual approval, show an approval prompt instead.

### While signed in

- The dashboard polls `/version.json`, which has the dashboard build id, every 5 minutes and when the tab regains focus.
- Any runtime response of `409 contract_upgrade_required` or `schema_ahead` triggers the same path.
- **Additive (non-breaking) update:** show a non-blocking banner: "A new version is ready. **Update & reload**." Clicking it runs the runtime update if needed, then reloads.
- **Breaking update:** block writes and show a modal with "Update now". Reads keep working. Unsaved form state is stashed in `sessionStorage` and restored after the reload.

### Migration safety

- **Expand/contract only.** Migration N must keep working with runtime N-1, so an old open tab doesn't break. Columns are dropped only in a later release, once nothing reads them.
- **Lock.** Only one migrator runs at a time. Use `INSERT INTO settings(key='migration_lock', value=<id+expiry>)` with a lease of about 60 s. Other callers wait and poll `/health`.
- **Atomic per migration.** Each migration is a D1 batch together with its `schema_migrations` insert.
- **Checksums.** If an applied migration's checksum doesn't match the bundled one, stop and show support guidance. Never re-run it.
- **Backup.** Capture a D1 Time Travel bookmark before migrating and store it in `settings.last_premigration_bookmark`. Restoring is a documented one-command action.
- **Never downgrade.** A runtime older than the schema refuses writes and asks to update.

## Phase 4: make cloud stateless

- Delete the cloud D1 tables, retention cron, `seal-legacy.ts`, the `PROJECT_LIVE` Durable Object and `TOKEN_ENCRYPTION_KEY` once Phase 2 migration completes.
- Turn off request logging that includes query strings on the OAuth callback (the code is in the URL).
- Extend `scripts/check-boundaries.mjs` so it fails if `apps/cloud` has any D1, KV, R2 or DO binding, or any `waitUntil` write.
- Update `docs/privacy.md` and the README privacy section with the new posture statement.

## Open questions and risks (pre-review)

1. **Token refresh needs the client secret.** Cloudflare OAuth refresh requires Flarepunk's confidential `client_secret`, which can't live in every user's runtime. Options:
   - (a) A stateless refresh relay in cloud: the runtime sends the refresh token, and cloud adds the secret and returns new tokens without storing them. Tokens transit Flarepunk at each refresh.
   - (b) A public client with PKCE, if Cloudflare supports it.
   - (c) During provisioning, mint an account-owned API token and never refresh. It's unclear whether OAuth scopes allow token creation.
2. **Authenticating the browser to the runtime.** The OAuth redirect lands on cloud, not on the runtime. Cloud would need to pass a one-time handoff to the runtime. The dashboard stays on `app.flarepunk.com`, so the runtime issues short-lived bearer tokens (in memory, renewed silently) rather than cookies. Cloud's handoff must not be usable to mint runtime tokens for someone else's account.
3. **Teammates on other Cloudflare accounts.** An org's data lives in one account. Invited members need an identity the runtime can verify without Flarepunk: their own Cloudflare login via cloud's handoff, or passkeys registered at the runtime.
4. **Hosted MCP.** Agents would point at the user's runtime `/mcp`, since the runtime already has OAuth + PKCE. The hosted MCP URL goes away.
5. **The runtime having update and teardown power over itself** is a large blast radius if the release-signing key leaks.
