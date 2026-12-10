# Your first connect

This page is the whole of what Flarepunk does to your Cloudflare account the first time you click **Connect to Cloudflare**: every resource it creates, every permission it asks for, and what it takes to undo it. Nothing here is a summary of a marketing page — each claim names the file that makes it true.

## What happens when you click Connect

1. **Sign in with Cloudflare.** The dashboard is a *public* OAuth client with PKCE and no client secret (`apps/dashboard/src/runtime-session.ts`). Cloudflare's own consent screen shows the account(s) you can authorize and the scope list below, and you approve it there.
2. **Choose an account.** If your grant covers more than one account, the dashboard asks which one; nothing is auto-picked (`apps/dashboard/src/screens/callback.tsx`).
3. **Provisioning.** A stateless service on Flarepunk's side inspects the account read-only, creates the resources in the table below, hands your grant to the backend it just deployed, and forgets it (`apps/cloud/src/provisioner/`). This is the only moment Flarepunk is in the path.
4. **Your projects.** Cloudflare returns you to the dashboard, which now talks straight to `flarepunk-runtime.<your-subdomain>.workers.dev` in your account. From here Flarepunk's servers are not involved in any request.

**Nothing outside the table below is created.** No zone, no DNS record, no R2 bucket, no queue, no Durable Object, no Pages project, no billing setting.

**Existing resources that are not Flarepunk's are never overwritten.** The read-only plan classifies each candidate resource as `missing`, `ours` (its installation marker agrees), `adoptable` (no marker but it looks like ours — a D1 database holding the runtime schema, or a Worker tagged `flarepunk`) or `conflict` (somebody else's). A `conflict` stops the whole flow before the first write, and an `adoptable` resource is reused only after you confirm it in the UI (`apps/cloud/src/provisioner/apply.ts`, `apps/cloud/src/provisioner/map.ts`). Every step checks before it creates, so a run that stopped halfway resumes instead of starting over.

## What we create in your account

| Resource | Name | What it holds or does | Rough free-tier impact | How to delete |
|---|---|---|---|---|
| workers.dev subdomain | `<account-name-slug>.workers.dev` — created only if the account has none | The hostname the two Workers are served on. An existing subdomain is left exactly as it is. | Free; an account has one | Not removable from the dashboard; once set, Cloudflare keeps it |
| Worker | `flarepunk-runtime` | Your backend: the dashboard's API (`/connect/*`), the CLI and agent operations (`/v1/*`), `/mcp`, the grant refresh, migrations, retention and self-update. Bindings: D1 `flarepunk-data`, KV `flarepunk-cache`, Browser Run (`BROWSER`), plus plain vars (account id, installation id, version, OAuth client id, dashboard origin, release origin). It writes its own secrets `FIELD_KEY` and `BOOTSTRAP_TOKEN` inside `/install`. Carries the tag `flarepunk`. | Workers Free: 100,000 requests a day | Workers & Pages → `flarepunk-runtime` → Delete |
| Cron trigger | `17 3 * * *` on `flarepunk-runtime` | The daily job, each step in its own `try`: apply migrations, force a grant refresh, purge expired rows and remembered devices, check for and install a signed release, finish a pending MCP upload (`apps/runtime/src/index.ts`) | One of the Free plan's five cron triggers per account | Deleted with the Worker |
| Worker | `flarepunk-mcp` | The agent front door: one service binding to `flarepunk-runtime` and the installation id as a plain var. No storage binding, no secret of its own. Carries the tag `flarepunk`. | Workers Free: shares the same 100,000 requests a day | Workers & Pages → `flarepunk-mcp` → Delete |
| D1 database | `flarepunk-data` | Projects, resources, previews, repos, activity, members, settings, the grant, the runtime's own MCP client and token rows, rate limits, the migration ledger, and `device_keys` (browsers that are remembered). 14 tables, from `packages/core/migrations/runtime/`. | D1 Free: 5 GB storage, 5 million rows read and 100,000 rows written a day | D1 SQL Database → `flarepunk-data` → Delete |
| KV namespace | `flarepunk-cache` | The installation marker (`__flarepunk`), the architecture map per Worker (`infra:<script>`, 7 days), site screenshots and icons (`shot:<sha256>`, `icon:<sha256>`, 24 hours), and short capture leases (`shotlock:<key>`, 60 seconds). Everything in it is rebuildable from D1 and the Cloudflare API. | KV Free: 100,000 reads, 1,000 writes and 1,000 deletes a day; 1 GB | Workers KV → `flarepunk-cache` → Delete |
| Tag | `flarepunk`, on both Workers | Lets a rerun recognise its own uploads: a Worker with this tag and no installation marker is *adoptable* rather than a conflict (`apps/cloud/src/provisioner/map.ts`) | None | Removed with the Workers |

The free-tier column is Cloudflare's published Free plan limits, and normal use sits far below them — the tightest are D1 writes, KV writes and Browser Run minutes. It is an estimate, not a promise: [privacy.md](privacy.md#open-items) says the same thing and keeps it honest.

Later, when **you** act in the dashboard, more can appear — a D1 database or R2 bucket you add as a service binding, a DNS record you edit, a redirect rule you switch on, a Preview you create. Each one is a click you make in a pane that also offers the delete, and each one goes through the same grant described below.

## What passes through Flarepunk

Exactly one hop, once.

- **First connect.** The OAuth code and the tokens it produces pass through the stateless provisioner (`apps/cloud/src/provisioner/`). Between the interactive steps they live in a **sealed continuation**: AES-GCM under an HKDF key derived from `PROVISIONER_SEAL_KEY`, valid for **ten minutes** (`apps/cloud/src/provisioner/seal.ts`). The browser holds that blob in memory and cannot read inside it.
- **Nothing is stored or logged.** The provisioner binds no KV, R2, queue or Durable Object, and `scripts/check-boundaries.mjs` fails if any file under `apps/cloud/src/provisioner` touches `env.DB`. Its logs carry a step name, a status and an error code — never a URL, a query string, a body or a token.
- **New browser, same account.** `POST /provision/v1/lookup` makes the same one-time hop: it reads the account's workers.dev subdomain and whether `flarepunk-runtime` exists there, and returns the URL. It keeps nothing.
- **After that:** nothing. The dashboard, the CLI and agents all call your backend directly at its own URL, and grant refreshes happen inside your account (`apps/runtime/src/grant.ts`).

## Scopes we ask for

This is the exact list in `apps/dashboard/public/config.json` `oauthScopes` — 58 scopes, byte-identical to `OAUTH_SCOPES` in `apps/cloud/wrangler.json`, which is what the provisioner's code exchange runs as. The rows stay in the order that file lists them, because that is the order Cloudflare's consent screen shows; the **Area** column is the grouping.

| Scope | Access | Area | Why we ask — the code that calls it |
|---|---|---|---|
| `account-settings.read` | Read | Account & identity | `GET /accounts/{id}` for the account name in the avatar and for the default workers.dev subdomain (`apps/runtime/src/connect/router.ts`, `apps/cloud/src/provisioner/map.ts`) |
| `user-details.read` | Read | Account & identity | `GET /user` for your **user id only** — the owner check on every sign-in. The name is never read and the email is never stored (`apps/cloud/src/provisioner/oauth.ts`, `apps/runtime/src/cloudflare.ts`) |
| `zone.read` | Read | Networking, DNS & security | `GET /zones?account.id=…` so the DNS, WAF, redirects and Email panes can name a zone (`apps/runtime/src/connect/scan.ts`) |
| `d1.read` | Read | Storage | Lists D1 databases and reads their size, jurisdiction and region (`/d1/database`, `/d1/database/{id}?fields=…`) for the architecture map and the database pane |
| `d1.write` | Write | Storage | Creates a D1 database when you add one as a service binding, applies this runtime's own migrations (after taking a Time Travel bookmark), and deletes a database on teardown (`apps/runtime/src/connect/services.ts`, `migrations.ts`, `teardown.ts`) |
| `queues.read` | Read | Storage | Lists queues and reads queue metrics and messages (`apps/runtime/src/connect/service-routes/queue.ts`) |
| `queues.write` | Write | Storage | Creates, updates, purges and deletes queues |
| `workers-kv-storage.read` | Read | Storage | Lists keys and reads values (`/storage/kv/namespaces/{id}/keys`, `/values/{key}`) |
| `workers-kv-storage.write` | Write | Storage | Writes and deletes KV values from the KV pane (`apps/runtime/src/connect/kv.ts`) |
| `workers-routes.read` | Read | Workers | `GET /zones/{id}/workers/routes`, so a Worker's routes appear in the architecture map |
| `workers-scripts.metadata_read` | Read | Workers | Lists Workers and reads their settings (`/workers/scripts`, `/workers/scripts/{name}/settings`) — without it the Worker list and the scan fail |
| `workers-scripts.read` | Read | Workers | Reads a Worker's deployments, previews and schedules for the overview, Deployments and Logs panes (`/workers/scripts/{name}/deployments`, `/workers/workers/{name}/previews`) |
| `workers-scripts.write` | Write | Workers | Uploading and updating Worker code: the runtime's self-update, the hello-world Worker, config and secret edits. Cloudflare's catalog lists three ids for modifying a Worker (`write`, `edit`, `admin`), and all three are requested because the docs do not say which one each endpoint checks |
| `workers-scripts.edit` | Write | Workers | Same endpoints as `workers-scripts.write`; see above |
| `workers-scripts.admin` | Write | Workers | Deleting Workers, their versions and their previews on teardown (`DELETE /workers/scripts/{name}?force=true`, `apps/runtime/src/connect/teardown.ts`) |
| `workers-tail.read` | Read | Workers | The classic live tail (`POST /workers/scripts/{name}/tails`), used when the observability path is refused (`apps/runtime/src/connect/worker-logs.ts`) |
| `workers-observability.read` | Read | Workers | Stored Workers Logs and the live-tail socket (`/workers/observability/telemetry/query`, `/live-tail`) |
| `analytics.read` | Read | Workers | The GraphQL analytics API (`POST /graphql`): D1, KV, R2, queue, Workers AI, Browser Run usage and the free-tier label (`apps/runtime/src/connect/free-tier.ts`, `scan.ts`, `service-routes/*`) |
| `workers-r2.read` | Read | Storage | Lists buckets, reads bucket details and metrics, and downloads objects (`/r2/buckets`, `/r2/buckets/{name}/objects`) |
| `workers-r2.write` | Write | Storage | Enables or disables a bucket's public development URL (`PUT /r2/buckets/{id}/domains/managed`) and deletes buckets on teardown |
| `aig.read` | Read | AI | Lists AI Gateway gateways (`GET /ai-gateway/gateways`) so a duplicate name is caught before one is created |
| `aig.write` | Write | AI | Creates an AI Gateway when you add one as a service binding (`POST /ai-gateway/gateways`, `apps/runtime/src/connect/services.ts`) |
| `ai.read` | Read | AI | Reads the Workers AI model catalog (`/ai/models/search`) for the AI pane |
| `vectorize.read` | Read | AI | Lists Vectorize indexes and reads vectors (`/vectorize/v2/indexes/…/list`, `/get_by_ids`) |
| `vectorize.write` | Write | AI | Creates a Vectorize index when you add one as a service binding, and deletes it on teardown |
| `query-cache.read` | Read | Storage | Reads Hyperdrive configs (`/hyperdrive/configs`) — Cloudflare's OAuth catalog names the Hyperdrive scope `query-cache` |
| `query-cache.write` | Write | Storage | Creates, patches and deletes Hyperdrive configs (`apps/runtime/src/connect/services.ts`, `service-routes/hyperdrive.ts`, `teardown.ts`) |
| `images.read` | Read | AI | Reads Cloudflare Images variants, stats, keys and config (`/images/v1/*`) for the Images pane |
| `images.write` | Write | AI | Updates the account's Images configuration (`PATCH /images/v1/config`) |
| `browser-rendering.read` | Read | AI | Browser Run open sessions and usage (`/browser-rendering/devtools/session`, GraphQL `browserRendering*`) |
| `email-sending.read` | Read | Email | Reads Email Sending subdomains, their DNS records and per-domain metrics (`/zones/{id}/email/sending/subdomains`) |
| `email-sending.write` | Write | Email | Enables or disables one option on an Email Sending subdomain (`apps/runtime/src/connect/service-routes/email.ts`) |
| `dns.read` | Read | Networking, DNS & security | Reads DNS records (`GET /zones/{id}/dns_records`) for the host pane, the CDN columns and the Email DNS check |
| `dns.write` | Write | Networking, DNS & security | Creates, updates and deletes DNS records from the host pane |
| `zone-settings.read` | Read | Networking, DNS & security | Reads zone settings (`GET /zones/{id}/settings`) for the architecture map and the HTTPS switch |
| `zone-settings.write` | Write | Networking, DNS & security | Toggles Always Use HTTPS (`PATCH /zones/{id}/settings/always_use_https`, `apps/runtime/src/connect/edge-defaults.ts`) |
| `bot-management.read` | Read | Networking, DNS & security | Reads `/zones/{id}/bot_management` for the Bot Fight Mode switch and the scan |
| `bot-management.write` | Write | Networking, DNS & security | Sets Bot Fight Mode (`PUT /zones/{id}/bot_management`) |
| `zone-waf.read` | Read | Networking, DNS & security | Reads the zone's managed WAF ruleset entrypoint and its rules |
| `zone-waf.write` | Write | Networking, DNS & security | Adds, enables or removes the Cloudflare Managed Ruleset execute rule (`/zones/{id}/rulesets/phases/http_request_firewall_managed/…`) |
| `dynamic-redirect.read` | Read | Networking, DNS & security | Reads the zone's Single Redirects entrypoint (`/zones/{id}/rulesets/phases/http_request_dynamic_redirect/entrypoint`) for the canonical-host switch |
| `dynamic-redirect.write` | Write | Networking, DNS & security | Creates, edits and removes the Flarepunk canonical-host redirect rule (`apps/runtime/src/connect/edge-defaults.ts`) |
| `access-app.read` | Read | Networking, DNS & security | Lists Access applications and their policies (`/access/apps`) for the architecture map and the host pane |
| `artifacts.read` | Read | Code & builds | Lists Artifacts namespaces and repositories for the Code screen |
| `artifacts.write` | Write | Code & builds | Creates a repository and imports one (`POST /artifacts/namespaces/{ns}/repos`, `/import`, `apps/runtime/src/connect/repo.ts`) |
| `workers-ci.read` | Read | Code & builds | Reads Workers Builds: triggers, repository connections, builds and build tokens (`/builds/*`) |
| `workers-ci.write` | Write | Code & builds | Creates and updates build triggers, connects a repository, turns previews on (`POST`/`PATCH` `/builds/*`) |
| `access-policy.read` | Read | Networking, DNS & security | Reads an Access application's policies when they are not embedded in the app (`GET /access/apps/{app}/policies`, `apps/runtime/src/connect/scan.ts`) |
| `teams-networks.read` | Read | Networking, DNS & security | Lists Cloudflare One private-network routes (`GET /teamnet/routes`) so tunnels show in the architecture map (`apps/runtime/src/connect/scan.ts`) |
| `ssl-and-certificates.read` | Read | Networking, DNS & security | Reads a zone's certificate packs and custom certificates (`/zones/{id}/ssl/certificate_packs`, `/custom_certificates`) for the host pane (`apps/runtime/src/connect/service-routes/host.ts`) |
| `config-settings.read` | Read | Networking, DNS & security | Reads the zone's Configuration Rules entrypoint (`/rulesets/phases/http_config_settings/entrypoint`) for the host pane |
| `config-settings.write` | Write | Networking, DNS & security | Adds, edits and removes Configuration Rules from the host pane |
| `origin.read` | Read | Networking, DNS & security | Reads the zone's Origin Rules entrypoint (`/rulesets/phases/http_request_origin/entrypoint`) |
| `origin.write` | Write | Networking, DNS & security | Adds, edits and removes Origin Rules from the host pane |
| `cache-settings.read` | Read | Networking, DNS & security | Reads the zone's Cache Rules entrypoint (`/rulesets/phases/http_request_cache_settings/entrypoint`) |
| `cache-settings.write` | Write | Networking, DNS & security | Adds, edits and removes Cache Rules from the host pane |
| `workers-observability-telemetry.write` | Write | Workers | Opens and keeps alive a Workers Logs live-tail session (`POST /workers/observability/telemetry/live-tail`, heartbeat; `apps/runtime/src/connect/worker-logs.ts`) — a POST, so the read scope alone is refused |
| `offline_access` | Refresh | Offline access | The refresh token itself. Without it the grant dies when the one-hour access token does and the daily cron could not renew it (`apps/runtime/src/grant.ts`) |

### The same list by area

- **Account & identity** — `account-settings.read`, `user-details.read`
- **Workers** — `workers-routes.read`, `workers-scripts.metadata_read`, `workers-scripts.read`, `workers-scripts.write`, `workers-scripts.edit`, `workers-scripts.admin`, `workers-tail.read`, `workers-observability.read`, `workers-observability-telemetry.write`, `analytics.read`
- **Storage** — `d1.read`, `d1.write`, `queues.read`, `queues.write`, `workers-kv-storage.read`, `workers-kv-storage.write`, `workers-r2.read`, `workers-r2.write`, `query-cache.read`, `query-cache.write`
- **AI** — `aig.read`, `aig.write`, `ai.read`, `vectorize.read`, `vectorize.write`, `images.read`, `images.write`, `browser-rendering.read`
- **Networking, DNS & security** — `zone.read`, `dns.read`, `dns.write`, `zone-settings.read`, `zone-settings.write`, `bot-management.read`, `bot-management.write`, `zone-waf.read`, `zone-waf.write`, `dynamic-redirect.read`, `dynamic-redirect.write`, `access-app.read`, `access-policy.read`, `teams-networks.read`, `ssl-and-certificates.read`, `config-settings.read`, `config-settings.write`, `origin.read`, `origin.write`, `cache-settings.read`, `cache-settings.write`
- **Email** — `email-sending.read`, `email-sending.write`
- **Code & builds** — `artifacts.read`, `artifacts.write`, `workers-ci.read`, `workers-ci.write`
- **Offline access** — `offline_access`

Every scope in this list has a caller in the code today — if a scope has no caller, it is not in the list.

Two products the dashboard reads have **no OAuth scope in Cloudflare's catalog** at the time of writing: Workflows (`/workflows/*`, `apps/runtime/src/connect/service-routes/workflow.ts`) and Durable Objects namespaces (`/workers/durable_objects/namespaces`, `service-routes/object.ts`). Those panes may answer unavailable on an OAuth grant until Cloudflare publishes a scope for them; nothing else depends on them.

A failed read never shows an empty list: a `403` from a route asks for a reconnect, and the affected cell says unavailable instead (`apps/runtime/src/connect/router.ts`).

Adding a scope is a three-step operation, in this order: add it to the OAuth client, confirm it on the client, then add it to `OAUTH_SCOPES`. Adding it to the list first breaks every sign-in with `invalid_scope`. [cloudflare-connect.md](cloudflare-connect.md#scopes) has the API calls.

## Staying signed in

Your Cloudflare grant stays in your backend's D1. Your browser does not hold it.

- **The bearer is memory-only.** The dashboard keeps the runtime bearer (one hour) in memory, never in storage, and renews it with `POST /auth/renew` (`apps/dashboard/src/runtime-session.ts`, `apps/runtime/src/signin.ts`).
- **Remember this device.** On first sign-in the dashboard generates an ECDSA P-256 key pair with `extractable: false` and keeps it in IndexedDB (`flarepunk` / `device`, one record per backend origin) next to the device id the runtime returned; only the **public** half is sent to the runtime (`POST /auth/device/register`, `apps/dashboard/src/device-key.ts`, `apps/runtime/src/device.ts`, `packages/core/migrations/runtime/0002_device_keys.sql`). Signing in again replaces this browser's earlier device record. A reload or a new tab signs a one-minute challenge and gets a fresh one-hour bearer without a Cloudflare round trip (`POST /auth/device/challenge`, `/auth/device/session`).
- **It slides and it expires.** Each successful session pushes the device 30 days out; the daily cron deletes a device whose `expires_at` has passed, along with its outstanding challenge (`apps/runtime/src/retention.ts`). An account may remember at most 20 browsers; the oldest is dropped (`MAX_DEVICES` in `apps/runtime/src/device.ts`).
- **Logout revokes.** Logging out calls `POST /auth/device/revoke`, which deletes the row and ends the bearer that asked (`apps/dashboard/src/connect-api.ts`, `apps/runtime/src/device.ts`). A device session can never outlive the grant: a runtime that needs a reconnect refuses it.

You will see Cloudflare's consent screen again when:

- you revoke the authorization under **Manage OAuth authorizations**, or the grant expires;
- the grant is rejected on refresh (`invalid_grant`) — the runtime records `reconnect_required` and the splash offers Connect again;
- a remembered device has been idle for 30 days, or you are on a new browser or a cleared profile;
- you logged out, or the browser cannot keep a key at all (some private modes and embedded webviews) — then every sign-in goes through Cloudflare.

## Removing Flarepunk

1. **Revoke the grant** in the Cloudflare dashboard under **Manage OAuth authorizations**. Do this first: it stops the backend from doing anything on your behalf.
2. **Delete the two Workers** — `flarepunk-runtime` and `flarepunk-mcp` — under Workers & Pages. This removes the cron trigger and the tag with them.
3. **Delete the D1 database** `flarepunk-data` under D1 SQL Database.
4. **Delete the KV namespace** `flarepunk-cache` under Workers KV.

That is the whole installation; nothing else was created. The workers.dev subdomain, if first connect had to create it, stays with the account. Anything you created yourself through the dashboard — a database, a bucket, a DNS record, a redirect rule — is yours to keep or delete, and its pane shows what deleting it removes (`/connect/teardown/plan`).

## Where this is enforced

- `scripts/check-boundaries.mjs` — the cloud Worker binds no KV, R2, queue or Durable Object and keeps invocation logs off; the provisioner and the relay never reference `env.DB`; no credential-shaped log line in the runtime; only three `sessionStorage` keys and one `localStorage` key, and only `apps/dashboard/src/device-key.ts` may touch IndexedDB.
- `apps/cloud/src/provisioner/apply.test.ts`, `plan.test.ts`, `seal.test.ts` — nothing is written by the provisioner, the continuation is sealed and expires, and a conflict stops before the first write.
- `apps/runtime/src/test/grant.test.ts`, `apps/runtime/src/test/install.test.ts` — the refresh token rotates and is persisted before use, and `/install` is single use.
- `apps/runtime/src/test/device.test.ts`, `apps/dashboard/src/device-key.test.ts` — only the public half is registered, a challenge is single use, and a revoked or expired device gets nothing.
