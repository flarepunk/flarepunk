# Self-hosting Flarepunk

There are two things you can host, and they are independent:

- **The Flarepunk front door.** The static dashboard, the stateless provisioner that runs first connect, and the release tree. This is what `app.flarepunk.com` is.
- **A Runtime.** A Worker in an account that holds that account's Projects and Cloudflare grant. Every user of the front door gets their own; you can also install one for yourself from the CLI, with no front door at all.

The front door keeps no user data and no Cloudflare credentials, so hosting it is a static site plus one small Worker.

> **Status.** Flarepunk's own front door (`app.flarepunk.com`) is deployed this way, from a local `wrangler.production.json` copied from the examples. A first-time self-host from the example configs is checked with `wrangler deploy --dry-run` but not run end to end here. Open an issue if a step does not match what you see.

## Host the front door

Everything is served from one hostname, for example `flarepunk.example.com`, on a zone in your Cloudflare account. The dashboard is a **Custom Domain** on that hostname, so Cloudflare creates its DNS record and certificate. The cloud Worker (`/cloud/*`, `/provision/*`) is a **route** on the same hostname, and routes run in front of a Custom Domain Worker. One origin keeps the dashboard's CORS allowlist simple.

### 1. Create the resources

```sh
cd apps/cloud
npx wrangler login
npx wrangler d1 create flarepunk-operator       # note the database_id
```

That is the only resource. The cloud Worker binds one D1 database, `flarepunk-operator`, holding `feedback`, `entitlements` and `templates`; it has no KV namespace, no R2 bucket and no Durable Object, and `scripts/check-boundaries.mjs` fails if one appears. The schema is one baseline migration (`packages/core/migrations/cloud/0001_init.sql`), applied by `pnpm --filter flarepunk-cloud run migrate:production` before the deploy.

### 2. Create the production configs

Each app has a `wrangler.production.example.json`. Copy it to `wrangler.production.json` (gitignored) and replace `flarepunk.example.com`, `example.com`, the `database_id` and the zeroed `OAUTH_PUBLIC_CLIENT_ID`:

```sh
for app in cloud dashboard; do cp apps/$app/wrangler.production.example.json apps/$app/wrangler.production.json; done
```

The cloud config needs a route for the provisioner as well as the operator endpoints — `flarepunk.example.com/cloud/*`, `flarepunk.example.com/provision/*` and, for the opt-in MCP relay, the `mcp.flarepunk.example.com` custom domain. The example file lists all three; drop the relay entry if you do not want agent requests passing through your Worker (`apps/cloud/src/relay.ts`).

Optional, for the dashboard's **Send feedback** form: add a `send_email` binding named `SUPPORT_EMAIL` to the cloud config, and set the vars `SUPPORT_EMAIL_TO` and `SUPPORT_EMAIL_FROM`. Without all three, feedback is stored in D1 but not emailed.

### 3. Create the public OAuth client (manual)

This is the one step no script here performs.

- Create a Cloudflare OAuth client and promote it to a **public** client (`token_endpoint_auth_method: none`, PKCE S256) with the `authorization_code` and `refresh_token` grants. A public client needs `flarepunk.com` domain verification on the account that owns it, and it cannot be undone.
- Register the redirect URI `https://flarepunk.example.com/callback` exactly.
- Allow every scope in `OAUTH_SCOPES` (`apps/cloud/wrangler.json`), including `offline_access`. One missing scope fails every sign-in with `invalid_scope`. The ids and the order to change them in are in [Cloudflare Connect](cloudflare-connect.md#scopes).

### 4. Set the secrets and vars

```sh
cd apps/cloud
npx wrangler secret put PROVISIONER_SEAL_KEY -c wrangler.production.json   # openssl rand -base64 32
```

`OAUTH_PUBLIC_CLIENT_ID` is a var in the production config: replace its zeroed placeholder with your client's id. There is no client secret, because the client is public. Without both values, every `/provision/v1/*` route answers `503 provisioner_not_configured`.

Set `DASHBOARD_ORIGIN` to your hostname (it is in the example config) and, if the runtime should accept a different origin, `RUNTIME_DASHBOARD_ORIGIN`; that value is written into each runtime's `DASHBOARD_ORIGINS` at install.

### 5. Publish releases

Every runtime updates itself from `RELEASES_ORIGIN` (default `https://releases.flarepunk.com`). Point it at your own host and publish a tree there, or the first connect has nothing to install. Flarepunk's own tree lives in an R2 bucket behind a custom domain; any static host that serves the same paths works. A manifest names both bundles — `apps/runtime` and `apps/mcp` — so the build bundles each and fails with `release_target_missing` when one is absent, instead of writing half a release.

```sh
node scripts/release/keygen.mjs --key-id my-front-door   # prints the public key and the RELEASE_PUBLIC_KEYS line
node scripts/release/build.mjs --version 0.1.0 --out dist/release
RELEASE_SIGNING_KEY=… node scripts/release/sign.mjs --key-id my-front-door
```

`node scripts/release/smoke.mjs` runs the same build in a temp directory and checks that both bundles are named, which is worth running before you sign anything.

`packages/core/src/release.ts` ships one trusted key, `prod-2026-12`, which signs Flarepunk's own releases. A self-hosted front door adds its own public key to `RELEASE_PUBLIC_KEYS` under its own `keyId` **before** building, and signs with that `keyId`: a runtime verifies only the keys its own build carries, and a manifest signed by a key the runtime does not trust is refused. Upload the bundles first and `manifest.json` last. The full procedure, the rotation path and the key-loss path are in [Releases](releases.md).

### 6. Point the dashboard at your origins

The dashboard build ships `apps/dashboard/public/config.json`, filled in with Flarepunk's own origins and production client id. Replace them with yours:

```json
{
  "cloudOrigin": "https://flarepunk.example.com",
  "provisionerOrigin": "",
  "oauthClientId": "<your public client id>",
  "oauthScopes": "<the same list as OAUTH_SCOPES>",
  "docsUrl": "",
  "repoUrl": "",
  "accountId": ""
}
```

`provisionerOrigin` empty means "the cloud origin", which is right for the single-origin setup. `docsUrl` and `repoUrl` are optional links on the sign-in screen. Without `oauthClientId` the dashboard says the install is not configured, because there is no other way in.

### 7. Deploy

```sh
pnpm deploy:production    # cloud (migrations, then deploy), then the dashboard
```

Deploy the dashboard at least once before testing the cloud routes: its Custom Domain creates the hostname's DNS record. Or one at a time: `pnpm deploy:cloud`, `pnpm deploy:dashboard`.

### 8. Check it

- `https://flarepunk.example.com/` shows the sign-in screen.
- `https://flarepunk.example.com/cloud/v1/entitlements` returns `{"packs":["core"]}`.
- `https://flarepunk.example.com/provision/v1/exchange` with a `POST` and an empty body returns `400`, not `404`: the route exists and the provisioner is configured.
- With the relay route deployed, `https://mcp.flarepunk.example.com/<account>/mcp` returns the MCP Worker's own answer — a `401` carrying `www-authenticate` — rather than `404`.

## Self-host a Runtime

This deploys `apps/runtime` to your own account, with your Cloudflare API token as a Worker secret. It serves the CLI and MCP; the dashboard has nothing to talk to, because there is no OAuth grant.

```sh
pnpm --filter flarepunk-runtime exec wrangler login   # log into the account that will own the data
CLOUDFLARE_API_TOKEN=... pnpm --filter @flarepunk/cli exec flarepunk init --owner you@example.com
```

`init` creates the `flarepunk` D1 database, sets `CF_API_TOKEN`, `CF_ACCOUNT_ID` and `BOOTSTRAP_TOKEN`, deploys the Worker, and writes an owner token to `~/.flarepunk/config.json` (mode 600). Bootstrap works once, and only while `members` is empty. The runtime applies its own bundled migrations on its first request. `init` currently stops at a leftover `wrangler d1 migrations apply` call; [Install the runtime](install.md#self-hosted-cli-first) has the manual finish.

Never set `ALLOW_INSECURE_LOCAL` on a deployed runtime. [Install the runtime](install.md) covers auth, the contract and updates.
