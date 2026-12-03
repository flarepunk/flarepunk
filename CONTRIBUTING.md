# Contributing

Thanks for helping. Flarepunk is source-available under [FSL-1.1-ALv2](LICENSE.md). By opening a pull request, you agree that your contribution is licensed under the same terms.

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

## Terminology

Use the domain terms in [GLOSSARY.md](GLOSSARY.md). Record architecture decisions as ADRs in [docs/adr/](docs/adr/).
