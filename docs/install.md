# Install the runtime (CLI and MCP)

This guide deploys `apps/runtime` to your Cloudflare account and uses it from the `flarepunk` CLI or an MCP client. The Cloudflare API token is a Worker secret in your account. It is never put in the browser, in `localStorage`, or in `apps/cloud`.

CLI and MCP calls go to the runtime with a bearer token stored only in `~/.flarepunk/config.json` (mode 600).

> **No dashboard here.** The dashboard runs on `apps/cloud` (Connect Cloudflare sign-in and hosted Projects), not on the runtime. See the README for running and deploying it.

## Auth

- CLI and MCP: opaque bearer tokens. `flarepunk init` issues the first token to `--owner`. Remote MCP can also use OAuth (authorization code + PKCE) against the runtime. Roles live in the user's D1 `members` table.
- Browser calls: the runtime can still verify Cloudflare Access JWTs (`ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`) and allows CORS from `DASHBOARD_ORIGINS`, for your own tools. The Flarepunk dashboard does not use it.
- `ALLOW_INSECURE_LOCAL=1` is dev-only. It authenticates as owner only when the hostname is localhost. Never set it on a deployed runtime.

The Cloudflare Connect grant signs the browser into one Cloudflare account and is separate from a project's primary Worker.

## CLI-first

From this repo, with Wrangler logged into the account that will own the data. If Wrangler fails because its install scripts did not run, approve `esbuild` and `workerd` with `pnpm approve-builds`.

```sh
pnpm install
pnpm --filter flarepunk-runtime exec wrangler login
CLOUDFLARE_API_TOKEN=... pnpm --filter @flarepunk/cli exec flarepunk init --owner you@example.com
```

`init` creates D1, writes the database id into `apps/runtime/wrangler.json`, applies migrations, sets Worker secrets, deploys the runtime, and bootstraps one owner token. Bootstrap works once, and only while `members` is empty.

Then use the CLI or MCP:

```sh
pnpm --filter @flarepunk/cli exec flarepunk call projects.list
pnpm --filter @flarepunk/cli exec flarepunk mcp
```

`flarepunk mcp` is stdio MCP. It forwards to the runtime. Tools exist only for operations with `mcp: true`. `database.tables` is not a tool and does not accept SQL.

Remote MCP is `POST /mcp` on the runtime with `Authorization: Bearer`. A 401 includes `WWW-Authenticate` pointing at `/.well-known/oauth-protected-resource`.

## Contract

Every operation has `version`, `scope` (`read`, `write`, `destructive`), and `mcp`. The runtime sends `x-flarepunk-contract`. If the Worker is older than the client, the client stops.

D1 stores Cloudflare resource ids and Flarepunk metadata (projects, feed, members, settings). Live resource state is read from the Cloudflare API at request time, with the Worker secret.

## Cloud

`apps/cloud` stores accounts, organizations, memberships, projects and their resource ids, sessions, activity and feedback. The full table-by-table list, and what is sealed, is in [Privacy boundary](privacy.md). The dashboard may call `GET /cloud/v1/entitlements` and `GET /cloud/v1/templates`. It must not send a Cloudflare token there. AI consent is a row in that database. This repo does not call a model.

The overview stores an OAuth refresh token in `connections`, sealed with the session cookie. See [Cloudflare Connect](cloudflare-connect.md). The token is not in the browser and not in dashboard config.

## Move a runtime project to cloud

A one-shot copy, not a sync. The export holds the project name, its Workers and its resource ids; it never holds the runtime origin or token.

1. `flarepunk export --project <name> --out <file>` writes the manifest (file mode 0600).
2. Ask your agent, signed in to the hosted MCP, to call `projects.import` with the file's content as `manifest`. Pass `name` if the cloud organization already has a project of that name, and `primary_script` if the export lists several Workers.

D1 databases that exist in your Cloudflare account are attached; the rest are skipped with a reason. A runtime project can be imported once.
