# Cloudflare Connect

Connect is how Flarepunk gets permission to read and change one Cloudflare account. The grant belongs to a backend in that account, not to Flarepunk: the dashboard asks Cloudflare for a code, a Worker in your own account exchanges it, and the refresh token lives in that Worker's D1 from then on. Flarepunk's own Worker takes part once, during first connect, and keeps nothing.

There is no endpoint that hands out a Cloudflare token, on either side. From Cloudflare `/user` only the id is read; the name is never read and the email is never stored.

## The client: public, no secret

Sign-in uses one **public** OAuth client: `token_endpoint_auth_method: none` with PKCE S256. A public client has no client secret, which is the whole point — a secret would have to live on a server Flarepunk controls, and every refresh would then pass through Flarepunk.

Two registrations exist: the production client, which is public and carries the `https://app.flarepunk.com/callback` redirect, and a private client for local development that accepts only `http://localhost:5173/callback`. Neither has a secret. Both ids are public values, and the repo ships each one where that side reads it:

| Where | Name | Which client | Used by |
|---|---|---|---|
| `apps/dashboard/public/config.json` (and the dev server's `/config.json`) | `oauthClientId`, `oauthScopes` | production | The browser, to build the authorize URL (`apps/dashboard/src/runtime-session.ts`) |
| `apps/cloud/wrangler.json` | `OAUTH_PUBLIC_CLIENT_ID` | dev | The provisioner's code exchange in local dev (`apps/cloud/src/provisioner/oauth.ts`). A self-hosted or production front door sets its own client there |
| `apps/cloud/.dev.vars` | `OAUTH_PUBLIC_CLIENT_ID` | any | Optional override, for example to drive a local Worker with the production client |
| `apps/runtime/wrangler.json`, set at install | `OAUTH_CLIENT_ID` | whichever client the install used | The runtime's own exchange and refresh (`apps/runtime/src/signin.ts`, `apps/runtime/src/grant.ts`) |

## First connect

Nothing exists in the account yet, and the browser cannot call the Cloudflare API, so the stateless provisioner (`apps/cloud/src/provisioner/`) does the one-time work. Every step is a `POST`; the OAuth code and the tokens never travel in a URL.

1. **Authorize.** The dashboard creates a PKCE verifier and `state`, keeps them in `sessionStorage` under `fp-oauth-pending`, and redirects to `https://dash.cloudflare.com/oauth2/auth` with the client id and the scope list.
2. **Exchange.** Cloudflare returns to `/callback`. The browser posts `{code, codeVerifier, redirectUri}` to `/provision/v1/exchange`. The provisioner exchanges it as the public client (no secret), reads `GET /accounts` and `GET /user`, and returns `{continuation, accounts}`. The continuation is the tokens, sealed with AES-GCM under `PROVISIONER_SEAL_KEY` and valid for ten minutes (`apps/cloud/src/provisioner/seal.ts`). The browser holds it in memory.
3. **Choose an account.** Cloudflare's consent screen lets the user authorize more than one account. With one, the flow continues; with several, the browser asks which one.
4. **Plan.** `/provision/v1/plan` inspects the account read-only and reports each resource as `missing`, `ours` (the installation marker agrees), `adoptable` (no marker but it looks like ours — a D1 with the runtime schema, a Worker tagged `flarepunk`) or `conflict` (somebody else's). A conflict stops the flow before any write; an adoptable resource needs one confirmation in the UI.
5. **Apply.** `/provision/v1/apply` streams NDJSON progress and does the writes in order: `workers.dev` subdomain, D1 `flarepunk-data`, KV `flarepunk-cache`, upload `flarepunk-runtime` with its bindings, cron trigger and `INSTALL_CHALLENGE`, then call the runtime's `/install`, then upload `flarepunk-mcp` with a service binding. Each step checks before it creates, so a rerun resumes where it stopped.
6. **Install.** `/install` is single use. It checks `sha256(nonce) === INSTALL_CHALLENGE`, applies the bundled migrations, verifies the access token belongs to the user it was told about, generates `FIELD_KEY` and `BOOTSTRAP_TOKEN` itself, writes the installation marker and the owner row, seals the grant, and returns a runtime bearer. A second call returns `410 already_installed`.

The provisioner writes nothing to its own storage. `scripts/check-boundaries.mjs` fails if any file under `apps/cloud/src/provisioner` references `env.DB`, and the cloud Worker binds no KV, R2, queue or Durable Object at all.

## Returning sign-in and refresh

Once the backend exists, the dashboard talks to it directly. There is one signed-out screen — the splash at `/` — and `/callback` is where Cloudflare returns and every branch of the sign-in is decided (`apps/dashboard/src/screens/start/start.tsx`, `apps/dashboard/src/screens/callback.tsx`).

- The browser keeps the backend URL in `localStorage` (`fp-runtime-url`) and posts the code to the runtime's `POST /auth/exchange`. The runtime does the PKCE exchange, requires the Cloudflare user to be the owner (`cf:<id>`), persists the rotated refresh token *before* using the access token, and returns a bearer that the browser keeps in memory only.
- A browser with no stored URL asks `POST /provision/v1/lookup`, which reports whether `flarepunk-runtime` already exists on the account's workers.dev subdomain (`apps/cloud/src/provisioner/map.ts`). If it does, the flow goes straight to a sign-in against that runtime instead of a second setup run (`apps/dashboard/src/provision-flow.ts`); only an account with no installation goes through first connect.
- `POST /auth/renew` trades a live bearer for a fresh one and revokes the old.

Refresh safety (`apps/runtime/src/grant.ts`):

- Cloudflare rotates the refresh token on every refresh, and reusing an old one after the roughly 30–60 second grace window revokes the whole chain.
- Exactly one caller refreshes at a time, through a conditional-upsert lease on `settings.grant_refresh_lock`. The others wait and re-read the stored access token.
- The rotated refresh token is persisted before the new access token is returned or used.
- `invalid_grant` is final: the runtime sets `reconnect_required`, and the dashboard answers it by clearing the session and returning to the splash, which offers Connect again (`apps/dashboard/src/app.tsx`).
- The daily cron forces one refresh (`apps/runtime/src/index.ts`), so the grant never idles for more than a day. The idle lifetime itself is still being measured: the test grant is live, and the re-runs happen 24 hours and 7 days after the operator approves it; see [privacy.md](privacy.md#open-items).

### Remember this device

A reload or a new tab does not need Cloudflare. On the first sign-in the dashboard generates an ECDSA P-256 key pair with `extractable: false`, keeps it in IndexedDB (`flarepunk` / `device`, one record per backend origin) beside the device id, and sends only the **public** half to the runtime (`apps/dashboard/src/device-key.ts`, `apps/runtime/src/device.ts`, `packages/core/migrations/runtime/0002_device_keys.sql`).

| Route | Who calls it | What it does |
|---|---|---|
| `POST /auth/device/register` | the dashboard, with a runtime bearer | Stores the public key for this browser, replaces the browser's earlier record when the dashboard names it, and returns the new device id |
| `POST /auth/device/challenge` | a browser with no bearer | Returns a one-minute, single-use challenge (`settings['device_challenge:<id>']`, stored as a hash) |
| `POST /auth/device/session` | a browser with no bearer | Verifies the signature over `flarepunk-device:<challenge>` and returns a fresh one-hour bearer, sliding the device 30 days out |
| `POST /auth/device/revoke` | the dashboard, on logout | Deletes the row and ends the bearer that asked |

The private key never leaves the browser and cannot be exported, so there is no long-lived secret in that record and nothing to replay. Signing in again replaces this browser's earlier device record: the dashboard reads the record it holds for this backend, sends its `deviceId` as `replaces` on `POST /auth/device/register`, and the runtime deletes that row and its outstanding challenge once the new key is stored — only when the old row belongs to the same subject. A device session is issued by the same `issueRuntimeToken` as a Cloudflare sign-in, so it can never outlive the grant: a runtime that needs a reconnect refuses it. The daily cron deletes expired devices and their challenges (`apps/runtime/src/retention.ts`), and one subject may remember at most 20 browsers.

To revoke, remove the authorization in the Cloudflare dashboard under Manage OAuth authorizations, or delete the backend's resources in the account. Disconnecting a Worker is not revoking: `/connect/worker/clear` clears the selected Worker only, so another Worker can be picked without signing in again.

## Agents: the MCP URL and the relay

First connect uploads a second Worker, `flarepunk-mcp`, next to the runtime. Agents talk to it, not to the runtime: it forwards `/mcp`, `/.well-known/oauth-*`, `/oauth/register`, `/oauth/authorize` and `/oauth/token` over a service binding and answers 404 for everything else (`apps/mcp/src/index.ts`). It has no storage binding and no secret of its own.

The dashboard shows the exact URL with a copy button, on the Agent screen and on the connect screen (`apps/dashboard/src/screens/mcp-endpoint.tsx`):

```
https://flarepunk-mcp.<account>.workers.dev/mcp
```

The URL is derived from the stored backend URL by swapping the `flarepunk-runtime.` label for `flarepunk-mcp.` (`apps/dashboard/src/mcp-endpoint.ts`). A backend on any other hostname — a custom domain, a local `wrangler dev` — has no derivable URL, and the screen says so instead of guessing one.

The MCP Worker sends two headers with each forwarded request: `x-flarepunk-front-door`, the origin the agent used, and `x-flarepunk-installation`, the installation id both Workers were uploaded with. The runtime advertises that origin as its OAuth issuer and as the `resource_metadata` base only when the installation id matches its own, in constant time (`apps/runtime/src/http.ts`). That is why an MCP client registers and authorizes against this URL and still ends up approving on the backend the dashboard has stored.

Below it the same screen offers the opt-in **relay**, `https://mcp.flarepunk.com/<account>/mcp`, with the disclosure: *Requests pass through Flarepunk in memory; use the workers.dev URL to avoid this.* The relay (`apps/cloud/src/relay.ts`) is stateless, writes one log line with the response status (or `relay_failed`) and nothing else, strips the client's network headers and never adds the front-door header, so the runtime still advertises the MCP Worker's own URL. Flarepunk's front door serves it on `mcp.flarepunk.com`; a self-hosted front door adds that route itself. The workers.dev URL is the recommended one: it is the URL the client reached and the URL the runtime advertises, with no third party in between.

The tools behind that URL are the `/v1` operations that carry `mcp: true`, plus `activity.list`, `architecture.get` and `database.query` — one read-only `SELECT` against a D1 database listed in the selected Worker's scanned architecture, at most 100 rows (`apps/runtime/src/mcp.ts`). Every tool call writes one sealed `activity` row and stores no result. While a migration has failed or the schema is ahead, a write tool is refused and reads keep working.

## Local dev

This runs cloud, the runtime and the dashboard. It needs a Cloudflare OAuth client and a seal key.

1. `apps/cloud/wrangler.json` carries the dev client id as the `OAUTH_PUBLIC_CLIENT_ID` var. That client is private and secretless: `token_endpoint_auth_method: none`, the `authorization_code` and `refresh_token` grants, and the redirect URI `http://localhost:5173/callback` exactly.
2. It must allow **every** scope listed in `apps/cloud/wrangler.json` (`OAUTH_SCOPES`), including `offline_access`. If even one is missing, every sign-in fails with `invalid_scope`.
3. `cp apps/cloud/.dev.vars.example apps/cloud/.dev.vars` and set `PROVISIONER_SEAL_KEY` — any long random string (`openssl rand -base64 32`). It seals the continuation; rotating it only invalidates continuations in flight. To use a client of your own, set `OAUTH_PUBLIC_CLIENT_ID` here as well, which overrides the var.

   There is no client secret to set. Without a client id and the seal key, every `/provision/v1/*` route answers `503 provisioner_not_configured`.
4. The Vite dev server serves `/config.json` with `oauthClientId` and `oauthScopes` empty, because the hosted build's client id is not yours. To exercise first connect locally, fill both in `localConfig` in `apps/dashboard/vite.config.ts` with the dev client's id.
5. `pnpm dev` starts cloud (`:8788`), the runtime (`:8787`) and the dashboard (`:5173`). Vite proxies `/provision`, `/cloud/v1/feedback`, `/cloud/v1/entitlements` and `/cloud/v1/templates` to the cloud Worker. Connect calls are never proxied: the dashboard calls the runtime at its own URL, so a locally running runtime needs `http://localhost:5173` in `DASHBOARD_ORIGINS` (it already is, in `apps/runtime/wrangler.json`). `pnpm dev:mcp` runs the MCP Worker on `:8789`; it forwards to whatever `flarepunk-runtime` its `RUNTIME` service binding resolves to.

First connect also needs a **signed release** to deploy: the provisioner fetches `RELEASES_ORIGIN/manifest.json` (default `https://releases.flarepunk.com`, override in `.dev.vars`), verifies the signature, and downloads both bundles. Build a tree from this repo with `node scripts/release/build.mjs`, sign it with a local key and serve it as `RELEASES_ORIGIN` (the procedure is in [Releases](releases.md)); without one, local dev exercises everything up to `/provision/v1/plan` and the runtime's own routes.

Screenshots need Browser Run. Locally the runtime has no `BROWSER` binding unless you add one, and `/connect/preview` then answers `404 no_screenshot`, which the dashboard draws as its skeleton. A remote browser binding needs `wrangler login`.

## Scopes

The scope list is `OAUTH_SCOPES` in `apps/cloud/wrangler.json` and `apps/cloud/wrangler.production.example.json`; the dashboard requests the same list from `/config.json`. The two lists are byte-identical — 58 scopes — and the provisioner requests none of them itself: it uses whatever the code was issued for, which is why the client and the list have to agree.

Requesting fewer scopes than the OAuth client allows is fine: the client is the ceiling, and the list here is what we ask for. A grant that was issued under an older, longer list keeps its old scopes until the user reconnects; nothing breaks in the meantime, and the next sign-in narrows it.

**Every scope, with the code that needs it, is in [first-connect.md](first-connect.md#scopes-we-ask-for)** — one row per scope, in the order the consent screen shows them. That table is the canonical one; this section only covers the mechanics of changing the list.

The rule that has cost the most time: **add the scope to the OAuth client first, confirm it on the client, then add it to `OAUTH_SCOPES`, then reconnect.** Adding it to the list first breaks every sign-in with `invalid_scope` for every user.

To find a scope id, ask the catalog rather than guessing:

1. `GET https://api.cloudflare.com/client/v4/oauth/scopes` with an API token on the target account, and search the result for the entry whose `name` matches. Use its `id` verbatim.
2. Add the id to the client's scope list: `PATCH /accounts/{account_id}/oauth_clients/{client_id}` with a token holding the OAuth Client Write permission (the dashboard's permission picker calls it "OAuth App Registrations"; an `artifacts.write` token does not grant it). Or use the client's scope picker in the dashboard.
3. Re-read the client with `GET /accounts/{account_id}/oauth_clients/{client_id}` and confirm every id is there before signing in again. One missing scope fails the same way.

A 403 from a route asks for a reconnect instead of showing an empty list, so a grant missing a scope still loads the architecture page; the affected cell says unavailable.

Three ids are worth spelling out because they look like mistakes and are not:

- **`workers-scripts.read` is requested.** An earlier version of this page said the client rejected it; the client accepts it and it is in `OAUTH_SCOPES` today. It covers reading a Worker's deployments, previews and schedules, which the overview and Deployments panes do.
- **`workers-scripts.write`, `workers-scripts.edit` and `workers-scripts.admin` are all requested.** Cloudflare's catalog lists three ids for modifying a Worker, and the docs do not say which one each endpoint checks, so the list carries all three: a grant with only one could fail on an endpoint we have not exercised. The picker labels `workers-scripts.edit` **Workers Edit**; `write` and `admin` are the API-token permission names for the same family.
- **`offline_access` is the refresh token.** Cloudflare adds it to a public client automatically; keep it in the list.

## The overview after a grant

Everything below is served by the runtime at `/connect/*` with a runtime bearer, on the runtime's own grant (`apps/runtime/src/connect/router.ts`).

- **`/`** opens the last selected Worker while it still exists, otherwise the first Project, otherwise first-run. The selected Worker is a settings key, not a session.
- **Architecture.** `GET /connect/architecture` reads the Worker's bindings, routes, hosts and zone settings and caches the map in KV for 7 days (`infra:<scriptName>`, sealed). `GET /connect/architecture/live` adds the live zone, DNS and edge reads. A failed read shows a partial page and asks for a reconnect.
- **Status page.** The dashboard reads `https://www.cloudflarestatus.com/api/v2/incidents/unresolved.json` (not the RSS feed) and shows a banner only for an unresolved incident naming API, Dashboard, Account Management or Workers. A failed lookup stays hidden.
- **Logs.** `GET /connect/workers/logs` reads stored Workers Logs (last hour first, `offset` for older pages). Live tail is a WebSocket: the browser first calls `POST /connect/ws-ticket` for a single-use, 30-second ticket, then opens `/connect/workers/logs/live?...&ticket=…`, because a browser cannot set headers on an upgrade. Idle (~45 s without a client ping) and a 15-minute cap close both. The dashboard never receives a Cloudflare `wsUrl` or access token.
- **Deployments.** `GET /connect/deployments` lists recent deployments. Rollback confirms, then creates a 100% deployment of that version; bindings and data are not reverted and `force` is not sent. `POST /connect/deployments/version-urls` can enable preview URLs without touching `workers.dev`.
- **Previews.** `GET /connect/previews` merges wrangler named previews with Workers Builds branch rows, deduped by name, slug and URL. A version URL pattern is shown but not loaded as a branch. Creating a preview from a branch is offered only when a repo is linked: the runtime posts to the branch preview route, expects 202, then polls `GET /connect/builds/current`.
- **Screenshots and icons.** `GET /connect/preview?preview=<slug>` captures a 1200×675 JPEG of the resolved public URL. The URL is always resolved server-side — from the infra map for production, from the preview resolver for a slug — and never taken from the request. The JPEG is cached in KV for 24 hours and served stale after 6 while it refreshes in `ctx.waitUntil`; the bytes are written only when they changed, which keeps writes far below KV's free limit. One capture runs per key at a time. A Browser Run `429` (the free plan's daily browser minutes) or a timeout serves the cached copy, or a `404` the dashboard draws as its skeleton. `GET /connect/icon?script=<name>` caches the site favicon for a day.
- **Data views.** `/connect/database`, `/connect/kv`, `/connect/vectorize` and `/connect/r2/*` read through the grant at request time and cap what they return. R2 objects and images reach the dashboard as blobs through `connectFetch`, because an `<img>` cannot send a bearer.
- **Code screen.** `GET /connect/repo` reads the `project_repos` row. Link, unlink, import, builds, branches, preview and README go through `/connect/repo*`. Zip upload, custom CI and multiple Workers per branch are not wired.
- **Free tier label.** `GET /connect/free-tier` (`apps/runtime/src/connect/free-tier.ts`) shows **Free Tier Eligible** when every detected Worker and bound service in the Project fits Workers Free limits: config checks (no dispatch namespaces, worker loaders, Containers or key-value-backed Durable Objects; `cpu_ms` ≤ 10; ≤ 5 cron triggers) plus this Project's usage since 00:00 UTC, month-to-date for R2. It is an estimate, not a limit: Free limits are account-wide, and a service whose usage cannot be read does not block the label. Cloudflare OAuth has no grantable billing scope, so the dashboard never shows account spend.
- **Teardown.** `/connect/teardown/plan` and `/connect/teardown` list what deleting a Project would remove, then do it after a confirmation.

## Isolation and seed (stopped)

After a branch is chosen, the modal offers Default vs Isolated D1/R2. Copy from production is a checkbox, off by default, labelled as production data. Isolated is disabled.

Default starts the Builds preview only, and does not attach production D1 or R2: Builds previews do not inherit production bindings, and those ids are reused only if the branch's Wrangler `previews` block already binds them. Durable Objects and Containers are auto-isolated by Cloudflare; D1, R2, KV, queues, Vectorize and secrets are not.

Isolated D1/R2 is not implemented. `apps/runtime/src/connect/provision.ts` refuses `mode: "isolated"` with `builds_cannot_bind_d1_r2` and creates no databases or buckets. Workers Builds cannot attach a custom D1 or R2 to the preview it creates. Evidence, checked 2026-11-03 against public docs:

- `POST /accounts/{account_id}/builds/triggers/{trigger_uuid}/builds` accepts `branch`, `commit_hash` and an optional `seed_repo` (at most two file overrides). No bindings field. https://developers.cloudflare.com/api/resources/workers_builds/subresources/triggers/methods/create_build/
- Builds `previews_base_config` is build command, deploy command, root directory and build-time environment variables. Runtime bindings come from the Wrangler `previews` block. https://developers.cloudflare.com/workers/ci-cd/builds/api-reference/
- `npx wrangler preview` has no binding override. D1 isolates only with a different `database_id` in that block; R2 only with a different `bucket_name`. https://developers.cloudflare.com/workers/previews/configuration/ and https://developers.cloudflare.com/workers/previews/resources/

`seed_repo` could rewrite `wrangler.json` for one build. That is still the `previews` block, and a bad rewrite would fail the build or leave new databases unbound.

## Operator steps this repo does not automate

These are manual and one-time. No script here performs them, for Flarepunk's own front door or for a self-hosted one:

- **Create the OAuth clients.** The production client is promoted to public (`token_endpoint_auth_method: none`) with the full scope list and the `https://app.flarepunk.com/callback` redirect. A public client needs `flarepunk.com` domain verification on the account that owns it, and the promotion cannot be undone. Local development uses a second, private client limited to `http://localhost:5173/callback`.
- **Verify the `flarepunk.com` domain** in the Cloudflare account that owns the client.
- **Generate the release signing key** (`node scripts/release/keygen.mjs` prints the public half), put its public half in `RELEASE_PUBLIC_KEYS` under a `keyId`, paste the private half into the `RELEASE_SIGNING_KEY` CI secret, and keep an offline copy.
- **Publish the release tree** to `releases.flarepunk.com`: bundles first, `manifest.json` last, so no runtime ever sees a manifest naming a bundle that is not there yet. The build names both bundles, `apps/runtime` and `apps/mcp`. The publish job in `.github/workflows/release.yml` does this on a tag; [Releases](releases.md) has the bucket, the token and the cache headers.
- **Deploy the MCP relay** if you want `mcp.flarepunk.com/<account>/mcp`: add the `mcp.flarepunk.example.com` custom domain from `apps/cloud/wrangler.production.example.json` to your cloud config. It is opt-in because agent requests then pass through Flarepunk in memory (`apps/cloud/src/relay.ts`).
- **Set the production secrets**: `PROVISIONER_SEAL_KEY`, plus `OAUTH_PUBLIC_CLIENT_ID` if you override the var, and the feedback mailbox bindings.

What Flarepunk's own front door has today: the production public client live with the `app.flarepunk.com` redirect and the dev client private; `prod-2026-12` the only trusted release key, with its private half in the CI secret and the operator's offline backup; `v0.1.0`, `v0.1.1` and `v0.1.2` published to the `flarepunk-releases` R2 bucket behind `releases.flarepunk.com`; the cloud Worker on `app.flarepunk.com/cloud/*`, `app.flarepunk.com/provision/*` and the `mcp.flarepunk.com` relay custom domain, bound to the `flarepunk-operator` D1 database; and `PROVISIONER_SEAL_KEY` set with the old user-data secrets deleted.
