# Install the runtime (CLI, MCP and the dashboard's backend)

`apps/runtime` is one Worker that does three jobs: it is the dashboard's backend, the `/v1` API the `flarepunk` CLI uses, and the `/mcp` endpoint agents talk to. It holds your Cloudflare grant — or, self-hosted, your API token — and your Projects, in your own account. Agents reach `/mcp` through `flarepunk-mcp`, a second Worker in the same account that forwards to it over a service binding; the dashboard shows that URL with a copy button ([Cloudflare Connect](cloudflare-connect.md#agents-the-mcp-url-and-the-relay)).

There are two ways to get one:

- **First connect, from the dashboard.** Flarepunk's stateless provisioner creates the Worker, its D1 database, its KV namespace and the `flarepunk-mcp` front door in the account you choose, then hands the grant over and forgets it. This is the path for people using the dashboard. It is described in [Cloudflare Connect](cloudflare-connect.md).
- **Self-hosted, from this repo.** The CLI creates and deploys the runtime with your own API token as a Worker secret. This is the path for working on `apps/runtime`, `packages/core` or the CLI. There is no Cloudflare OAuth grant, so the dashboard has nothing to talk to: a self-hosted runtime serves the CLI and MCP only.

Either way, the Cloudflare API token or grant stays in your account. It is never put in the browser, in `localStorage`, or in `apps/cloud`.

## Auth

- **CLI and MCP:** opaque bearer tokens. `flarepunk init` issues the first one to `--owner`, and stores it in `~/.flarepunk/config.json` (mode 600). Remote MCP can also use OAuth (authorization code + PKCE) against the runtime itself. Roles live in the runtime's `members` table, where the owner is the only member.
- **Dashboard:** a short-lived runtime bearer held in memory. The runtime issues it at `/install` and `/auth/exchange`, and renews it at `/auth/renew`. There is no cookie and no session table. Every `/connect/*` route requires it; the live log socket uses a single-use ticket instead, because a browser cannot set headers on an upgrade.
- **Cloudflare Access:** the runtime can verify Access JWTs (`ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`) for your own tools. CORS is an exact match on `DASHBOARD_ORIGINS`.
- **`ALLOW_INSECURE_LOCAL=1`** is dev only: it treats every request to localhost or 127.0.0.1 as the owner. Never set it on a deployed runtime.

## Self-hosted, CLI-first

Run from this repo, with Wrangler logged into the account that will own the data. If Wrangler complains that its install scripts did not run, approve `esbuild` and `workerd` with `pnpm approve-builds`.

```sh
pnpm install
pnpm --filter flarepunk-runtime exec wrangler login
CLOUDFLARE_API_TOKEN=... pnpm --filter @flarepunk/cli exec flarepunk init --owner you@example.com
```

`init` does the following:

- creates the `flarepunk` D1 database and writes its id into `apps/runtime/wrangler.json`
- adds `--dashboard-origin` (default `http://localhost:5173`) to `DASHBOARD_ORIGINS`
- sets the Worker secrets `CF_API_TOKEN`, `CF_ACCOUNT_ID` and `BOOTSTRAP_TOKEN`
- deploys the runtime
- bootstraps one owner token into `~/.flarepunk/config.json`

Known issue: `init` still runs `wrangler d1 migrations apply` for the runtime, which no longer has a Wrangler migrations directory, so it stops right after creating the database and writing its id. Until that call is removed, finish by hand: set `CF_API_TOKEN`, `CF_ACCOUNT_ID` and `BOOTSTRAP_TOKEN`, run `wrangler deploy`, then `POST /bootstrap`. The runtime applies its own migrations either way.

Bootstrap works only once, and only while `members` is empty. Then use the CLI and MCP:

```sh
pnpm --filter @flarepunk/cli exec flarepunk call projects.list
pnpm --filter @flarepunk/cli exec flarepunk mcp
```

`flarepunk mcp` is stdio MCP. It forwards to the runtime, and only operations with `mcp: true` become tools. `database.tables` is not a tool and does not accept SQL.

Remote MCP is `POST /mcp` on the runtime with `Authorization: Bearer`. An agent normally uses the MCP Worker's URL instead — `https://flarepunk-mcp.<account>.workers.dev/mcp`, shown with a copy button in the dashboard — because that is the URL the runtime advertises as its OAuth issuer; the Worker forwards the same request to the runtime over a service binding (`apps/mcp/src/index.ts`). A 401 carries `WWW-Authenticate` pointing at `/.well-known/oauth-protected-resource`.

`/mcp` offers the `/v1` operations that carry `mcp: true`, plus `activity.list`, `architecture.get` and `database.query`: one read-only `SELECT` against a D1 database already bound to the selected Worker, at most 100 rows (`apps/runtime/src/mcp.ts`). Every tool call writes one sealed `activity` row and stores no result, and a write tool is refused while a migration has failed or the schema is ahead.

The runtime migrates itself: the bundled migrations run on the first request of a new version, under a lease, with a D1 Time Travel bookmark taken first. `schema_migrations` is the only ledger, and the runtime creates it itself; there is no Wrangler migrations directory for `apps/runtime` and nothing adopts `d1_migrations`.

## Local dev

```sh
cp apps/runtime/.dev.vars.example apps/runtime/.dev.vars
# then set, in apps/runtime/.dev.vars:
ALLOW_INSECURE_LOCAL=1   # dev only: every request to localhost/127.0.0.1 is treated as the owner
CF_API_TOKEN=...         # optional: needed for live resource reads
CF_ACCOUNT_ID=...
```

```sh
pnpm dev:runtime                              # wrangler dev on :8787
curl http://127.0.0.1:8787/v1/projects        # 200, as owner, no token
```

To use the CLI against it, write `~/.flarepunk/config.json` (mode 600) by hand with `"runtimeOrigin": "http://127.0.0.1:8787"` and any non-empty `"token"`. Local mode does not check the token. `flarepunk init` writes that file only for a deployed runtime.

To point the dashboard at a local runtime, that runtime needs `http://localhost:5173` in `DASHBOARD_ORIGINS` (it already is in `apps/runtime/wrangler.json`) and a grant row, which only first connect writes. A runtime with no grant reports `disconnected`, and the dashboard routes to `/connect`.

## Contract

Every operation in `packages/core` declares `version`, `scope` (`read`, `write`, `destructive`) and `mcp`. The runtime sends `x-flarepunk-contract`, and a client that sees an older Worker stops instead of guessing.

D1 stores Cloudflare resource ids and Flarepunk metadata: Projects, resources, previews, repos, activity, members, settings and the grant. Live resource state is read from the Cloudflare API at request time. Project-level labels are sealed under a key the runtime generated for itself; see [privacy.md](privacy.md#your-backend-what-it-holds) for the table-by-table list.

## Updates

A runtime updates itself from signed releases. On `/health` and on the daily cron it fetches `RELEASES_ORIGIN/manifest.json`, verifies the Ed25519 signature against the keys it ships, compares versions, downloads the bundles, checks their sha256, and re-uploads itself through your own grant with the bindings it already has. Migrations run on the new version's first request; `flarepunk-mcp` is uploaded only after those succeed. Any failure keeps the running version and shows a warning in the dashboard. The manifest format, the signing key and the rotation procedure are in [Releases](releases.md).
