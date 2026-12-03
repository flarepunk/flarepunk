# Privacy boundary

Flarepunk is a control room for a Cloudflare account. Record contents stay in Cloudflare. What Flarepunk keeps is the minimum needed to sign you in and to remember how your project is wired. Your token and infrastructure map are sealed with a key only your browser holds; project details are sealed with a Worker-held key; what remains in plaintext is the account basics (email, organization, team).

## Two components

The runtime and cloud store different things. The dashboard and the hosted MCP use cloud. The runtime runs on its own, in your account, for the CLI and MCP.

| | Runtime (`apps/runtime`) | Cloud: Connect + hosted MCP (`apps/cloud`) |
|---|---|---|
| Who calls the Cloudflare API | A Worker in your account, with your API token as a Worker secret | Our Worker, with your OAuth grant |
| Where metadata lives | Your D1 | Our D1 (`flarepunk-cloud`) |
| Record contents | Never leave your account | Pass through our Worker in memory; never written to D1, KV, R2 or logs |

## Hosted: what is at rest in our D1

| Data | Form | Readable by a D1 copy? |
|---|---|---|
| Session id | `sha256(cookie)` | No |
| Dashboard Cloudflare refresh token (`connections.refresh_token`) | AES-GCM, key derived (HKDF) from your session cookie | No. Only your browser holds the cookie. |
| Infra map cache (`infra_cache.document_json`): Workers, bindings, routes, hosts, zone settings | AES-GCM, same session key, bound to the script name | No |
| Agent (MCP) Cloudflare refresh token (`cf_connections.refresh_token_enc`) | AES-GCM with the `TOKEN_ENCRYPTION_KEY` Worker secret (agents have no cookie) | Not without that secret |
| Account email (`accounts.email`, `connections.user_email`, feedback) | Plaintext; it is the sign-in username and the org-invite match | Yes |
| Name | **Never read or stored.** Only the sign-in email is taken from Cloudflare `/user`. Old name columns were cleared in migration 0026. | — |
| Project details: project names and Workers, resource labels, preview Workers/names/URLs, repo namespace/name/branch, Cloudflare account names | AES-GCM with a key derived (HKDF) from the `TOKEN_ENCRYPTION_KEY` Worker secret, bound to the column. Lookups use a keyed HMAC (`*_hash`). | Not without that secret |
| Activity feed | Actor, tool, `{kind, op, id}` changes, and a one-line summary sealed like project details. Never query results. Kept 90 days. | Summary: not without the secret. Who/when/which tool: yes. |
| Cloudflare ids (account, resource, preview, deployment) and project mode | Plaintext; opaque ids needed to call Cloudflare | Yes, as ids only |
| Organizations, memberships, roles, org names | Plaintext | Yes |
| Sign-in verifiers (PKCE) | Dashboard: sealed with the session cookie. Agent: sealed with the Worker key. Both expire in 10 min. | No |
| OAuth codes, access and refresh tokens we issue | SHA-256 hashes only | No |
| Feedback you send | The message and the context you submit | Yes |

Why two kinds of key: agents call tools with no browser, and teammates in an org each have their own cookie, so project details must be readable by the Worker for any authorised caller. The browser-only key is used where only one browser ever needs the value.

Equal values share a lookup hash, so a database reader can tell two projects have the same name without learning it. The HMAC is keyed, so names cannot be guessed offline without the Worker secret.

Rows written before migration 0025 are sealed by the daily job (`apps/cloud/src/seal-legacy.ts`, up to 200 rows per table per run); readers accept both forms until then. Without `TOKEN_ENCRYPTION_KEY` (local dev only) project details stay plaintext and `project_fields_unsealed` is logged once.

Cookie-sealed values are a cache, not a source of truth: a lost or expired cookie makes them unreadable and the next request rescans (a cold load of 1–3 s) or asks you to reconnect.

## Hosted: what passes through but is never stored

D1 rows and cell edits, KV values, R2 objects, queue and vector payloads, Worker logs and live tail, and secret values you write. Error logs record status and error codes only. D1 error text is not logged because it can echo SQL or values.

## Retention

A daily cron (`apps/cloud/src/retention.ts`) deletes expired OAuth pending/codes/tokens, sessions idle 12 h or older than 7 days (with their cache), expired or revoked invites, the address on accepted invites, and activity older than 90 days (the newest row per org is kept so sequence numbers never restart).

## Guardrails

- `scripts/check-boundaries.mjs` scans every cloud migration for credential or record-content columns, and fails if the sealed columns are written without `sealForSession`.
- `scripts/check-boundaries.mjs` also fails if any file inserts into `projects`, `project_resources`, `project_previews`, `project_repos` or `activity` without `sealField`.
- `apps/cloud/src/privacy.test.ts` proves no plaintext token, hostname, project name, Worker name, label, preview or repo is at rest, that a wrong cookie cannot open sealed data, that no person's name is stored or returned, and that retention runs.
- There is no endpoint that returns a Cloudflare token. `POST /cloud/v1/connect/token` was removed.

## Not yet done

Data requests (D1, KV, R2, logs) for hosted Connect still proxy through our Worker. Routing them through a runtime Worker in the user's own account would remove even in-memory access. That is a design change, not a patch.
