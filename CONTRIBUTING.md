# Contributing

Thanks for helping. Flarepunk is open source: `apps/*` are [AGPL-3.0-only](LICENSE) (with the attribution term in [NOTICE](NOTICE)) and `packages/*` are [Apache-2.0](packages/sdk/LICENSE).

## Contributor License Agreement

Before we can merge your first pull request, you need to sign the [CLA](CLA.md). The CLA bot comments on your PR with instructions. Reply with the sentence it gives you, once, and it covers all your future contributions.

You keep the copyright in your work. The CLA gives Aubry LLC a license to use it, including the right to relicense it, for example to offer Flarepunk under a commercial license alongside the AGPL. This keeps the project's licensing in one place.

## Setup

Node ≥ 22 (CI uses 24) and pnpm 10. Then follow [Getting started: local](README.md#getting-started-local).

## Before you open a PR

```sh
pnpm check   # boundary lint + SDK generation + typecheck
pnpm test    # all tests
```

- If you change an operation in `packages/core`, run `pnpm generate` and commit `packages/sdk`.
- Tests must not call Cloudflare. Inject a fake `fetch`, as the existing tests do.
- Keep PRs focused. One change per PR is easiest to review.

## Rules the boundary lint enforces

These are in `scripts/check-boundaries.mjs`. They exist because Flarepunk handles other people's Cloudflare accounts.

- **No Cloudflare token in the browser.** No token names, no `localStorage`, and `sessionStorage` only for the `fp-first-run` UI flag.
- **No plaintext secrets at rest.** Cloud migrations never add token or record-content columns, and project-level rows are written through `sealField`.
- **One path to Cloudflare tokens.** Only a short allowlist of modules may refresh or exchange tokens.
- **No operator-specific values in the repo.** No real email addresses or `*.workers.dev` account subdomains. Use `example.com` / `example.workers.dev` placeholders.

Read [docs/privacy.md](docs/privacy.md) before you touch `apps/cloud`.

The lint also enforces the license split:

- `apps/*` are `AGPL-3.0-only` and `packages/*` are `Apache-2.0`, and each package ships its `LICENSE`.
- Nothing in `packages/` imports from `apps/`. Apache code must not depend on AGPL code.
- The dashboard keeps the attribution notice from `apps/dashboard/src/attribution.ts`.

## Terminology

Use the domain terms in [GLOSSARY.md](GLOSSARY.md). Record architecture decisions as ADRs in [docs/adr/](docs/adr/).
