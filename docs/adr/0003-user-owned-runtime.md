---
status: accepted
---

# The user's data and grant live in a Runtime in their own account

Flarepunk keeps no project data and no Cloudflare credentials. On first connect, a stateless provisioner creates a small backend in the user's Cloudflare account — `flarepunk-runtime`, `flarepunk-mcp`, a D1 database and a KV namespace — and hands it the Cloudflare grant. The dashboard then talks to that Runtime directly, and Flarepunk's servers serve the dashboard and signed releases and nothing else. The one thing Flarepunk still stores about a person is the feedback they choose to send.

Two decisions follow from that shape and are hard to undo:

- **A public OAuth client, not a confidential one.** A confidential client has a secret that must live on a server we control, which would force every token refresh through Flarepunk and keep the grant in our hands. A public client (`token_endpoint_auth_method: none`, PKCE S256) has no secret, so the Runtime refreshes its own grant. The cost is that promoting a client to public needs `flarepunk.com` domain verification and cannot be reversed.
- **Signed auto-update, with no approval prompt.** The Runtime updates itself from `releases.flarepunk.com` using the grant it already has, so the release signature is the only thing between a compromised release host and code running in every user's account. We chose Ed25519 over Sigstore keyless signing because a Worker verifies it with `crypto.subtle` and nothing else.

## Considered options

- **Keep the confidential client and the hosted backend.** That is the design this replaces: it puts the refresh token, the projects and the sessions in Flarepunk's D1, and it needs a key we hold to read them. It is simpler, and it is the thing we did not want to promise.
- **Accept a Cloudflare access token directly on the MCP endpoint.** Rejected earlier for the same reason it is still wrong: the wrong audience, Cloudflare scopes instead of Flarepunk roles, and no Project context, so the guardrails cannot be enforced.
- **Sigstore keyless signing.** Better provenance story, but a certificate chain and Rekor verification inside a Worker that has to stay small and fast. The manifest shape already carries a detached signature and a key id, so adding it later is additive.

## Consequences

- The update path is the largest trust point in the system. A leaked signing key or a malicious release runs in every account; the mitigations are the key living only in CI secrets, reproducible bundles and a public release log. The rotation and key-loss procedures are in [Releases](../releases.md).
- The provisioner sees the grant once. It must stay stateless and unlogged, and `scripts/check-boundaries.mjs` enforces that: no `env.DB` in the provisioner, no KV, R2, queue or Durable Object on the cloud Worker, and invocation logs off.
- The dashboard is served by Flarepunk and holds a short-lived Runtime bearer in memory. A tampered build could misuse it while the tab is open, which is why the token is memory-only and short-lived.
- There is no data migration and no hosted fallback: the hosted side starts empty, and a browser with no stored Runtime URL goes through first connect again.
