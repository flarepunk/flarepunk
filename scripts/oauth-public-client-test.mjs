#!/usr/bin/env node
// Phase 0 live test for docs/plans/user-owned-data.md.
// Proves a PUBLIC Cloudflare OAuth client (token_endpoint_auth_method: none + PKCE) can refresh without a secret,
// records lifetimes, and checks refresh-token reuse behaviour. Prints no token values, only short sha256 prefixes.
//
// Usage:
//   CF_TEST_CLIENT_ID=<public client id> node scripts/oauth-public-client-test.mjs [--reuse]
// The client must allow redirect http://localhost:8976/callback and grants authorization_code + refresh_token.
// --reuse deliberately replays an old refresh token. It may revoke this test grant; never run it against a real client.
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";

const CLIENT_ID = process.env.CF_TEST_CLIENT_ID;
if (!CLIENT_ID) throw new Error("Set CF_TEST_CLIENT_ID");
const SCOPES = (process.env.CF_TEST_SCOPES ?? "account-settings.read user-details.read workers-scripts.edit d1.write workers-kv-storage.write offline_access").split(" ");
const REDIRECT = "http://localhost:8976/callback";
const TOKEN_URL = "https://dash.cloudflare.com/oauth2/token";
const STATE_FILE = new URL("./.oauth-public-client-test.json", import.meta.url);
const b64 = (b) => b.toString("base64url");
const tag = (s) => (s ? createHash("sha256").update(s).digest("hex").slice(0, 10) : "none");

async function tokenCall(params) {
  const res = await fetch(TOKEN_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: CLIENT_ID, ...params }) });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}
function report(label, { status, data }) {
  console.log(`${label}: HTTP ${status}`, data.error ? `error=${data.error} ${data.error_description ?? ""}` : `access=${tag(data.access_token)} refresh=${tag(data.refresh_token)} expires_in=${data.expires_in} scope="${data.scope}"`);
}

async function login() {
  const verifier = b64(randomBytes(32));
  const challenge = b64(createHash("sha256").update(verifier).digest());
  const state = b64(randomBytes(16));
  const url = new URL("https://dash.cloudflare.com/oauth2/auth");
  url.search = new URLSearchParams({ response_type: "code", client_id: CLIENT_ID, redirect_uri: REDIRECT, scope: SCOPES.join(" "), state, code_challenge: challenge, code_challenge_method: "S256" });
  console.log("Open:\n" + url + "\n");
  const code = await new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const u = new URL(req.url, REDIRECT);
      if (u.pathname !== "/callback") return res.writeHead(404).end();
      res.end("Done. Return to the terminal.");
      server.close();
      if (u.searchParams.get("state") !== state) return reject(new Error("state mismatch"));
      if (u.searchParams.get("error")) return reject(new Error(`${u.searchParams.get("error")}: ${u.searchParams.get("error_description")}`));
      resolve(u.searchParams.get("code"));
    }).listen(8976);
  });
  const r = await tokenCall({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, code_verifier: verifier });
  report("exchange (no secret)", r);
  return r.data;
}

const reuse = process.argv.includes("--reuse");
let saved = null;
try { saved = JSON.parse(readFileSync(STATE_FILE, "utf8")); } catch {}
let current = saved?.refresh_token ? saved : await login();
if (saved) console.log(`Resuming grant saved ${saved.saved_at} (idle ${Math.round((Date.now() - Date.parse(saved.saved_at)) / 3600e3)} h)`);
if (!current.refresh_token) { console.log("No refresh_token returned: check offline_access and the refresh_token grant."); process.exit(1); }

const first = await tokenCall({ grant_type: "refresh_token", refresh_token: current.refresh_token });
report("refresh #1 (no secret)", first);
const second = first.data.refresh_token ? await tokenCall({ grant_type: "refresh_token", refresh_token: first.data.refresh_token }) : null;
if (second) report("refresh #2 (no secret)", second);
console.log("rotates:", Boolean(first.data.refresh_token && first.data.refresh_token !== current.refresh_token));

let latest = second?.data.refresh_token ? second.data : first.data;
if (reuse && first.data.refresh_token) {
  for (const waitS of [0, 30]) {
    if (waitS) await new Promise((r) => setTimeout(r, waitS * 1000));
    report(`reuse refresh #1 token after +${waitS}s`, await tokenCall({ grant_type: "refresh_token", refresh_token: first.data.refresh_token }));
  }
  const chain = await tokenCall({ grant_type: "refresh_token", refresh_token: latest.refresh_token });
  report("newest token after reuse (chain alive?)", chain);
  if (chain.data.refresh_token) latest = chain.data;
}
if (latest.refresh_token) writeFileSync(STATE_FILE, JSON.stringify({ refresh_token: latest.refresh_token, saved_at: new Date().toISOString() }), { mode: 0o600 });
console.log(`Saved newest refresh token to ${STATE_FILE.pathname} (mode 600). Re-run after 24 h / 7 d to test idle lifetime.`);
