---
status: superseded by ADR 0003
---

# Cloud is the MCP authorization server; Cloudflare is only the login

> Superseded by [ADR 0003](0003-user-owned-runtime.md): the hosted MCP is gone and each user's Runtime runs its own authorization server, so Flarepunk no longer issues tokens for anyone.

The hosted MCP lives in `apps/cloud` and issues its own access and refresh tokens. Cloudflare OAuth is used only as the federated login and as the downstream API credential, and the refresh token never leaves Flarepunk. We rejected accepting a Cloudflare access token directly on `/mcp`: it has the wrong audience, carries Cloudflare scopes instead of Flarepunk roles, and has no Organization or Project context, so Flarepunk's guardrails (free-tier checks, validation gates, activity attribution) could not be enforced.

## Consequences

- Runtime keeps its own, separate OAuth server for stdio and `init` users; the two do not share tokens or code.
- Tokens are bound to one Organization and one Connection at consent time.
- Going public means setting a Cloudflare OAuth client's visibility to public, which is permanent, so the hosted MCP uses its own new client and the dashboard Connect client stays private.
