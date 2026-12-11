# Plan: user-owned data (Flarepunk stores no user data)

Status: implemented and deployed (v0.1.0, 2026-12-09). Open: the idle refresh-token lifetime (the 24 h re-run of `scripts/oauth-public-client-test.mjs` refreshed with HTTP 200 on 2026-12-10; the 7 d re-run is pending, and the daily cron refresh covers it meanwhile), the leftovers only the operator can remove — the superseded OAuth clients "Flarepunk Dashboard", "Flarepunk MCP" and "flarepunk-local", the "flarepunk-phase0-test (delete me)" client after 2026-12-17, and the dead `cloudflare_oauth_client_publisher=d636d6436c816e26b27f4716506b1c26` TXT record, all listed in `artifacts/ops/cleanup.json` — and the CI release token, which is account-scoped because Cloudflare rejected bucket-level scoping. Decisions from 2026-12-09 are folded in, along with the fixes from the DeepSeek review (`user-owned-data.review.md`). Scope: data plane in the user's account, no operator-held Cloudflare credentials, no operator-readable project data, first-connect provisioning, schema and runtime versioning, and MCP in the user's account.

Greenfield: there are no existing hosted users, so there is no data migration from the cloud D1.

## Goal

Flarepunk's own infrastructure keeps no user data and no Cloudflare credentials at rest. Record contents never pass through it. The one stated exception is the **feedback form**. The user's Projects, settings, activity, cache and Cloudflare grant live in their own Cloudflare account. On first connect, Flarepunk deploys a runtime Worker and its storage there.

## Target architecture

```
app.flarepunk.com (static dashboard, hosted by Flarepunk, same for everyone)
   │
   ├── first connect only ──► provisioner (stateless, on Flarepunk)
   │                             └─ creates resources in the user's account, then forgets
   │
   └── everything else ─────► flarepunk-runtime.<sub>.workers.dev  (user's account)
                                 ├─ D1  flarepunk-data   (store of record)
                                 ├─ KV  flarepunk-cache  (infra map, screenshots, previews)
                                 └─ Cloudflare API (via the user's rotating OAuth grant)

AI agents ──────────────────► flarepunk-mcp.<sub>.workers.dev/mcp ──service binding──► runtime
```

### Hosted by Flarepunk

| Component | What it does | Stores |
|---|---|---|
| `app.flarepunk.com` | Static dashboard. Runs in the browser and calls the user's runtime. | Nothing per user |
| Provisioner | First connect: exchanges the OAuth code, creates the resources, deploys the Workers, hands the grant to the runtime | Nothing. Tokens are held in memory for seconds, and no logs include query strings or tokens. |
| `releases.flarepunk.com` | Signed release manifest plus the runtime and MCP bundles | Nothing per user |
| Feedback endpoint | Feedback form | Message, submitted context, email (disclosed) |
| `mcp.flarepunk.com` (opt-in) | Stateless relay to the user's MCP Worker, for an easy URL | Nothing. The data hop is disclosed. |

### In the user's account (all named with the `flarepunk-` prefix)

| Resource | Purpose |
|---|---|
| Worker `flarepunk-runtime` | The user's API: dashboard backend, `/v1` operations, MCP handler, OAuth refresh, migrations, retention cron, self-update, Browser Run screenshots |
| Worker `flarepunk-mcp` | Thin MCP front door. It forwards to the runtime over a service binding. |
| D1 `flarepunk-data` | Projects, resources, previews, repos, activity, members, settings, the grant, `schema_migrations` |
| KV `flarepunk-cache` | Infra map cache, preview metadata, screenshot JPEGs. Always rebuildable from D1 and the Cloudflare API. |

### How the pieces talk

- **Browser to runtime:** HTTPS over the public internet. The runtime's CORS allowlist is `https://app.flarepunk.com` only. The browser authenticates with a short-lived runtime bearer token held in memory and renewed silently. No cookies, because browsers block third-party cookies on `*.workers.dev`.
- **Runtime to its storage:** Worker bindings inside Cloudflare. D1 and KV have no public endpoint.
- **Runtime to the Cloudflare API:** HTTPS, using an access token from the user's grant.

## Phase 0: token custody (blocking)

### Findings (researched 2026-12-09)

| Question | Finding | Confidence |
|---|---|---|
| Can a client have no secret? | Yes. A **public client** (`token_endpoint_auth_method: "none"` plus PKCE S256) is officially supported and can include the `refresh_token` grant. | Documented |
| Can it refresh without a secret? | **Yes.** Our own public test client: exchange plus 2 refreshes with only `client_id`, all 200 (2026-12-09). | **Verified** |
| Do refresh tokens rotate? | Yes, on every refresh. Reuse is accepted for about 30 s; **reuse at 60 s revokes the whole chain**. | **Verified** |
| Token lifetimes | Access token: 3600 s (measured). Idle refresh-token lifetime: a refresh after **24 h idle** returned 200 (2026-12-10); 7 d not yet measured. | Partly measured |
| Can the browser call `api.cloudflare.com`? | **No.** There is no CORS on the API. The token endpoint does answer preflight. | Verified by probe |
| Can we mint an API token instead? | `user-api-tokens.write` exists (Oct 2026), but it is sensitive and creates a *user*-owned token. Not used. | Documented |

Public client vs confidential client: a **confidential** client (what we have now) has a client secret that must stay on a server we control, so every token refresh would have to go through Flarepunk. A **public** client has no secret and uses PKCE instead, so the user's runtime can refresh its own grant.

### Decision: a public client, with the runtime owning refresh

1. **Register a new public OAuth client:**
   - `token_endpoint_auth_method: none`
   - grants `authorization_code` and `refresh_token`
   - redirect `https://app.flarepunk.com/callback`, plus `http://localhost:5173/callback` on a separate dev client
   - Promoting it to public needs `flarepunk.com` domain verification. This can't be undone.
2. **Returning sign-in (no Flarepunk server involved):**
   - The dashboard creates a PKCE verifier and `state`, then redirects to Cloudflare.
   - On `/callback`, it POSTs `{code, verifier}` to the runtime.
   - The runtime exchanges these server-side, checks that the Cloudflare user is the owner, stores the rotated refresh token in D1, and returns a runtime bearer token.
3. **First connect (the one disclosed hop):** the runtime doesn't exist yet, and the browser can't call the Cloudflare API, so the **provisioner** does the following:
   - exchanges the code
   - creates or maps the resources (Phase 1)
   - deploys the Workers
   - hands the refresh token to the runtime's one-time `/install` endpoint
   - then forgets everything. It writes nothing, and no request or token reaches its logs.
4. **New browser, no remembered runtime URL:** the user pastes the URL, or the provisioner runs a stateless lookup with the same disclosed hop: `GET /accounts/{id}/workers/subdomain`, which gives `flarepunk-runtime.<sub>.workers.dev`.
5. **Refresh safety in the runtime:**
   - Only one refresh at a time, enforced by a D1 lease row acquired with a conditional upsert (see the Phase 3 lock).
   - Persist the new refresh token *before* using the new access token.
   - On `invalid_grant`, set `reconnect_required` and never retry with the old token.
   - The daily cron refreshes the grant even if no one uses the dashboard, so it never reaches an idle-expiry limit.
6. **Keys:**
   - The runtime generates `BOOTSTRAP_TOKEN` and the field sealing key itself, inside `/install`, with `crypto.getRandomValues`.
   - The provisioner never sees them.
   - `/install` only works once. After an owner exists, it returns `410`.

### Live tests (run 2026-12-09)

- [x] **Secretless refresh works on Cloudflare's token endpoint (strong evidence).** Wrangler is a public PKCE client.
  - Its refresh request (`workers-auth/src/token-exchange.ts`) sends only `grant_type`, `refresh_token` and `client_id`, with no secret.
  - On this machine it refreshed an expired grant (`wrangler whoami` at 16:40Z).
  - The refresh token **rotated** (sha prefix `2e5550…` → `f0152b…`), and the new access token lasts **1 h** (expires 17:40Z).
  - This is a Cloudflare-owned client, so our own self-managed public client still gets one confirmation run (below).
- [x] **Every scope we request exists and is grantable to self-managed clients.** All 58 `OAUTH_SCOPES` match `GET /oauth/scopes` (408 scopes in the catalog). This includes `workers-scripts.edit`, `d1.write`, `workers-kv-storage.write` and `browser-rendering.write`. Scopes are attached to the client, not to the client type, so a public client can request the same set.
- [x] **The `workers.dev` subdomain exists.** The test account returned `mark-29f`, so the runtime would be at `flarepunk-runtime.mark-29f.workers.dev`. Provisioning still handles a missing subdomain (`PUT /accounts/{id}/workers/subdomain`) as a safety net.
- [x] **The access-token lifetime is short.** It was 1 h for Wrangler and 16 h in one third-party report. The runtime refreshes on demand, so either value works.
- [x] **Our own public client works end to end (2026-12-09, 16:4x UTC).**
  - **Setup:** a private test client `flarepunk-phase0-test` was created through `POST /oauth_clients` with `token_endpoint_auth_method: none`. Cloudflare returned **no secret** and added `offline_access` automatically.
  - **Flow:** PKCE code exchange, then refresh #1, then refresh #2, all with only `client_id`. All returned 200.
  - **Tokens:** they rotated on every call, and the full scope set (including `workers-scripts.edit` and `d1.write`) was granted. The access token's `expires_in` is 3600 s.
  - **API check:** the access token worked on `GET /accounts`.
- [x] **Reusing an old refresh token is fatal after a short grace window.**
  - **Within the window:** a reuse immediately, and again at +30 s, returned 200. The immediate retry gave back the *same* tokens (Hydra's grace period).
  - **Outside the window:** a reuse at **+60 s returned `400 invalid_grant` and revoked the whole chain**. The newest refresh token also failed afterwards.
  - **Conclusion:** the grace window is roughly 30–60 s. Any refresh race or replay outside it logs the user out, so the single-flight lease and "persist before use" are **required**, not optional. Treat `invalid_grant` as `reconnect_required` immediately.
- [ ] **Idle refresh-token lifetime (test started 2026-12-09; 24 h check passed 2026-12-10).**
  - **24 h:** the saved grant had idled 24 h, and refresh #1 returned **HTTP 200** with only `client_id`, with a rotated refresh token.
  - **Still open:** the 7 d re-run (`node scripts/oauth-public-client-test.mjs`) is pending. Until it passes, the runtime's daily cron refresh is what keeps the grant from idling for more than a day.

## Phase 1: first connect and provisioning

### Account choice

Cloudflare's consent screen (since April 2026) lets the user choose which accounts to authorize.

- Provision into the account they authorized.
- If they authorized more than one, ask which account to use.
- Remove the current `firstAccount` auto-pick from the callback (`apps/cloud/src/connect.ts`).
- Each Cloudflare account gets its own runtime. To switch accounts, sign in again and choose the other account.

### Sign-in copy (`apps/dashboard/src/screens/connect.tsx`)

On first connect, before the redirect:

> **Your data stays in your Cloudflare account.** On first connect, Flarepunk sets up a small backend in the account you choose: two Workers (`flarepunk-runtime`, `flarepunk-mcp`), a D1 database (`flarepunk-data`) and a KV namespace (`flarepunk-cache`). Your projects, settings and activity are stored there, not on Flarepunk servers. It's designed to run comfortably within Cloudflare's free tier, and you can delete it any time.

- Add a **What we create** disclosure that lists the resources, the scopes requested, and why `workers-scripts.edit`, `d1.write` and `workers-kv-storage.write` are needed. Link it to the privacy page.
- **Remove copy that becomes false:**
  - `:329` "Flarepunk does not deploy or change that account"
  - `:434` "This grant can read"
  - `:452` "Read-only OAuth"
  - the read-only `access` list
  - the hardcoded "of 4" step counter

### Progress steps

| # | Step | Detail while active | Actor and call |
|---|---|---|---|
| 1 | Authorize | "Approve access in Cloudflare." | Browser → Cloudflare |
| 2 | Choose account | account name | Provisioner: `/accounts` |
| 3 | Create storage | "Creating `flarepunk-data` and `flarepunk-cache`…" | Provisioner: `POST .../d1/database`, `POST .../storage/kv/namespaces` |
| 4 | Install backend | "Deploying `flarepunk-runtime` vX.Y.Z (sha256 …)" | Provisioner: script upload with D1, KV and Browser Run bindings, and a cron trigger |
| 5 | Prepare database | "Applying N migrations." | Runtime, on `/install` (owner-only after that) |
| 6 | Connect agents | "Deploying `flarepunk-mcp`." | Provisioner: script upload with a service binding to the runtime |
| 7 | Workers listed / Link | existing behaviour | Runtime |

- `progressFor()` becomes data-driven instead of using four fixed steps.
- On a returning connect, steps 3–6 collapse into **Checking your backend**, which runs the Phase 3 update check.

### Resource mapping (the `flarepunk-` prefix)

- Every resource uses the fixed name above. The Workers carry the script tag `flarepunk`.
- `/install` writes the `installation_id` marker to D1 `settings`, KV key `__flarepunk`, and a plain-text Worker var.
- **When a resource already exists, try to map it:**
  - **Marker matches:** reuse it.
  - **No marker, but it looks like ours:** this covers a D1 with the runtime schema, or a Worker with the `flarepunk` tag. Adopt it after one confirmation in the UI.
  - **No marker, and it doesn't look like ours:** stop and ask the user. Never overwrite.
- **Idempotent and resumable:** each step checks first, then creates. A rerun continues from the first incomplete step.
- **Self-hosted runtimes** (the current `apps/runtime` D1 is named `flarepunk`): accept them through the same "looks like ours" mapping.

## Phase 2: move the backend into the runtime

1. Port the `/cloud/v1/connect/*` handlers from `apps/cloud` into `apps/runtime`. The token comes from the runtime's own grant instead of a sealed cloud row.
2. Fold the cloud tables that still matter into the runtime schema: `projects`, `project_resources`, `project_previews`, `project_repos`, `activity`, and an `owner` row in `members`. Shipped as one baseline migration (`packages/core/migrations/runtime/0001_init.sql`), with no `ai_consents` and no second feed table: the `/v1` feed reads sealed `activity`.
   - Orgs, invites and teammates are **out of scope**. The org belongs to whoever created it, in their account.
3. Put the infra map cache in `flarepunk-cache` KV instead of the cloud D1 `infra_cache` table.
4. **Sealing:** drop `TOKEN_ENCRYPTION_KEY`. Keep optional field sealing under the key the runtime generated, so a leaked D1 export on its own doesn't expose project details.
5. **Screenshots** (`apps/connect` moves into the runtime as a Browser Run binding):
   - **Cache in KV:** store the JPEG in `flarepunk-cache` with a 24-hour TTL. Serve a stale copy while it refreshes in the background.
   - **Free-plan limits:** the free plan allows 10 browser-minutes a day and 3 concurrent browsers. Allow one capture per preview at a time. On `429 Browser time limit exceeded`, serve the cached image or the skeleton.
   - **KV writes:** screenshot writes count against KV's free limit of 1,000 writes a day. Only rewrite a screenshot when it has actually changed.
6. **Public exposure hardening:** the runtime is on a public URL and holds the user's grant.
   - **Auth everywhere:** every route except `/health`, `/install` (single-use) and the OAuth endpoints requires a runtime bearer.
   - **Client registration:** dynamic registration at `/oauth/register` accepts only loopback and known client redirect URIs.
   - **Consent:** `/oauth/authorize` gets a real identity step and a consent step, so MCP clients can authorize through a browser.
   - **Rate limits:** apply per-IP and per-subject limits on auth endpoints, replacing cloud's `callbackHits`.
7. **Retention:** port `apps/cloud/src/retention.ts` into the runtime's own cron trigger. It deletes expired OAuth rows and activity older than 90 days.
8. **Boundary checks:** extend `scripts/check-boundaries.mjs` so that `apps/runtime` is in `roots` and is covered by the `sealField` scan and the token-path allowlist. Widen the `localStorage` rule deliberately for the non-secret `runtimeUrl` key only, and add a test for it.

## Phase 3: versions, schema and auto-update

### Releases and signing

- **Each release publishes `manifest.json`:** the version, schema version, sha256 of the runtime and MCP bundles, and the minimum dashboard version.
- **Signing:** CI signs the manifest. Use Sigstore keyless signing tied to the GitHub Actions workflow, or an Ed25519 key held only in CI secrets. Shipped as Ed25519 under the key `prod-2026-12`, whose private half exists only as the `RELEASE_SIGNING_KEY` secret and in the operator's offline backup (`docs/releases.md`).
- **Verification:** every runtime ships the public key, or the expected Sigstore identity, and refuses any manifest that fails verification. A compromised `releases.flarepunk.com` therefore can't push code into users' accounts.
- **Key loss:** if the signing key is lost or leaked, ship a release that rotates the embedded key. This must be signed by the old key while it is still trusted. Document the procedure.

### Auto-update (the default, no approval prompt)

1. **When it runs:** on dashboard load (`GET /health`) and on a daily cron.
2. **Check:** the runtime fetches the manifest, verifies the signature, and compares versions.
3. **If newer:**
   - download the bundles and check their sha256
   - re-upload `flarepunk-runtime` and `flarepunk-mcp` through the Cloudflare Workers script upload API, using the runtime's own grant (`workers-scripts.edit`)
   - keep all bindings, vars and cron triggers the same
4. **After upload:** the new code runs pending migrations on its first request.
5. **On failure:** keep the old version and show a warning when the user next loads the dashboard. Never leave the account half-updated: upload the MCP Worker only after the runtime has migrated.

### Schema ledger and migrations

- **One ledger:** `schema_migrations(version, name, checksum, applied_at)`.
- **Drop Wrangler's ledger:** `migrations_dir` is gone from `apps/runtime/wrangler.json`; `schema_migrations` is the only ledger and the runtime creates it itself. There is no backfill from Wrangler's `d1_migrations`: the runtime is greenfield, so no database was ever migrated by Wrangler. (`packages/cli`'s `init` still calls `wrangler d1 migrations apply` and needs that call removed; `docs/install.md` records the manual finish.)
- **Migrations are bundled:** the SQL is built into the runtime, and its checksums are listed in the manifest.
- **Lock:** take a lease with a conditional upsert:
  ```sql
  INSERT INTO settings(key, value) VALUES('migration_lock', ?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value
  WHERE json_extract(settings.value, '$.expires') < ?
  ```
  - The lease is held only if `meta.changes === 1`.
  - It lasts 5 minutes. Re-check that we still own it before each migration.
  - On failure, release it and set `migration_failed`.
- **Atomic:** each migration runs in a single D1 batch together with its `schema_migrations` insert.
- **Checksum mismatch:** stop, refuse writes, and show support guidance.
- **Backup:** take a D1 Time Travel bookmark before migrating. Store it in `settings` and return it to the dashboard, which shows it in Settings.
- **Expand/contract only:** migration N must work with runtime N−1, because a tab that is already open may still be running old code.
- **Never downgrade:** a runtime that is older than the schema refuses writes.

### The dashboard while signed in

- Poll `/version.json` every 5 minutes and when the tab regains focus. Also treat any `409 contract_upgrade_required` or `schema_ahead` response from the runtime as a trigger.
- **Additive change:** show a non-blocking banner: "A new version is ready. **Update & reload**." Clicking it triggers the runtime update, then reloads.
- **Breaking change:** block writes and show a modal with **Update now**. Reads keep working. Unsaved form state is stashed under a single allowlisted `sessionStorage` key and restored after the reload.
- **Versions:** the dashboard declares `requires: { runtime: ">=X.Y", schema: N }`. `CONTRACT_VERSION` stays as a fallback.

## Phase 4: cloud becomes stateless

- **Delete user data from `apps/cloud`:**
  - the user-data tables (`connections`, `cf_connections`, `infra_cache`, `projects*`, `activity`, `accounts`, orgs, memberships, invites)
  - `retention.ts`, `seal-legacy.ts`, `session-crypto.ts`
  - the `PROJECT_LIVE` Durable Object and `TOKEN_ENCRYPTION_KEY` (the namespace was deleted on 2026-12-09 with a `deleted_classes` migration in the operator's production config; greenfield, so no hosted users were migrated)
- **What remains on Flarepunk:**
  - the provisioner (stateless)
  - the release manifest and bundles
  - static `templates`, which ship with the release
  - the `feedback` table, the only user data, and disclosed
  - the optional `mcp.flarepunk.com` relay
- **Logs:** turn off query-string and body logging on the provisioner and the relay.
- **Boundary check:** `check-boundaries.mjs` asserts that `apps/cloud` binds only an explicit operator-table allowlist (`feedback`) and has no KV, R2 or DO bindings.
- **Docs:** rewrite `docs/privacy.md` and the README privacy section from `user-owned-data.privacy-statement.md`. Add the feedback disclosure and the softened free-tier wording.

## MCP

- **Default URL:** `https://flarepunk-mcp.<sub>.workers.dev/mcp`. Prefixed names are consistent and can't collide with the user's own Workers. On `workers.dev`, the URL is `<worker-name>.<subdomain>`, so a bare `mcp.<sub>` would need a Worker named just `mcp`.
- **Copy button:** the dashboard shows the exact URL with a copy button.
- **Easy URL (opt-in):** `mcp.flarepunk.com` stays as a stateless relay, with the data hop disclosed.
- **Before agents can rely on it:** the Phase 2 item 6 OAuth fixes must be done first.

## Out of scope (not implemented yet)

- teammates and invites across accounts
- billing and entitlements
- one-click "remove Flarepunk" from the account
- migrating existing hosted users (greenfield)

## Risks

1. **The update path is the largest trust point.** The runtime has `workers-scripts.edit`. A leaked signing key, or a malicious release, would run in every account. Mitigations: keyless signing, a reproducible build, and a public release log (Sigstore Rekor).
2. **The dashboard JS is served by Flarepunk.** A tampered dashboard could misuse the in-memory runtime token. Mitigations: SRI on assets, published build hashes, and a reproducible build.
3. **The first-connect hop.** The provisioner sees the grant once. It must stay stateless and unlogged, and this is enforced by the boundary check.
4. **Refresh-token chain loss.** A refresh race, or a retry with an old token, forces a reconnect. Mitigated by the single-flight lease.
5. **Free-tier wording.** Normal use is far below the limits. The tightest are D1 writes (100k a day), KV writes (1,000 a day) and Browser Run (10 minutes a day). Keep the claim soft: "designed to run comfortably within".
