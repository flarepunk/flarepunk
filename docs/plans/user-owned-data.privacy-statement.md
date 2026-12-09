# Flarepunk privacy and security posture (after the user-owned-data plan ships)
This describes the target design in `docs/plans/user-owned-data.md`. It is not true of today's hosted Connect, which still stores data in Flarepunk's D1 (`docs/privacy.md`). Don't publish it until Phase 2 migration and Phase 4 cleanup are done and the boundary checks pass.
## 1. Headline claim
Flarepunk's servers keep no project data and no Cloudflare credentials at rest. Your data and your Cloudflare token live in a D1 database and a Worker in your own Cloudflare account. Flarepunk's servers handle only the sign-in handshake and serve the software.
**Condition:** "no Cloudflare credentials at rest" is accurate only if the refresh-token question (open question 1) resolves as option (a), (b) or (c). Under (a), tokens pass through Flarepunk at each refresh but are not stored. Don't write "never sees your token" under (a).
## 2. Sign-in / privacy page statement (~120 words)
> **Your data stays in your Cloudflare account.** On first connect, Flarepunk creates a D1 database and a Worker called `flarepunk-runtime` in the account you choose. Your projects, team and activity are stored there, not on Flarepunk servers. Flarepunk's own servers do three things: complete the Cloudflare sign-in, serve the dashboard, and publish signed updates for the Worker. They keep no database. During sign-in, your Cloudflare access token passes through them once. They don't store it. [If option (a): The same happens each time your token is refreshed.] Cloudflare still sees and logs requests as your host. You can delete the database and Worker at any time.
The refresh sentence is conditional. Delete the bracketed text under (b) or (c).
## 3. What Flarepunk itself stores
All of this is on Flarepunk's side. The user's account holds the user data.
- **Static dashboard files.** HTML, JS and CSS, the same for every user.
- **`/version.json`.** The dashboard build id.
- **Signed release manifest.** It lists the runtime bundle hash, the version, the migrations and a signature. The runtime bundle itself is also hosted by Flarepunk, since the runtime fetches it when it self-updates. None of this is per-user.
- **OAuth client registration and secret.** There is one client registration for all users. The client secret is a Worker secret on cloud. The redirect URI is fixed.
- **Release-signing key.** It is held by Flarepunk.
- **Platform logs.** Cloudflare keeps request logs and observability data for Flarepunk's own Workers and static hosting. These typically include the IP address, user agent, URL, status and timing. Flarepunk controls the retention and configuration only in part.
  - The OAuth callback URL carries the authorization `code` and `state` in the query string. The plan says to turn off query-string logging on that route (Phase 4). The "never logged" claim holds only if that is done and verified. The code is short-lived and single-use. It is useless without the client secret and the PKCE verifier, but it should still be treated as sensitive.
- **Feedback or support messages**, if a feedback form remains on cloud. The plan doesn't say. Either remove it or list it here.
- **Hosted MCP.** The plan removes the hosted URL (open question 4). If it stays, cloud keeps its D1, which contradicts the headline.
- **Not stored on Flarepunk's side (target):** no D1, KV, R2 or Durable Object bindings on cloud, and no `waitUntil` writes. `check-boundaries.mjs` enforces this on bindings and writes. It cannot check Cloudflare's platform logs.
- **Transitional:** during the migration deadline, un-migrated users' rows stay in the old cloud D1. Once that deadline passes and the rows are deleted, the headline claim is accurate. Backups or Time Travel on the old D1 may keep rows for a period, which should be disclosed.
## 4. What transits Flarepunk but is not stored
- **OAuth authorization code.** It is in the callback URL. It is exchanged for tokens using Flarepunk's client secret.
- **Access and refresh tokens from the code exchange.** Cloud holds them in memory while handing them to your runtime. During provisioning, cloud writes the refresh token and the session signing key to your Worker's secrets with `PUT /scripts/{name}/secrets`. The plan says cloud discards them after this call. Cloud, as the dashboard's helper, necessarily sees the refresh token here. The same applies to the access token and to the provisioning calls.
  - Whether the browser or cloud makes the provisioning calls is not specified. Whichever component makes them sees the token.
- **Refresh relay (only if open question 1 resolves as (a)).** The runtime sends the refresh token to cloud, and cloud adds the client secret and returns new tokens. This repeats for every refresh, and Flarepunk's Worker sees live credentials each time. Anyone who compromised cloud, or any later change to it, could capture them. This claim is not "we never see anything"; it is "we see it and don't keep it."
- **Release manifest and bundle fetches.** The runtime fetches these from Flarepunk. The requests reveal that an installation exists, its IP and its version.
- **Handoff to the runtime** (open question 2). A one-time handoff goes from cloud to your runtime via the browser, so cloud sees the handoff value.
- **Not transiting:** record contents, D1 rows, KV, R2, logs and Cloudflare API responses. The browser calls the runtime in your account directly (`*.workers.dev`), so these don't touch Flarepunk. Cloudflare's own network carries them (see section 5).
## 5. What you still trust
- **Cloudflare.** It hosts your D1 and runtime, sees all traffic, holds the OAuth grant, and can read your data in D1. Cloudflare's own privacy and security terms apply. Flarepunk adds nothing to this.
- **Flarepunk's release and update path.** The runtime can update itself and has `workers-scripts.edit` in your account. A malicious or compromised release could run arbitrary code with your token, read all your data and change or delete Workers and D1 in the account. The plan flags this as a large blast radius (open question 5). The signed manifest limits the risk but is only as strong as the signing key's protection. If you require manual approval of updates (Phase 3), you still can't review the code unless you audit it.
- **Dashboard JS served by Flarepunk.** The dashboard is static, but Flarepunk serves it. A compromised dashboard can capture whatever the browser holds, such as the in-memory bearer token or session, or send requests to the runtime as you. The runtime's signed bundle does not protect against this, and the dashboard's own integrity depends on Flarepunk's hosting.
- **The OAuth client.** Cloudflare's consent screen says "Flarepunk". One client and secret are shared by all users. The token granted to the client carries the scopes you approve. If the secret leaked, it would let someone impersonate the app but would not by itself grant access to your account.
- **Other people in your org.** Teammates on other Cloudflare accounts need an identity the runtime can verify (open question 3). Until that is chosen, don't claim anything about teammate identity.
- **Your own account security.** The refresh token is a Worker secret in your account. Anyone with access to your Cloudflare account can read your D1, and with the right scopes can also read secrets by redeploying code.
## 6. Claims that depend on open questions
| Claim | Depends on | If it resolves otherwise |
|---|---|---|
| No credentials at rest on Flarepunk | Q1: (b) or (c) work, or (a) is stateless | Under (a) say "tokens pass through at each refresh"; never "never see your token." |
| Cloudflare grant is stored only in your account | Q1 | If the client secret has to be on the runtime, it is a shared secret on every installation, which is a different and weaker claim. Avoid this. |
| Under (c), "no refresh, no relay" | OAuth scopes allow token creation, which is unclear | If not, fall back to (a). |
| Under (b), no relay at all | Cloudflare supports a public client with PKCE | If not, fall back to (a) or (c). |
| Flarepunk doesn't see the browser session | Q2: the runtime serves the dashboard or uses in-memory bearer tokens | If cookies or a handoff are used, cloud sees the handoff value once. |
| Hosted MCP stores nothing | Q4: hosted MCP URL removed | If kept, say what it stores. |
| Teammate sign-in without Flarepunk | Q3 | If via cloud handoff, the OAuth code and token transit cloud for each member. |
| No logs of the OAuth code | Phase 4 log change is made and checked | Otherwise the code appears in platform logs. |
| Old data fully removed | Migration deadline and deletion run | Otherwise say "migrated users only." |
## Wording to avoid
- "Zero-knowledge", "we never see your data", "we never see your token."
- "Flarepunk cannot access your account." The release/update path and dashboard JS could, if compromised.
- "No logs." Cloudflare keeps platform logs for Flarepunk's Workers.
- "Encrypted so only you can read it." The plan drops the browser-key sealing. Data in D1 is readable by anyone with account access, and optional field sealing uses a runtime-held key.
