# Flarepunk privacy and security posture (target, after `user-owned-data.md` ships)

This describes the target design in `docs/plans/user-owned-data.md` (draft v2). It is not true of today's hosted Connect. Publish it only once Phases 0–4 have shipped and the boundary checks pass. A draft by Sonnet was revised on 2026-12-09 to reflect the decisions.

## 1. Headline

Flarepunk's servers keep no project data and no Cloudflare credentials. Your projects, activity and Cloudflare grant live in a small backend that Flarepunk sets up in your own Cloudflare account. The only thing Flarepunk stores about you is feedback you choose to send.

## 2. Sign-in / privacy page statement

> **Your data stays in your Cloudflare account.** On first connect, Flarepunk sets up a small backend in the account you choose: two Workers (`flarepunk-runtime`, `flarepunk-mcp`), a D1 database (`flarepunk-data`) and a KV namespace (`flarepunk-cache`). Your projects, settings, activity and Cloudflare sign-in grant are stored there, not on Flarepunk servers. During that first setup, your Cloudflare token passes through Flarepunk's setup service once. It isn't stored or logged. After that, the dashboard talks directly to your backend. Flarepunk only serves the dashboard and signed updates. Feedback you send is stored by Flarepunk. It's designed to run comfortably within Cloudflare's free tier, and you can delete it any time.

## 3. What Flarepunk stores

- **Feedback you send:** the message, any context you choose to attach, and your email address so we can reply. This is the only user data Flarepunk keeps. It is used only to respond and to improve the product.
- **Static dashboard files** (`app.flarepunk.com`). These are the same for every user.
- **Signed release manifest and bundles** (`releases.flarepunk.com`). These are not per-user.
- **One public OAuth client registration.** A public client has no client secret.
- **The release-signing identity.** This is a Sigstore keyless CI identity or a CI-held key.
- **Platform request logs.** Cloudflare keeps these for Flarepunk's own Workers: IP address, user agent, path, status and timing. Query strings and bodies are not logged on the provisioner or the relay. That is enforced by configuration, and the boundary check covers it.

## 4. What passes through Flarepunk without being stored

- **First connect only.** The OAuth code and the resulting tokens pass through the stateless provisioner, which creates your backend and hands the grant to it. They are held in memory for seconds.
- **New browser lookup (optional).** The same one-time hop happens if you sign in on a new browser and choose automatic lookup instead of pasting your backend URL.
- **`mcp.flarepunk.com` (opt-in only).** If you use the easy MCP URL, agent requests and responses pass through Flarepunk in memory. Using `flarepunk-mcp.<you>.workers.dev` avoids this.
- **Update checks.** Your backend fetches the release manifest. That request reveals that an installation exists, along with its IP address and version.
- **Not passing through Flarepunk:** record contents, D1 rows, KV values, R2 objects, logs, token refreshes and all dashboard API traffic after setup.

## 5. What you still trust

- **Cloudflare.** It hosts your backend and data, and it issues your grant.
- **Flarepunk's releases.** Your backend updates itself automatically from signed releases and can edit Workers in your account. A malicious or compromised release could misuse that access. Signing, reproducible builds and a public release log reduce this risk but don't remove it.
- **The dashboard code served by Flarepunk.** It runs in your browser and holds a short-lived backend token while it is open.
- **People with access to your Cloudflare account.** They can read your Flarepunk data and grant, the same as any other data in the account.

## 6. Claims that still depend on open items

| Claim | Depends on |
|---|---|
| Token refresh never passes through Flarepunk | Phase 0 live test: a public client can refresh without a secret |
| Nothing is logged during setup | The provisioner log configuration plus the boundary check |
| Free-tier wording | Keep the soft wording ("designed to run comfortably within"). Don't promise "free". |

## Wording to avoid

- "Zero-knowledge", "we never see your token" (the provisioner sees it once), "Flarepunk cannot access your account" (the update path can), "no logs".
