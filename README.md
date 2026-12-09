# Flarepunk

Flarepunk is a control room for a Cloudflare account. It groups Workers, D1, KV, R2, queues and other resources into **Projects**. People can work on those Projects from a dashboard, and agents can work on them over MCP. Both get guardrails that Cloudflare itself does not provide, such as operation scopes, roles, activity attribution and free-tier checks.

> Status: pre-release, `0.0.0`. Nothing is published to npm. Run everything from this repo.

## Contents

1. [How it fits together](#how-it-fits-together)
2. [Repo layout](#repo-layout)
3. [Getting started: local](#getting-started-local)
4. [Self-hosting on Cloudflare](#self-hosting-on-cloudflare)
5. [Privacy and security](#privacy-and-security)
6. [CLI and MCP](#cli-and-mcp)
7. [Development checks](#development-checks)
8. [Further docs](#further-docs)
9. [License](#license)

## How it fits together

Flarepunk has two ways to run:

- **Dashboard + hosted MCP** (`apps/cloud`, `apps/connect`, `apps/dashboard`). People sign in with **Connect Cloudflare** (OAuth). Projects, organizations and activity live in cloud's D1, and agents use the same Projects over cloud's MCP server. This is the main product.
- **Runtime for CLI and MCP** (`apps/runtime`). A Worker you deploy to your own account, holding your API token as a secret and your Projects in your own D1. Use it from the `flarepunk` CLI or any MCP client. It has no dashboard.

The Workers:

- **`apps/cloud`**: Connect OAuth, sessions, organizations, Projects, the hosted MCP server, activity and the retention cron. It calls the Cloudflare API with the user's OAuth grant.
- **`apps/connect`**: screenshots and icons for the overview (Browser Run + R2). It reaches cloud through a service binding.
- **`apps/dashboard`**: the static UI. It talks only to cloud and connect.
- **`apps/runtime`**: the self-hosted API for the CLI and MCP.

| | Runtime (`apps/runtime`) | Cloud (`apps/cloud`) |
|---|---|---|
| Used by | CLI and MCP clients | Dashboard and MCP clients |
| Who calls the Cloudflare API | A Worker in *your* account, using your API token as a Worker secret | The cloud Worker, using your Cloudflare OAuth grant |
| Where metadata lives | Your D1 (`flarepunk`) | The operator's D1 (`flarepunk-cloud`) |
| Agent auth | Bearer token from `flarepunk init`, or OAuth + PKCE against the runtime | Flarepunk's own OAuth server, with Cloudflare as the federated login ([ADR 0001](docs/adr/0001-cloud-is-mcp-authorization-server.md)) |
| MCP | `flarepunk mcp` (stdio) or `POST /mcp` on the runtime | `POST /mcp` on cloud |

A runtime Project can be copied into cloud once with `flarepunk export` and the hosted MCP's `projects.import` ([details](docs/install.md#move-a-runtime-project-to-cloud)).

Terms such as Account, Organization, Connection, Project and Resource are defined in [GLOSSARY.md](GLOSSARY.md).

## Repo layout

pnpm workspace. Requires Node ≥ 22 and pnpm 10.

| Path | What it is |
|---|---|
| `apps/dashboard` | Static React + Vite UI (Kumo, Tailwind). Talks only to cloud and connect. Never holds a Cloudflare token. Dev server on `:5173`. |
| `apps/runtime` | Worker installed in the user's account for the CLI and MCP. Serves `/v1` and `/mcp` and stores Projects in that account's D1. Dev on `:8787`. |
| `apps/cloud` | Hosted Worker: Connect OAuth, orgs/projects, hosted MCP, activity, retention cron. The route and table allowlist is in `apps/cloud/src/allowlist.ts`. Dev on `:8788`. |
| `apps/connect` | Preview/screenshot Worker for the overview frame (Browser Run + R2). Dev on `:8789`. |
| `packages/core` | Schema, operations (with `version`/`scope`/`mcp` contract), packs, and D1 migrations (`migrations/runtime`, `migrations/cloud`). |
| `packages/sdk` | Client generated from core (`pnpm generate`). |
| `packages/cli` | `flarepunk` CLI: `init`, `call`, `mcp`, `connect`, `export`, `disconnect`. |
| `scripts/` | `check-boundaries.mjs` (privacy lint), `create-mcp-oauth-client.mjs`, `cloudflare-connect-check.mjs`. |
| `docs/` | Install, privacy, Connect and ADRs. |

## Getting started: local

```sh
pnpm install
# If Wrangler complains about missing install scripts:
pnpm approve-builds   # approve esbuild and workerd
```

### Dashboard (recommended)

This runs cloud, connect and the dashboard. It needs a Cloudflare OAuth client.

1. Create a **private** Cloudflare OAuth client with the `authorization_code` and `refresh_token` grants.
2. Register this redirect URI exactly: `http://localhost:5173/cloud/v1/connect/callback`.
3. Allow **every** scope listed in `OAUTH_SCOPES` in `apps/cloud/wrangler.json`. If even one is missing, every login fails with `invalid_scope`.
4. `cp apps/cloud/.dev.vars.example apps/cloud/.dev.vars` and set `OAUTH_CLIENT_ID` and `OAUTH_CLIENT_SECRET`. Also set `OAUTH_TOKEN_AUTH_METHOD` if your client uses `client_secret_basic`.
5. Optional: `TOKEN_ENCRYPTION_KEY` in the same file (32 random bytes, base64, e.g. `openssl rand -base64 32`). Without it, project fields stay plaintext locally. The hosted MCP also needs the `MCP_OAUTH_*` vars.
6. `pnpm dev` starts cloud (`:8788`), connect (`:8789`) and the dashboard. Open http://localhost:5173 and choose **Connect Cloudflare**.

In dev, Vite serves `/config.json` (cloud and connect on the dashboard's own origin) and proxies `/cloud` (including WebSockets) to `:8788` and `/connect/v1` to `:8789`. The connect Worker uses a **remote** Browser Run binding, so screenshots need `wrangler login`. Without it, the preview frame shows a skeleton and everything else still works.

Full details and scope gotchas: [docs/cloudflare-connect.md](docs/cloudflare-connect.md).

### Runtime for CLI and MCP (no OAuth client needed)

Use this to work on `apps/runtime`, `packages/core` or the CLI.

```sh
cp apps/runtime/.dev.vars.example apps/runtime/.dev.vars
# then set, in apps/runtime/.dev.vars:
ALLOW_INSECURE_LOCAL=1   # dev only: every request to localhost/127.0.0.1 is treated as the owner
CF_API_TOKEN=...         # optional: needed for live resource reads
CF_ACCOUNT_ID=...
```

```sh
pnpm dev:runtime                              # applies runtime migrations to local D1, wrangler dev on :8787
curl http://127.0.0.1:8787/v1/projects        # 200, as owner, no token
```

To use the CLI against it, write `~/.flarepunk/config.json` (mode 600) by hand with `"runtimeOrigin": "http://127.0.0.1:8787"` and any non-empty `"token"`. Local mode does not check the token. `flarepunk init` writes this file only for a deployed runtime.

## Self-hosting on Cloudflare

### Dashboard + hosted MCP

> **Beta.** These steps are checked with `wrangler deploy --dry-run` against the example configs, but a full production deploy from this repo has not been run end to end yet. Open an issue if a step doesn't match what you see.

Everything is served from one hostname, for example `flarepunk.example.com`, on a zone in your Cloudflare account. The dashboard is a **Custom Domain** on that hostname, so Cloudflare creates its DNS record and certificate. Cloud (`/cloud/*`, `/mcp`, `/oauth/*`, `/.well-known/oauth-*`) and connect (`/connect/v1/*`) are **routes** on the same hostname, and routes run in front of a Custom Domain Worker. One origin keeps the session cookie first-party.

**1. Create the resources**

```sh
cd apps/cloud
npx wrangler login
npx wrangler d1 create flarepunk-cloud       # note the database_id
npx wrangler r2 bucket create flarepunk-previews
```

**2. Create the production configs**

Each app has a `wrangler.production.example.json`. Copy it to `wrangler.production.json` (gitignored) and replace `flarepunk.example.com`, `example.com` and the `database_id`:

```sh
for app in cloud connect dashboard; do cp apps/$app/wrangler.production.example.json apps/$app/wrangler.production.json; done
```

Optional, for the dashboard's **Send feedback** form: add a `send_email` binding named `SUPPORT_EMAIL` to the cloud config, and set the vars `SUPPORT_EMAIL_TO` and `SUPPORT_EMAIL_FROM`. Without all three, feedback is stored in D1 but not emailed.

**3. Create the OAuth clients**

- **Dashboard sign-in:** a private Cloudflare OAuth client, as in local dev, with the redirect URI `https://flarepunk.example.com/cloud/v1/connect/callback`.
- **Hosted MCP** ([ADR 0001](docs/adr/0001-cloud-is-mcp-authorization-server.md)): a second client with the redirect URI `https://flarepunk.example.com/oauth/callback`. The script prints the request and sends nothing until you add `--apply`:
  ```sh
  MCP_CLIENT_URI=https://flarepunk.example.com node scripts/create-mcp-oauth-client.mjs
  MCP_CLIENT_URI=https://flarepunk.example.com CF_API_TOKEN=... CF_ACCOUNT_ID=... node scripts/create-mcp-oauth-client.mjs --apply
  ```

**4. Set the secrets**

```sh
cd apps/cloud
npx wrangler secret put OAUTH_CLIENT_ID          -c wrangler.production.json
npx wrangler secret put OAUTH_CLIENT_SECRET      -c wrangler.production.json
npx wrangler secret put TOKEN_ENCRYPTION_KEY     -c wrangler.production.json   # required: openssl rand -base64 32
npx wrangler secret put MCP_OAUTH_CLIENT_ID      -c wrangler.production.json
npx wrangler secret put MCP_OAUTH_CLIENT_SECRET  -c wrangler.production.json
```

If the Worker doesn't exist yet, `secret put` offers to create it. Keep `TOKEN_ENCRYPTION_KEY` safe: losing it makes sealed project details unreadable.

**5. Deploy**

```sh
pnpm deploy:production    # cloud (migrations, then deploy), then connect, then the dashboard
```

Deploy the dashboard at least once before testing the cloud routes: its Custom Domain creates the hostname's DNS record.

Or one at a time: `pnpm deploy:cloud`, `pnpm deploy:connect`, `pnpm deploy:dashboard`. The dashboard build ships `apps/dashboard/public/config.json`. Leave `cloudOrigin` and `connectOrigin` empty for the single-origin setup above. Optionally set `docsUrl` and `repoUrl` to show **Learn more** and **View on GitHub** on the sign-in screen.

**6. Check it**

- `https://flarepunk.example.com/` shows the sign-in screen.
- `https://flarepunk.example.com/cloud/v1/connect/status` returns `{"status":"disconnected"}`.
- `https://flarepunk.example.com/.well-known/oauth-authorization-server` returns the MCP OAuth metadata.
- Sign in, launch a Project, then connect an MCP client to `https://flarepunk.example.com/mcp`.

### Runtime for CLI and MCP

This deploys `apps/runtime` to your account. Your Cloudflare token and your metadata stay in that account.

```sh
pnpm --filter flarepunk-runtime exec wrangler login   # log into the account that will own the data
CLOUDFLARE_API_TOKEN=... pnpm --filter @flarepunk/cli exec flarepunk init --owner you@example.com
```

`init` does the following:

- creates the `flarepunk` D1 database and writes its id into `apps/runtime/wrangler.json`
- applies migrations
- sets the Worker secrets `CF_API_TOKEN`, `CF_ACCOUNT_ID` and `BOOTSTRAP_TOKEN`
- deploys the runtime
- bootstraps one owner token into `~/.flarepunk/config.json` (mode 600)

Bootstrap works only once, and only while `members` is empty. Then use the [CLI and MCP](#cli-and-mcp) commands.

Never set `ALLOW_INSECURE_LOCAL` on a deployed runtime.

## Privacy and security

The full table-by-table account is in [docs/privacy.md](docs/privacy.md). The short version follows.

**Principles**

- **Record contents never get stored by Flarepunk.** This covers D1 rows, KV values, R2 objects, queue payloads, logs and secret values. With the runtime, they never leave your account. With hosted cloud, they pass through the Worker in memory and are never written to D1, KV, R2 or logs. D1 error text is not logged, because it can echo SQL or values.
- **No token in the browser.** The dashboard never receives a Cloudflare access or refresh token, nothing goes in `localStorage`, and there is no endpoint that returns a Cloudflare token.
- **Store as little as possible.** Flarepunk keeps Cloudflare resource ids and project wiring. Live state is read from the Cloudflare API at request time. From Cloudflare `/user`, only the sign-in email is read. Names are never stored.

**Runtime**

- The Cloudflare API token is a Worker secret in your account. CLI and MCP tokens are opaque bearer tokens, stored locally only in `~/.flarepunk/config.json` (mode 600).
- Roles live in your D1 `members` table.

**Cloud: encryption at rest**

| Data | Protection |
|---|---|
| Dashboard refresh token, infra map cache, dashboard PKCE verifier | AES-GCM with a key derived (HKDF) from the HttpOnly session cookie. A D1 copy alone cannot open them. |
| Agent (MCP) refresh token | AES-GCM with the `TOKEN_ENCRYPTION_KEY` Worker secret |
| Project names, Workers, labels, previews, repo info, activity summaries | AES-GCM per column, with a key derived from `TOKEN_ENCRYPTION_KEY`. Lookups use a keyed HMAC. |
| Session ids, OAuth codes and tokens Flarepunk issues | SHA-256 hashes only |
| Email, org/membership rows, Cloudflare ids | Plaintext (needed for sign-in, invites and API calls) |

**Retention.** A daily cron (`apps/cloud/src/retention.ts`) deletes the following:

- expired OAuth artifacts
- sessions idle 12 h or older than 7 days
- stale invites
- activity older than 90 days

**Least privilege for agents.** Every operation in `packages/core` declares a `scope` (`read`, `write` or `destructive`) and an `mcp` flag. Only `mcp: true` operations become tools. Roles gate scopes; for example, an `operator` cannot run `destructive` operations. The runtime sends `x-flarepunk-contract`, and clients refuse to talk to an older Worker.

**Enforced in CI-style checks.**

- `scripts/check-boundaries.mjs` fails on any of these:
  - token names in dashboard/connect code
  - plaintext credential or record-content columns in cloud migrations
  - writes to sealed tables that skip `sealField`/`sealForSession`
  - any module outside a short allowlist that touches the Cloudflare token endpoint
- `apps/cloud/src/privacy.test.ts` asserts that no plaintext secrets or project details are at rest.

**Known gap.** Hosted Connect still proxies data requests through the cloud Worker in memory. Routing them through a runtime in the user's account would close that gap, but it is a design change.

## CLI and MCP

```sh
pnpm --filter @flarepunk/cli exec flarepunk call projects.list
pnpm --filter @flarepunk/cli exec flarepunk mcp            # stdio MCP, forwards to your runtime
pnpm --filter @flarepunk/cli exec flarepunk export --project <name> --out project.json
```

- Remote MCP on the runtime: `POST /mcp` with `Authorization: Bearer …`. A 401 points to `/.well-known/oauth-protected-resource`.
- `export` writes a one-shot manifest (mode 0600, no runtime origin or token). An agent signed in to the hosted MCP can pass it to `projects.import`. See [docs/install.md](docs/install.md#move-a-runtime-project-to-cloud).

## Development checks

```sh
pnpm check        # boundary lint + SDK generation + typecheck across the workspace
pnpm generate     # regenerate packages/sdk from packages/core
pnpm test         # every *.test.ts, with Node's built-in runner
node scripts/test.mjs apps/cloud   # tests under one path
```

Tests fake Cloudflare by injecting `fetch`, so they make no live API calls. CI (`.github/workflows/ci.yml`) runs `pnpm check`, `pnpm test` and the dashboard build, and fails if `packages/sdk` is out of date.

The boundary lint also rejects real email addresses and `*.workers.dev` account subdomains in app code, configs and scripts. Use `example.com` / `example.workers.dev` placeholders, and keep real values in `.dev.vars` or Worker secrets. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Further docs

- [docs/install.md](docs/install.md): runtime install for CLI and MCP, auth and the contract
- [docs/privacy.md](docs/privacy.md): privacy boundary in full
- [docs/cloudflare-connect.md](docs/cloudflare-connect.md): OAuth client setup, scopes, overview, previews and builds
- [docs/worker-previews-model.md](docs/worker-previews-model.md): how Worker Previews are modeled
- [docs/adr/](docs/adr/): architecture decisions, including [licensing](docs/adr/0002-licensing.md)
- [GLOSSARY.md](GLOSSARY.md): domain language

## License

Flarepunk is open source. The repository has two licenses:

| Path | License |
|---|---|
| `apps/*` (dashboard, cloud, connect, runtime) | [AGPL-3.0-only](LICENSE), with an attribution term in [NOTICE](NOTICE) |
| `packages/core`, `packages/sdk`, `packages/cli` | [Apache-2.0](packages/sdk/LICENSE) |

**You can** use, self-host, modify and redistribute Flarepunk, including commercially. Building on the SDK, CLI or MCP tools carries no copyleft: your own code can use any license.

**If you change the apps and let others use your version** (by distributing it or hosting it over a network), you must offer them the source of your version under the AGPL.

**Attribution.** Keep the notice *"Based on Flarepunk (https://github.com/flarepunk/flarepunk), © Aubry LLC."* in the interface and in [NOTICE](NOTICE). In the dashboard it sits in the account menu and the sign-in footer. You can restyle or move it, but keep it reachable. The section 7(b) term in [NOTICE](NOTICE) sets this out.

**Name and logo.** The Flarepunk name and logo aren't covered by either license. See [TRADEMARKS.md](TRADEMARKS.md). Forks you distribute need a different name.

For a commercial license without the AGPL obligations, open an issue. Contributions require signing the [CLA](CLA.md). The reasoning is in [ADR 0002](docs/adr/0002-licensing.md).
