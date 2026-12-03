# Security policy

## Reporting a vulnerability

Email **team@flarepunk.com**. Please don't open a public issue for security problems.

Include what you found, how to reproduce it, and which part is affected (`apps/runtime`, `apps/cloud`, `apps/connect`, the dashboard or the CLI). We'll acknowledge your report, keep you updated while we fix it, and credit you when the fix ships unless you'd rather stay anonymous.

## Scope

Flarepunk handles access to other people's Cloudflare accounts, so we especially want to hear about:

- Cloudflare tokens or refresh tokens reaching the browser, logs or storage in plaintext
- record contents (D1 rows, KV values, R2 objects) being stored by Flarepunk
- a role or scope bypass, such as an `operator` running a `destructive` operation
- session, OAuth or MCP token flaws in `apps/cloud` or `apps/runtime`

The intended boundaries are described in [docs/privacy.md](docs/privacy.md).

`ALLOW_INSECURE_LOCAL=1` is a documented dev-only mode that skips auth on localhost. Enabling it in production is a misconfiguration, not a vulnerability.
