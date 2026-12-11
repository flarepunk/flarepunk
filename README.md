# Flarepunk

Flarepunk is a control room for a Cloudflare account. It groups Workers, D1, KV, R2, queues and other resources into **Projects**. People can work on those Projects from a dashboard, and agents can work on them over MCP. Both get guardrails that Cloudflare itself does not provide, such as operation scopes, roles, activity attribution and free-tier checks.

Your Projects and your Cloudflare grant live in a small backend that Flarepunk sets up **in your own Cloudflare account**. Flarepunk's own servers keep no project data and no Cloudflare credentials; the only thing they store about you is feedback you choose to send.

> Status: `v0.1.2`, published and deployed. The signed release is live at `releases.flarepunk.com` and the hosted front door serves this build. The npm packages are still `0.0.0` and unpublished, so run the CLI, SDK and MCP server from this repo.

## Contents

1. [How it fits together](#how-it-fits-together)
2. [Repo layout](#repo-layout)
3. [Getting started: local](#getting-started-local)
4. [Self-hosting](#self-hosting)
5. [Privacy and security](#privacy-and-security)
6. [CLI and MCP](#cli-and-mcp)
7. [Development checks](#development-checks)
8. [Further docs](#further-docs)
9. [License](#license)

## How it fits together

```
app.flarepunk.com                 static dashboard, the same for everyone
   │
   ├── first connect only ──► provisioner (stateless, on Flarepunk)
   │                             creates the resources, hands over the grant, keeps nothing
   │
   └── everything else ─────► flarepunk-runtime.<sub>.workers.dev   in the user's account
                                 ├── D1  flarepunk-data   projects, activity, the grant
                                 └── KV  flarepunk-cache  architecture map, screenshots

agents ─────────────────────► flarepunk-mcp.<sub>.workers.dev/mcp ──► runtime
agents, relay (opt-in) ─────► mcp.flarepunk.com/<sub>/mcp ─────────► the same Worker, through Flarepunk
```

| Component | Path | What it is | What it stores |
|---|---|---|---|
| Dashboard | `apps/dashboard` | Static React + Vite UI. Calls the user's Runtime directly. Dev server on `:5173`. | Nothing per user. The backend URL in `localStorage`; the session bearer in memory; a non-extractable device key in IndexedDB so a reload does not need Cloudflare again. |
| Cloud | `apps/cloud` | The stateless provisioner (`/provision/v1/*`), two operator endpoints, feedback, and the opt-in MCP relay. Dev on `:8788`. | `feedback`, `entitlements`, `templates`. One D1 database, nothing else. |
| Runtime | `apps/runtime` | The user's backend: the dashboard's API (`/connect/*`), the CLI's `/v1` operations, `/mcp`, the OAuth refresh, migrations, retention and self-update. Dev on `:8787`. | The user's Projects, activity and Cloudflare grant, in the user's own D1 and KV. |
| MCP | `apps/mcp` | The front door agents talk to: forwards `/mcp` and the OAuth paths to the Runtime over a service binding. Dev on `:8789`. | Nothing. No storage binding and no token of its own. |
| Releases | `scripts/release`, `.github/workflows/release.yml` | Builds, signs, verifies and publishes the manifest every Runtime updates from: the `flarepunk-releases` R2 bucket behind `releases.flarepunk.com`. | Nothing per user. |

The **provisioner** runs first connect: it exchanges the OAuth code as a public client, creates `flarepunk-runtime`, `flarepunk-mcp`, `flarepunk-data` and `flarepunk-cache` in the account the user chose, and hands the grant to the Runtime's single-use `/install`. It writes nothing and logs no URL. See [docs/cloudflare-connect.md](docs/cloudflare-connect.md).

The **runtime** owns everything after that. It refreshes its own grant (a public client has no secret, so no refresh needs to pass through Flarepunk), serves the dashboard's routes with its own bearer, and updates itself from signed **releases** through the user's grant. See [docs/install.md](docs/install.md) and [docs/releases.md](docs/releases.md).

The **MCP Worker** (`apps/mcp`) is the agent-facing front door in the same account. It forwards `/mcp` and the OAuth paths to the Runtime over a service binding, so an MCP client holds one URL, and it stores nothing. The dashboard shows that URL with a copy button, next to the opt-in relay that passes requests through Flarepunk in memory. See [docs/cloudflare-connect.md](docs/cloudflare-connect.md#agents-the-mcp-url-and-the-relay).

Terms such as Account, Runtime, Installation, Connection, Project and Resource are defined in [GLOSSARY.md](GLOSSARY.md). The reasoning behind the split is [ADR 0003](docs/adr/0003-user-owned-runtime.md).

## Repo layout

pnpm workspace. Requires Node ≥ 22 and pnpm 10.

| Path | What it is |
|---|---|
| `apps/dashboard` | Static React + Vite UI (Kumo, Tailwind). Holds no Cloudflare token. |
| `apps/runtime` | The Worker installed in the user's account: dashboard backend, `/v1`, `/mcp`, OAuth refresh, migrations, retention cron, self-update. |
| `apps/cloud` | The stateless Worker: provisioner, entitlements and templates, feedback, the opt-in MCP relay. The route and table allowlist is `apps/cloud/src/allowlist.ts`. |
| `apps/mcp` | The MCP front door in the user's account: forwards `/mcp` and the OAuth paths to the Runtime. No storage, no token. |
| `packages/core` | Schema, operations (with `version`/`scope`/`mcp` contract), packs, the release manifest format, and D1 migrations (`migrations/runtime`, `migrations/cloud`). |
| `packages/sdk` | Client generated from core (`pnpm generate`). |
| `packages/cli` | `flarepunk` CLI: `init`, `call`, `mcp`, `connect`, `export`. |
| `scripts/` | `check-boundaries.mjs` (privacy lint), `boundary-rules.mjs`, `release/` (build, sign, keygen), `oauth-public-client-test.mjs`. |
| `docs/` | Install, privacy, Connect, self-hosting, releases and ADRs. |

## Getting started: local

```sh
pnpm install
# If Wrangler complains about missing install scripts:
pnpm approve-builds   # approve esbuild and workerd
```

### Dashboard and first connect

This runs cloud, the runtime and the dashboard. It needs a Cloudflare OAuth client and a seal key.

1. `apps/cloud/wrangler.json` carries the local dev client id as the `OAUTH_PUBLIC_CLIENT_ID` var. That client is **private** (only its own account can authorize it) and secretless: `token_endpoint_auth_method: none`, the `authorization_code` and `refresh_token` grants, the redirect URI `http://localhost:5173/callback` exactly, and **every** scope listed in `OAUTH_SCOPES`. One missing scope fails every sign-in with `invalid_scope`. To drive a client of your own instead, set `OAUTH_PUBLIC_CLIENT_ID` in `.dev.vars` to override the var.
2. `cp apps/cloud/.dev.vars.example apps/cloud/.dev.vars` and set `PROVISIONER_SEAL_KEY` (32+ random bytes). The var above supplies the client id; without both, every `/provision/v1/*` route answers `503`.
3. The Vite dev server serves `/config.json` with `oauthClientId` and `oauthScopes` empty, because the hosted build's client id is not yours. To exercise first connect, fill both in `localConfig` in `apps/dashboard/vite.config.ts` with the dev client's id.
4. `pnpm dev` starts cloud (`:8788`), the runtime (`:8787`) and the dashboard. Open http://localhost:5173 and choose **Connect Cloudflare**. `pnpm dev:mcp` runs the MCP Worker on `:8789`; it forwards to whatever `flarepunk-runtime` its service binding resolves to.

First connect also deploys a signed release, so it needs a `RELEASES_ORIGIN` that serves a manifest and both bundles (`apps/runtime` and `apps/mcp`). Build a tree from this repo with `node scripts/release/build.mjs` and sign it with a local key, or point `RELEASES_ORIGIN` at one you already published; without one, local dev exercises everything up to `/provision/v1/plan` and all of the runtime's own routes. Screenshots need a Browser Run binding and `wrangler login`; without one the preview card shows a skeleton and everything else works.

Full details, the scope gotchas and the first-connect steps: [docs/cloudflare-connect.md](docs/cloudflare-connect.md).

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
pnpm dev:runtime                              # wrangler dev on :8787
curl http://127.0.0.1:8787/v1/projects        # 200, as owner, no token
```

To use the CLI against it, write `~/.flarepunk/config.json` (mode 600) by hand with `"runtimeOrigin": "http://127.0.0.1:8787"` and any non-empty `"token"`. Local mode does not check the token. `flarepunk init` writes this file only for a deployed runtime.

## Self-hosting

Both halves are yours to host: the front door (static dashboard, stateless provisioner, release tree) and a Runtime. Neither needs the other.

- **Host the front door:** one D1 database for the operator tables, the dashboard as a Custom Domain, the cloud Worker as a route, a public OAuth client, a seal key and a published release tree (in Flarepunk's own setup, an R2 bucket behind a custom domain), plus the optional relay route if you want `mcp.flarepunk.com/<account>/mcp`. The cloud Worker itself binds no R2 bucket, no KV namespace and no Durable Object.
- **Self-host a Runtime:** `flarepunk init` creates the database, deploys the Worker and writes one owner token. `init` currently stops at a leftover `wrangler d1 migrations apply` call; [docs/install.md](docs/install.md#self-hosted-cli-first) has the manual finish.

Step by step, including the operator steps this repo does not automate: [docs/self-hosting.md](docs/self-hosting.md).

## Privacy and security

The full account — every table, every key, what passes through and for how long — is in [docs/privacy.md](docs/privacy.md). The short version:

- **Your data stays in your Cloudflare account.** Projects, activity, settings and the Cloudflare grant are in your Runtime's D1 and KV. Flarepunk's servers hold no project data and no Cloudflare credentials.
- **The only user data Flarepunk keeps is feedback you send**: the message, the context you attach and the email you type so we can reply.
- **The grant passes through once.** On first connect the stateless provisioner sees your Cloudflare token, holds it in memory for seconds and writes nothing. Between the interactive steps the browser holds a sealed continuation that expires in ten minutes; the seal key is Flarepunk's, so the browser cannot read inside it.
- **Agents reach your backend through a Worker in your account.** `flarepunk-mcp` forwards agent requests to your Runtime and keeps nothing; the dashboard shows its URL with a copy button. The opt-in relay `mcp.flarepunk.com/<account>/mcp` passes those requests through Flarepunk in memory, which is why the workers.dev URL comes first and the relay is labelled.
- **No cookies and no token in the browser.** The dashboard authenticates to your Runtime with a short-lived bearer kept in memory. `scripts/boundary-rules.mjs` allows exactly three `sessionStorage` keys and one `localStorage` key, none of them a credential. Remembering the device adds one non-extractable ECDSA key in IndexedDB (`apps/dashboard/src/device-key.ts`); only its public half reaches your Runtime, so a reload gets a fresh bearer without a Cloudflare round trip, and logout revokes it.
- **Your Runtime owns your grant.** A public OAuth client has no secret, so refresh happens inside your account. The refresh token rotates on every use; one caller refreshes at a time; `invalid_grant` asks you to reconnect instead of retrying with a stale token.
- **Sealed at rest.** Project names, Worker names, resource labels, preview names and URLs, repo details, activity summaries and the grant are AES-GCM under a `FIELD_KEY` the Runtime generated for itself inside `/install`. Flarepunk never sees that key.
- **Signed updates.** Your Runtime updates itself from a manifest signed with the `prod-2026-12` Ed25519 key, whose private half exists only as a CI secret and in the operator's offline backup. A compromised release host cannot push code into your account without it.
- **Designed to run comfortably within Cloudflare's free tier.** That is deliberately soft: we do not promise it is free.
- **Guardrails are checked, not claimed.** `scripts/check-boundaries.mjs` fails on: a cloud binding other than the one D1 database; invocation logs turned on; a cloud migration that leaves a non-operator table behind; key material or a client secret in cloud source; `env.DB` in the provisioner or the relay; a token or browser-storage access in the MCP Worker; a browser-storage key outside the allowlist; a Cloudflare token endpoint reached from anywhere but the two allowed modules on each side; a project-table write that skips sealing; a credential-shaped log line in the runtime; and any real email address or account subdomain in committed source.

## CLI and MCP

```sh
pnpm --filter @flarepunk/cli exec flarepunk call projects.list
pnpm --filter @flarepunk/cli exec flarepunk mcp            # stdio MCP, forwards to your runtime
pnpm --filter @flarepunk/cli exec flarepunk connect        # prints the dashboard's sign-in URL
pnpm --filter @flarepunk/cli exec flarepunk connect status # reads FLAREPUNK_RUNTIME_URL and asks it for /health
pnpm --filter @flarepunk/cli exec flarepunk export --project <id|name> --out project.json
```

- `flarepunk init --owner you@example.com` installs a self-hosted Runtime and bootstraps one owner token. See [docs/install.md](docs/install.md).
- `flarepunk connect` does not sign in — Cloudflare consent needs a browser — so it points at `<dashboard>/connect`. `connect status` reports the version, schema and install state of the backend in `FLAREPUNK_RUNTIME_URL`. Disconnecting is a dashboard action too.
- Agents use `https://flarepunk-mcp.<account>.workers.dev/mcp`, which the dashboard shows with a copy button. The Worker forwards to the Runtime over a service binding, and a 401 points to `/.well-known/oauth-protected-resource`, so an MCP client can register and authorize against the Runtime itself. The tools are the `/v1` operations plus `activity.list`, `architecture.get` and `database.query` (one read-only `SELECT`, at most 100 rows); every call writes one sealed activity row and stores no result.
- The opt-in relay `https://mcp.flarepunk.com/<account>/mcp` is served by Flarepunk's front door (`apps/cloud/src/relay.ts`) and passes agent requests through Flarepunk in memory. A self-hosted front door adds that route itself.
- `export` writes a one-shot manifest of a Project (mode 0600, no runtime origin or token).

## Development checks

```sh
pnpm check        # boundary lint + SDK generation + typecheck across the workspace
pnpm generate     # regenerate packages/sdk from packages/core
pnpm test         # every *.test.ts, with Node's built-in runner
node scripts/test.mjs apps/runtime   # tests under one path
```

Tests fake Cloudflare by injecting `fetch`, so they make no live API calls. CI (`.github/workflows/ci.yml`) runs `pnpm check`, `pnpm test` and the dashboard build, and fails if `packages/sdk` is out of date.

The boundary lint also rejects real email addresses and `*.workers.dev` account subdomains in app code, configs and scripts. Use `example.com` / `example.workers.dev` placeholders, and keep real values in `.dev.vars` or Worker secrets. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Further docs

- [docs/install.md](docs/install.md): the runtime, auth, the contract and updates
- [docs/first-connect.md](docs/first-connect.md): every resource first connect creates, every scope with the code that needs it, and how to remove it
- [docs/privacy.md](docs/privacy.md): the privacy boundary in full
- [docs/cloudflare-connect.md](docs/cloudflare-connect.md): the public OAuth client, first connect, scopes, the overview and previews
- [docs/self-hosting.md](docs/self-hosting.md): hosting the front door and a Runtime
- [docs/releases.md](docs/releases.md): the manifest, signing, rotation and publishing
- [docs/worker-previews-model.md](docs/worker-previews-model.md): how Worker Previews are modeled
- [docs/adr/](docs/adr/): architecture decisions, including [user-owned data](docs/adr/0003-user-owned-runtime.md) and [licensing](docs/adr/0002-licensing.md)
- [GLOSSARY.md](GLOSSARY.md): domain language

## License

Flarepunk is open source. The repository has two licenses:

| Path | License |
|---|---|
| `apps/*` (dashboard, cloud, runtime) | [AGPL-3.0-only](LICENSE), with an attribution term in [NOTICE](NOTICE) |
| `packages/core`, `packages/sdk`, `packages/cli` | [Apache-2.0](packages/sdk/LICENSE) |

**You can** use, self-host, modify and redistribute Flarepunk, including commercially. Building on the SDK, CLI or MCP tools carries no copyleft: your own code can use any license.

**If you change the apps and let others use your version** (by distributing it or hosting it over a network), you must offer them the source of your version under the AGPL.

**Attribution.** Keep the notice *"Based on Flarepunk (https://github.com/flarepunk/flarepunk), © Aubry LLC."* in the interface and in [NOTICE](NOTICE). In the dashboard it sits in the account menu and the sign-in footer. You can restyle or move it, but keep it reachable. The section 7(b) term in [NOTICE](NOTICE) sets this out.

**Name and logo.** The Flarepunk name and logo aren't covered by either license. See [TRADEMARKS.md](TRADEMARKS.md). Forks you distribute need a different name.

For a commercial license without the AGPL obligations, open an issue. Contributions require signing the [CLA](CLA.md). The reasoning is in [ADR 0002](docs/adr/0002-licensing.md).
