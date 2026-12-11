# Privacy and security posture

Flarepunk's servers keep no project data and no Cloudflare credentials. Your projects, activity and Cloudflare grant live in a small backend that Flarepunk sets up in your own Cloudflare account. The only thing Flarepunk stores about you is feedback you choose to send.

This page is the full account: what each piece holds, what passes through, how long it is kept, and what the code enforces. Every claim here names the file that makes it true.

## The statement

The signed-out splash says this, in these words (`apps/dashboard/src/screens/start/start.tsx`):

> OAuth via Cloudflare, no client secret. Your projects, settings and Cloudflare grant live in a backend in your own account — Flarepunk keeps none of it. Revoke anytime in Cloudflare under Manage OAuth authorizations.

Under the button: *Running the first time? See what resources we build and scopes we ask for* — a link to [first-connect.md](first-connect.md), which lists every resource first connect creates, every scope with the code that needs it, how the browser stays signed in, and how to remove the installation. The splash's other copy says the same in one sentence: *First connect sets up a small backend in your account; nothing else deploys until you say so.*

## What Flarepunk stores

| Data | Where | Why it exists |
|---|---|---|
| Feedback you send: the message, the context you attach (Project, page, viewport) and the email address you type | `feedback` in the operator D1, `flarepunk-operator` (`apps/cloud/src/feedback.ts`) | To reply, and to improve the product. This is the only user data Flarepunk keeps. |
| Pack entitlements, keyed by Cloudflare account id | `entitlements` in the same database (`apps/cloud/src/index.ts`) | Operator billing key. Billing itself is out of scope, so the table is read-only in practice. |
| Project templates | `templates` in the same database (`apps/cloud/src/index.ts`) | Static content that ships with the release; the same for every user. |
| The static dashboard | `app.flarepunk.com` (`apps/dashboard`) | The same files for every user. |
| The signed release manifest and the runtime and MCP bundles | The `flarepunk-releases` R2 bucket, served at `releases.flarepunk.com` (`docs/releases.md`) | Not per-user. |
| Two OAuth client registrations: the production public client, and a private client for local development | Cloudflare's side, not ours | A public client has no client secret, so there is nothing for us to hold. The dev client is private and accepts only `http://localhost:5173/callback`. |
| The release-signing identity, key `prod-2026-12` | The GitHub Actions secret `RELEASE_SIGNING_KEY` and the operator's offline backup (`docs/releases.md`) | Signs the manifest every runtime verifies. It never reaches a user's account. |
| A Cloudflare API token for the release workflow | The GitHub Actions secret `RELEASES_R2_TOKEN`, reachable only from the tagged `release` environment | Uploads the release tree to R2. It is scoped to the account rather than to the bucket, because Cloudflare rejected bucket-level scoping ([Open items](#open-items)); it can write objects in any bucket in Flarepunk's account. |
| Platform request logs | Cloudflare, for Flarepunk's own Workers | IP address, user agent, path, status and timing. See [What passes through](#what-passes-through-without-being-stored). |

`scripts/check-boundaries.mjs` replays the cloud migrations into an in-memory database and fails if the tables left behind are anything other than the operator set (`feedback`, `entitlements`, `templates`, plus the ledger tables D1 creates itself). The cloud schema is one baseline migration (`packages/core/migrations/cloud/0001_init.sql`). The same check fails if the cloud Worker binds a KV namespace, an R2 bucket, a queue or a Durable Object, or if it turns invocation logs on. There is no other table for user data to appear in.

## What passes through without being stored

- **First connect only.** The OAuth code and the tokens it produces pass through the stateless provisioner (`apps/cloud/src/provisioner/`), which creates your backend and hands the grant to it. Between the interactive steps the tokens live in a sealed continuation: AES-GCM under an HKDF key derived from `PROVISIONER_SEAL_KEY`, with a ten-minute expiry (`apps/cloud/src/provisioner/seal.ts`). The browser holds that blob in memory and cannot read inside it. Nothing is written to the provisioner's storage; `scripts/check-boundaries.mjs` fails if any file under `apps/cloud/src/provisioner` references `env.DB`.
- **New-browser lookup.** `POST /provision/v1/lookup` makes the same one-time hop: it reads the account's `workers.dev` subdomain and whether `flarepunk-runtime` exists there, and returns the URL (`apps/cloud/src/provisioner/map.ts`). The provisioner keeps nothing. `/callback` asks for it whenever the browser has no stored backend URL, and an account that already owns a backend gets a plain sign-in against it instead of a second setup run (`apps/dashboard/src/screens/callback.tsx`, `apps/dashboard/src/provision-flow.ts`).
- **Update checks.** Your backend fetches `RELEASES_ORIGIN/manifest.json` and, when a newer release exists, the two bundles (`apps/runtime/src/update.ts`). That request tells the release host that an installation exists, along with its IP address and the version it asked about. It carries no token and no project data.
- **The relay, if you opt into it.** `https://mcp.flarepunk.com/<subdomain>/mcp` forwards an agent's requests to your own `flarepunk-mcp` Worker, which forwards them to your backend (`apps/cloud/src/relay.ts`). Flarepunk's front door serves that hop; you opt in by using the URL instead of the workers.dev one. The relay stores nothing, writes one log line with the response status (or `relay_failed`) and nothing else, strips the client's network headers and never adds the front-door header. What it does see, in memory, is the request itself: an OAuth code or token in a URL or a body, and the tool arguments and results. The workers.dev URL the dashboard shows first avoids the hop entirely.
- **Not passing through Flarepunk:** record contents, D1 rows, KV values, R2 objects, Worker logs, token refreshes, and all dashboard API traffic after setup. The dashboard calls your backend directly at its own URL (`apps/dashboard/src/service-apis/transport.ts`).

### Request logs

Cloudflare keeps platform request logs and metrics for Flarepunk's own Workers — IP address, user agent, path, status and timing — at the edge, where the Worker cannot turn them off. What the Worker controls is what it writes itself: the cloud Worker turns invocation logs off entirely (`apps/cloud/wrangler.json`: `"invocation_logs": false`, and the boundary check fails if that changes), so no request URL is recorded by the Worker, and a provisioner URL carries a sealed continuation. The provisioner logs a step name and an error code only, never a URL, a query string, a body or a token (`apps/cloud/src/provisioner/http.ts`); the relay logs the response status and nothing else (`apps/cloud/src/relay.ts`). In the runtime, `scripts/check-boundaries.mjs` fails on any `console.*` call that names a token, code, verifier, ticket or nonce.

## What you still trust

- **Cloudflare.** It hosts your backend and your data, and it issues your grant.
- **Flarepunk's releases.** Your backend updates itself from signed releases and can upload Workers in your account through your own grant (`apps/runtime/src/update.ts`). A malicious or compromised release could misuse that access. The signature check and the reproducible bundles reduce the risk; they do not remove it.
- **The dashboard code Flarepunk serves.** It runs in your browser and holds a short-lived backend token while the tab is open. A tampered build could misuse that token for as long as the tab lives, and — because the remembered device can mint a fresh one — for as long as that device is registered. Revoking the device (logout, or `POST /auth/device/revoke`) and the grant are what bound it.
- **People with access to your Cloudflare account.** They can read your Flarepunk data and your grant, the same as any other data in that account.

## Your backend: what it holds

The runtime is a Worker in your account (`apps/runtime`). It has two storage bindings (D1 and KV) and a Browser Run binding for screenshots; first connect attaches all three (`apps/cloud/src/provisioner/apply.ts`).

### D1 `flarepunk-data`

| Table | Holds | Protection |
|---|---|---|
| `grant` | Your Cloudflare user id, account id, the granted scope list, the refresh and access tokens, the access token's expiry | Tokens are AES-GCM under the `FIELD_KEY` the runtime generated for itself (`apps/runtime/src/grant.ts`, `apps/runtime/src/seal.ts`) |
| `projects` | Project name, primary Worker, mode | Name and Worker sealed per column; `*_hash` is a keyed HMAC for uniqueness and lookup |
| `project_resources` | Cloudflare resource ids, resource label | Label sealed; ids are opaque and stay plaintext |
| `project_previews` | Preview Worker, name and URL, deployment id | Worker, name and URL sealed, with hashes for lookup |
| `project_repos` | Repo namespace, name, full name, production branch | Sealed per column; lookups go through the Project |
| `activity` | Actor kind, the event, the tool, a one-line summary, `{kind, op, id}` changes | Summary sealed; who, when, which tool and which opaque ids stay plaintext. Never query results. |
| `members` | One row: your `cf:<cloudflare user id>` subject and the `owner` role | Plaintext; it is the identity check |
| `settings` | The installation marker, the selected Worker, the cached account name, the schema ledger bookkeeping, the refresh and migration leases, the update cache, and the outstanding device challenges (`device_challenge:<id>`, a SHA-256 hash with an expiry) | Mixed: the account name is sealed, the rest is control data |
| `oauth_clients`, `oauth_codes`, `access_tokens`, `refresh_tokens` | MCP clients that registered with this runtime, and the runtime's own bearer and OAuth tokens | Codes and tokens are SHA-256 hashes only |
| `rate_limits` | Per-route, per-IP and per-subject counters | Plaintext counters, swept by the daily cron |
| `device_keys` | Browsers that are remembered: the random device id, your `cf:<cloudflare user id>` subject, the ECDSA P-256 **public** key as JWK, and the sliding 30-day expiry (`packages/core/migrations/runtime/0002_device_keys.sql`) | The public key is not a secret, and the private half never leaves the browser. No bearer and no long-lived token is in this row. |
| `schema_migrations` | The migration ledger: version, name, checksum | Plaintext |

That is the whole schema: two migrations in `packages/core/migrations/runtime/`, `0001_init.sql` and `0002_device_keys.sql`, applied by the runtime itself on its first request. There is no third feed — `feed.list` reads these `activity` rows.

Sealing is AES-GCM with a key derived by HKDF-SHA256 from `FIELD_KEY`; the column name is the additional data, so a sealed value cannot be moved to another column. Lookups use a keyed HMAC over the same key, so equal values share a hash but cannot be guessed offline (`apps/runtime/src/seal.ts`).

The runtime generates `FIELD_KEY` itself inside `/install` with `crypto.getRandomValues` and writes it to itself as a Worker secret (`apps/runtime/src/install.ts`); it also generates `BOOTSTRAP_TOKEN`, which only a self-hosted install uses to bootstrap its first owner token. The provisioner never sees either, which is why no Flarepunk-side key opens your data. A self-hosted runtime without `FIELD_KEY` stores those columns in plaintext and logs `field_key_missing` once.

### KV `flarepunk-cache`

| Key | Holds | Lifetime |
|---|---|---|
| `__flarepunk` | The installation marker: `{installationId, createdAt}` | Until the namespace is deleted |
| `infra:<scriptName>` | The architecture map for one Worker: bindings, routes, hosts, zone settings, sealed like the Project columns | 7 days |
| `shot:<sha256>` | A JPEG of a Project's public site, plus metadata recording the public URL and when it was captured | 24 hours |
| `icon:<sha256>` | The site's favicon bytes, plus the same metadata | 24 hours |
| `shotlock:<key>` | A short lease so one capture runs per key at a time | 60 seconds |

Everything in KV is rebuildable from D1 and the Cloudflare API. The images are pictures of your own public site, stored as they came back.

### The MCP front door `flarepunk-mcp`

Agents do not talk to the runtime directly. They talk to a second Worker in the same account, `flarepunk-mcp` (`apps/mcp`). It has no storage binding and no secret of its own: one service binding to `flarepunk-runtime` and the installation id as a plain var (`apps/mcp/wrangler.json`). It forwards five path shapes and nothing else — `/mcp`, `/.well-known/oauth-*`, `/oauth/register`, `/oauth/authorize` and `/oauth/token` (`apps/mcp/src/index.ts`).

- **What it forwards.** The original path, method, headers and body, with the host rewritten from `flarepunk-mcp.<account>.workers.dev` to `flarepunk-runtime.<account>.workers.dev` and nothing else changed. Two headers travel with it: `x-flarepunk-front-door`, the public origin the agent actually used, and `x-flarepunk-installation`, the installation id both Workers were uploaded with.
- **The trust rule.** The runtime advertises that front-door origin as its OAuth issuer and as the `resource_metadata` base only when the installation header matches its own `INSTALLATION_ID` in constant time (`apps/runtime/src/http.ts`). A caller on the public internet can send both headers but not the id, so a forged front door is treated as no front door at all. It is a display decision, not an access one: every tool call still needs a runtime bearer or an OAuth token the runtime minted.
- **The tools.** The `/v1` operations that carry `mcp: true`, plus `activity.list`, `architecture.get` and `database.query` (`apps/runtime/src/mcp.ts`). `database.query` runs one read-only `SELECT` against a D1 database listed in the selected Worker's scanned architecture — an id that is not bound there is `not_found` — and returns at most 100 rows (`apps/runtime/src/connect/d1.ts`).
- **The activity trail.** Every tool call writes one `activity` row: the tool name, `tool.end` or `tool.error`, and a one-line summary, sealed like the rest of that column. Results and arguments are not stored.
- **While migrations are broken.** If a migration failed or the database is ahead of the running code, a tool call that would change data is refused with the error code and reads keep working (`apps/runtime/src/index.ts`, `apps/runtime/src/mcp.ts`).

The opt-in relay in front of this Worker is described under [What passes through](#what-passes-through-without-being-stored).

### Nothing in browser storage but the named keys and one device record

The dashboard holds the runtime bearer in memory only, so nothing durable in the browser is a credential. `scripts/boundary-rules.mjs` allows exactly these browser-storage keys and one IndexedDB module, and the check fails on anything else:

- `sessionStorage`: `fp-first-run` (a UI flag), `fp-oauth-pending` (the PKCE verifier and state of a sign-in in flight), `fp-form-stash` (what you typed into a form, across the reload of an update; a field whose name looks like a credential is never stashed).
- `localStorage`: `fp-runtime-url` (your backend's URL, which is public on the internet).
- IndexedDB, in `apps/dashboard/src/device-key.ts` only: the `flarepunk` database, `device` store, one record per backend origin holding the device id, the runtime URL and a **non-extractable** ECDSA P-256 `CryptoKey`. Only its public half is registered with your backend. A reload or a new tab signs a one-minute challenge and gets a fresh one-hour bearer without a Cloudflare round trip (`apps/runtime/src/device.ts`); the record slides 30 days out on every use, and logout (`POST /auth/device/revoke`) deletes both the row and the record. Closing the tab does not end the session any more — a reload restores it from that key, and the logout button is what ends it.

No cookie is set or read anywhere in Flarepunk (`apps/runtime/src/http.ts`, `apps/dashboard/src/service-apis/transport.ts`, `apps/cloud/src/index.ts`): every route answers CORS for the dashboard origin only and never allows credentials.

## Retention

The runtime's daily cron (`17 3 * * *`, `apps/runtime/src/index.ts`) runs five steps, each in its own `try` so one failure never skips the next: migrate, refresh the grant, purge, check for a release, finish a pending MCP upload.

The purge (`apps/runtime/src/retention.ts`) deletes:

- expired OAuth codes, access tokens and refresh tokens
- a spent WebSocket ticket
- rate-limit counters past their reset time
- remembered devices past their 30-day sliding expiry, and their outstanding challenges
- activity older than 90 days, keeping the newest row so the sequence number never restarts

Feedback is not on a timer, and there is no self-serve delete for it: it is the one record Flarepunk keeps, and the endpoint that writes it is the only route that touches it (`apps/cloud/src/allowlist.ts`).

## Guardrails

These are the rules `scripts/check-boundaries.mjs` enforces today, with the shared rule text in `scripts/boundary-rules.mjs`:

- **Browser storage** is the allowlist above: three `sessionStorage` keys, one `localStorage` key, and one module (`apps/dashboard/src/device-key.ts`) allowed to name IndexedDB. Widening it is a reviewed change, not an accident.
- **No Cloudflare token in the browser.** `CF_API_TOKEN` may appear only in the runtime's env type, the module that calls the API with it, and the example dev vars. The runtime may not touch `localStorage` or `sessionStorage` at all.
- **One path to the token endpoint on each side.** On the cloud Worker only `apps/cloud/src/provisioner/oauth.ts` may reach `dash.cloudflare.com/oauth2/token`; in the runtime only `grant.ts` and `signin.ts` may. A third caller would be a second place that can mint, rotate or leak the grant.
- **No key material on the cloud Worker.** `TOKEN_ENCRYPTION_KEY`, `client_secret`, `sealForSession`, `SESSION_KEY`, `FIELD_KEY` and `BOOTSTRAP_TOKEN` fail the check anywhere under `apps/cloud/src`.
- **No storage or token in the MCP Worker or the relay.** `apps/mcp` fails on `CF_API_TOKEN`, `BOOTSTRAP_TOKEN` or any browser-storage access, and `env.DB` fails anywhere under `apps/cloud/src/relay.ts`, the same rule the provisioner is held to (`scripts/boundary-rules.mjs`).
- **Cloud migrations carry no credential or record-content columns**, and the replayed table set is the operator allowlist.
- **Project-level rows are sealed.** Any file that inserts into `projects`, `project_resources`, `project_previews`, `project_repos` or `activity` must import `sealField`; the one exemption is the `/v1` operation set the CLI uses.
- **No credential-shaped log line** in the runtime.
- **No real email address or account subdomain** in source, configs or scripts; placeholders only, with real values in `.dev.vars` or Worker secrets.

The tests that keep these honest: `apps/cloud/src/provisioner/*.test.ts` (the provisioner writes nothing, seals the continuation, and verifies the release before any write), `apps/cloud/src/relay.test.ts`, `apps/cloud/src/feedback.test.ts`, `apps/mcp/src/test/index.test.ts`, `apps/runtime/src/test/install.test.ts`, `apps/runtime/src/test/grant.test.ts`, `apps/runtime/src/test/mcp.test.ts`, `apps/runtime/src/test/retention.test.ts`, `apps/runtime/src/test/device.test.ts`, `apps/dashboard/src/device-key.test.ts` and `apps/runtime/src/test/boundary-rules.test.ts`.

## Open items

These are known gaps, not marketing footnotes. Each one is a claim we do not make until it is closed.

| Item | What is true today |
|---|---|
| Idle refresh-token lifetime | Measured for 24 hours. On 2026-12-10 the test grant, saved on 2026-12-09, idled **24 hours** and then refreshed: `refresh #1` returned HTTP 200 with only `client_id`, and the refresh token rotated. The 7-day re-run is still pending, so this stays open until it passes. Meanwhile the runtime's daily cron refreshes the grant so it never idles for more than a day (`apps/runtime/src/index.ts`), which covers normal use. |
| Leftover resources in Flarepunk's account | The dead Worker, database and bucket are gone: the pre-close-out `flarepunk-connect` Worker (with its `app.flarepunk.com/connect/v1/*` route), the old `flarepunk-cloud` D1 database and the `flarepunk-previews` R2 bucket were deleted on 2026-12-10, after exporting the database to an offline backup outside the repo (`artifacts/ops/cleanup.json`). What is left needs account-admin access, which the release credentials do not have, so the operator removes it by hand: the superseded OAuth clients "Flarepunk Dashboard", "Flarepunk MCP" and "flarepunk-local"; the "flarepunk-phase0-test (delete me)" client, which stays until 2026-12-17 because the idle refresh-token test uses it; and the `cloudflare_oauth_client_publisher=d636d6436c816e26b27f4716506b1c26` TXT record, which can go once the Dashboard client is deleted. Nothing in the current code binds or calls any of them. |
| The release workflow's R2 token | Scoped to the account rather than to the bucket: Cloudflare rejected bucket-level resource scoping for it (HTTP 400). It is reachable only from the tagged `release` environment, and it is the only credential the publish job uses. |
| Project names written by the CLI | A Project created through the `/v1` operations keeps its name in plain text (`apps/runtime/src/handlers.ts`). Sealing that path is a separate change; the exemption is recorded in `scripts/boundary-rules.mjs`. |
| Token refresh never passes through Flarepunk | True for the code as written, and confirmed against our own public client on 2026-12-09 (`docs/plans/user-owned-data.md`, Phase 0). It stays an open item until that client has refreshed past the idle window above. |
| "Designed to run comfortably within Cloudflare's free tier" | Deliberately soft. Normal use sits far below the limits; the tightest are D1 writes, KV writes and Browser Run minutes. We do not promise that it is free. |
