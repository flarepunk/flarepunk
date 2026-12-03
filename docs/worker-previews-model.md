# Workers, environments, and previews — the model

## 1. A Wrangler file can define several Workers

One `wrangler.json`/`wrangler.toml` can describe more than one deployable Worker:

```
wrangler.json
├── top level            → Worker: my-worker
└── env.staging           → Worker: my-worker-staging
```

- Top-level settings are not "the production environment." They are just the
  default Worker, named whatever `name` says (`my-worker`).
- Each `[env.<name>]` block is a **separate Worker**, deployed as
  `<name>-<env>` (`my-worker-staging`). It has its own routes, bindings,
  triggers, and deployment history. It only exists if you add that block.
- There is no environment named `preview` by default. If you want a
  persistent `my-worker-preview` Worker, you define `[env.preview]`
  yourself, same as `staging` or `dev`.

So "environments" = extra named Workers declared in one config file, not
modes of a single Worker.

## 2. Each Worker has its own deployment history

A Worker (whether `my-worker` or `my-worker-staging`) is a name with a
stack of uploaded builds:

```
my-worker
├── production deployment  ← current live build, served on production routes
├── version A (older upload)
└── version B (older upload)
```

`wrangler deploy` uploads a build and makes it the current production
deployment for that Worker. `wrangler deploy --env staging` does the same
for `my-worker-staging`. Two different Workers, two independent histories.

## 3. Branch Previews are a second, separate thing: extra deployments under one Worker

`npx wrangler preview` does **not** create a new Worker and does **not**
require an environment. It adds a named, branch-scoped deployment under
whichever Worker you target:

```
my-worker                          (no --env → previews live here)
├── production deployment
├── preview "feature-login"  → own URL, own settings from `previews` block
├── preview "feature-signup" → own URL, own settings
└── preview "fix-123"        → own URL, own settings
```

```
my-worker-staging                  (--env staging → previews live here instead)
├── production deployment (staging's own)
├── preview "feature-login"
└── preview "feature-signup"
```

Key points:

- Many branch previews can run **at the same time** under the same Worker,
  each with its own URL (`<preview>-<worker>.<subdomain>.workers.dev`) and
  its own "deployment URL" pinned to one upload.
- A preview does not inherit the Worker's production bindings/vars/secrets.
  It only gets what you put in that Worker's `previews` config block.
- Durable Objects and Containers are auto-provisioned per preview (isolated
  by default). KV/D1/R2/etc. are shared with production only if the preview
  explicitly binds the same resource ID.
- Service bindings from a preview call the bound Worker's **production**
  deployment, not that Worker's preview. Routes and cron triggers still
  target production.
- `--env` just tells `wrangler preview` which Worker to attach the branch
  preview to. It does not change what a preview is.

## 4. The whole picture

```
Wrangler file
│
├── Worker: my-worker                (top-level config)
│   ├── production deployment
│   └── branch previews (0..N)       (npx wrangler preview)
│
└── Worker: my-worker-staging        (env.staging, optional, you define it)
    ├── production deployment (staging's own build/settings)
    └── branch previews (0..N)       (npx wrangler preview --env staging)
```

Three independent axes, don't collapse them:

| Concept | What it is | How many at once | Own URL | Own bindings |
|---|---|---|---|---|
| Worker (`name`, `env.<x>`) | A deployable app with its own routes/bindings/history | As many as you declare `env.*` blocks | Yes, production route(s) | Yes, fully separate config |
| Branch Preview | A named, isolated deployment under one Worker | Many, simultaneously, per Worker | Yes, preview URL + pinned deployment URL | Only what's in that Worker's `previews` block; DOs/containers auto-isolated, other resources shared unless re-bound |
| Version URL | One uploaded version viewed directly | One per uploaded version | Yes, but uses production bindings | No — reuses the Worker's production resources |

If it helps as a one-liner: **Workers are different apps, previews are
branches of one app, version URLs are just a window into one upload of an
app's production config.**

Dashboard create on `/` starts a Workers Builds preview (`npx wrangler preview`
via the Builds trigger), not a local `npx wrangler preview` from this app and
not a version URL. Bindings still come only from that Worker's `previews`
block. Builds does not attach custom D1 or R2.
