// Privacy boundary: what a copy of the cloud D1 can and cannot reveal.
// - the dashboard refresh token and the infra map are sealed with the session cookie (D1 holds only sha256(cookie));
// - only the sign-in email is kept (it is the username); a person's name is never read or stored;
// - /cloud/v1/connect/token is gone; retention purges expired grants, sessions, invites and old activity.
import { handleConnect } from "./connect.ts";
import type { Env } from "./env.ts";
import { isCloudRoute } from "./allowlist.ts";
import { loadInfraCache, writeInfraDocument, type InfraDocument } from "./infra-cache.ts";
import { createFakeD1, type SqliteDb } from "./mcp/fake-d1.ts";
import { purgeExpired } from "./retention.ts";
import { sealLegacyProjectData } from "./seal-legacy.ts";
import { F, fieldHash, openField } from "./project-crypto.ts";
import { handleMcp } from "./mcp/mcp.ts";
import { seedAccessToken } from "./mcp/fake-d1.ts";
import { openForSession, sealForSession, sealInfraPurpose, SEAL_REFRESH_TOKEN, sha256Hex } from "./session-crypto.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const cases: [string, () => Promise<void>][] = [];
const test = (name: string, fn: () => Promise<void>) => void cases.push([name, fn]);

/** Every text cell in every table, for "does this secret appear anywhere at rest" checks. */
function dumpAll(sqlite: SqliteDb): string {
  const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
  return tables.map(({ name }) => JSON.stringify(sqlite.prepare(`SELECT * FROM "${name}"`).all())).join("\n");
}

function signInWorld() {
  const { db, sqlite } = createFakeD1();
  const env = { DB: db, OAUTH_CLIENT_ID: "dash-id", OAUTH_CLIENT_SECRET: "dash-secret", DASHBOARD_ORIGIN: "http://localhost:5173" } as Env;
  const cloudflare = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === "https://dash.cloudflare.com/oauth2/token") return Response.json({ access_token: "ACCESS-SECRET", refresh_token: "REFRESH-SECRET", scope: "s" });
    const path = url.replace("https://api.cloudflare.com/client/v4", "");
    if (path === "/user") return Response.json({ result: { id: "cf-user", email: "ada@example.com", first_name: "Ada", last_name: "Lovelace" } });
    if (path === "/accounts") return Response.json({ result: [{ id: "cfa-a", name: "Alpha" }] });
    if (path.startsWith("/accounts/cfa-a/workers/scripts")) return Response.json({ result: [] });
    if (path.startsWith("/zones")) return Response.json({ result: [] });
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  const signIn = async (query: string, cookie?: string) => {
    const headers: Record<string, string> = cookie ? { cookie: `fp_connect=${cookie}` } : {};
    const login = await handleConnect(new Request(`https://cloud.example.com/cloud/v1/connect/login${query}`, { headers }), "/cloud/v1/connect/login", env, {});
    const session = cookie ?? /fp_connect=([^;]+)/.exec(login.headers.get("set-cookie") ?? "")![1]!;
    const state = new URL(login.headers.get("location")!).searchParams.get("state")!;
    const url = `https://cloud.example.com/cloud/v1/connect/callback?${new URLSearchParams({ code: "c", state })}`;
    const done = await handleConnect(new Request(url, { headers: { cookie: `fp_connect=${session}` } }), "/cloud/v1/connect/callback", env, {});
    assertEqual(done.status, 302, "callback redirects");
    return session;
  };
  const status = async (cookie: string) =>
    (await (
      await handleConnect(new Request("https://cloud.example.com/cloud/v1/connect/status", { headers: { cookie: `fp_connect=${cookie}` } }), "/cloud/v1/connect/status", env, {})
    ).json()) as { status: string; email: string | null };
  const profile = () =>
    sqlite.prepare("SELECT user_email AS email, user_first_name AS first, user_last_name AS last FROM connections").get() as {
      email: string | null; first: string | null; last: string | null;
    };
  return { env, sqlite, cloudflare, signIn, status, profile };
}

async function withFetch<T>(fake: typeof fetch, fn: () => Promise<T>): Promise<T> {
  const real = { fetch: globalThis.fetch, error: console.error, info: console.info };
  globalThis.fetch = fake;
  console.error = () => {};
  console.info = () => {};
  try {
    return await fn();
  } finally {
    globalThis.fetch = real.fetch;
    console.error = real.error;
    console.info = real.info;
  }
}

test("the dashboard refresh token is sealed: no plaintext in D1, opens only with the cookie", async () => {
  const w = signInWorld();
  await withFetch(w.cloudflare, async () => {
    const cookie = await w.signIn("");
    assert(!dumpAll(w.sqlite).includes("REFRESH-SECRET"), "refresh token never stored in plaintext");
    assert(!dumpAll(w.sqlite).includes(cookie), "cookie never stored");
    const row = w.sqlite.prepare("SELECT id, refresh_token, refresh_token_hash FROM connections").get() as { id: string; refresh_token: string; refresh_token_hash: string };
    assertEqual(row.id, await sha256Hex(cookie), "row keyed by sha256(cookie)");
    assertEqual(row.refresh_token_hash, await sha256Hex("REFRESH-SECRET"), "hash kept for the MCP revoke guard");
    assertEqual(await openForSession(cookie, SEAL_REFRESH_TOKEN, row.refresh_token), "REFRESH-SECRET", "cookie opens it");
    assertEqual(await openForSession("someone-else", SEAL_REFRESH_TOKEN, row.refresh_token), null, "another cookie cannot");
    assertEqual(await openForSession(row.id, SEAL_REFRESH_TOKEN, row.refresh_token), null, "the D1 row id cannot");
    assertEqual(await openForSession(cookie, sealInfraPurpose("w"), row.refresh_token), null, "purpose is bound");
    assertEqual((await w.status(cookie)).status, "connected", "session still works");
  });
});

test("a plaintext (pre-0024) token is unusable: the session is dropped and asks for reconnect", async () => {
  const w = signInWorld();
  const now = new Date().toISOString();
  w.sqlite.prepare("INSERT INTO connections (id, account_id, refresh_token, script_name, created_at, updated_at) VALUES (?, 'cfa', 'plain', 'w', ?, ?)").run(await sha256Hex("old"), now, now);
  await withFetch(w.cloudflare, async () => {
    const workers = new URL("https://cloud.example.com/cloud/v1/connect/workers");
    const response = await handleConnect(new Request(workers, { headers: { cookie: "fp_connect=old" } }), workers.pathname, w.env, {});
    assertEqual(response.status, 401, "not_connected");
  });
  assertEqual((w.sqlite.prepare("SELECT count(*) AS n FROM connections").get() as { n: number }).n, 0, "row removed");
});

test("email only: the name is never read, stored or returned", async () => {
  const w = signInWorld();
  await withFetch(w.cloudflare, async () => {
    const cookie = await w.signIn("");
    assertEqual(w.profile(), { email: "ada@example.com", first: null, last: null }, "only the email (the username) is kept");
    const shown = (await w.status(cookie)) as Record<string, unknown>;
    assertEqual([shown.email, "firstName" in shown, "lastName" in shown], ["ada@example.com", false, false], "status returns the email and no name");
    const dump = dumpAll(w.sqlite);
    for (const name of ["Ada", "Lovelace"]) assert(!dump.includes(name), `${name} never at rest`);
  });
});

test("the infra map is sealed per session and unreadable without the cookie", async () => {
  const { db, sqlite } = createFakeD1();
  const now = new Date().toISOString();
  const id = await sha256Hex("cookie-a");
  sqlite.prepare("INSERT INTO connections (id, account_id, created_at, updated_at) VALUES (?, 'cfa', ?, ?)").run(id, now, now);
  const document = { graphVersion: 6, partial: false, primary: "w", previewOnly: false, modifiedOn: null, version: null, deployedOn: null,
    urls: [{ label: "prod", href: "https://secret-host.example.com", script: "w", env: "production", enabled: true }],
    routes: [], workers: [], database: null, databases: [] } as unknown as InfraDocument;
  await writeInfraDocument(db, "cookie-a", id, "cfa", "w", document);
  assert(!dumpAll(sqlite).includes("secret-host"), "hostnames not readable at rest");
  assertEqual((await loadInfraCache(db, "cookie-a", id, "w"))?.document_json?.includes("secret-host"), true, "owner reads it");
  assertEqual((await loadInfraCache(db, "cookie-b", id, "w"))?.document_json, null, "a wrong cookie is a cache miss");
  const sealedForOther = await sealForSession("cookie-a", sealInfraPurpose("other"), JSON.stringify(document));
  sqlite.prepare("UPDATE infra_cache SET document_json = ?").run(sealedForOther);
  assertEqual((await loadInfraCache(db, "cookie-a", id, "w"))?.document_json, null, "a map sealed for another script does not open");
});

const PROJECT_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(3)));

/** One org, one MCP connection and a bearer token, so tools run the way an agent calls them. */
async function agentWorld() {
  const { db, sqlite } = createFakeD1();
  const now = new Date().toISOString();
  sqlite.exec(`
    INSERT INTO accounts (id, email, created_at) VALUES ('acct', 'a@x.com', '${now}');
    INSERT INTO organizations (id, name, created_at, personal_for_account_id) VALUES ('org', 'org', '${now}', 'acct');
    INSERT INTO memberships (org_id, account_id, role, created_at) VALUES ('org', 'acct', 'owner', '${now}');
    INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, cf_account_name, refresh_token_enc, scopes, token_client, created_at, updated_at)
      VALUES ('conn', 'acct', 'u', 'cfa', 'Acme Corp', 'enc', 's', 'mcp', '${now}', '${now}');
    INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES ('client-1', 'Agent', '[]', '${now}');
  `);
  seedAccessToken(sqlite, { tokenHash: await sha256Hex("tok"), accountId: "acct", orgId: "org", connectionId: "conn", createdAt: now });
  const env = { DB: db, TOKEN_ENCRYPTION_KEY: PROJECT_KEY } as Env;
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await handleMcp(
      new Request("https://cloud.example.com/mcp", {
        method: "POST",
        headers: { authorization: "Bearer tok", "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }),
      env,
      { waitUntil: () => {} } as unknown as ExecutionContext,
    );
    const body = (await response.json()) as { result?: { content?: { text: string }[]; isError?: boolean } };
    return { text: body.result?.content?.[0]?.text ?? "", isError: body.result?.isError === true };
  };
  return { db, sqlite, env, call };
}

test("project names, Workers and activity summaries are sealed at rest; agents still find projects by name", async () => {
  const w = await agentWorld();
  const created = await w.call("projects.create", { name: "Secret Launch", mode: "production", primary_script: "stealth-worker" });
  assert(!created.isError, created.text);
  const dump = dumpAll(w.sqlite);
  for (const secret of ["Secret Launch", "stealth-worker"]) assert(!dump.includes(secret), `${secret} not readable at rest`);
  const row = w.sqlite.prepare("SELECT name, name_hash, primary_script FROM projects").get() as { name: string; name_hash: string; primary_script: string };
  assertEqual(await openField(PROJECT_KEY, F.projectName, row.name), "Secret Launch", "opens with the Worker key");
  assertEqual(row.name_hash, await fieldHash(PROJECT_KEY, F.projectName, "Secret Launch"), "lookup hash stored");
  const listed = JSON.parse((await w.call("projects.list", {})).text) as { projects: { name: string; primary_script: string; cf_account_name: string }[] };
  assertEqual([listed.projects[0]?.name, listed.projects[0]?.primary_script], ["Secret Launch", "stealth-worker"], "agent reads plaintext");
  const dup = await w.call("projects.create", { name: "Secret Launch", mode: "preview" });
  assert(dup.isError && dup.text.includes("already exists"), "uniqueness still enforced by hash");
  const byName = await w.call("resources.list", { project: "Secret Launch" });
  assert(!byName.isError, `resolve by exact name: ${byName.text}`);
});

test("the legacy seal job converts plaintext rows once and leaves them readable", async () => {
  const w = await agentWorld();
  const now = new Date().toISOString();
  w.sqlite.exec(`
    INSERT INTO projects (id, org_id, connection_id, name, mode, primary_script, created_by_account_id, created_at, updated_at)
      VALUES ('p-old', 'org', 'conn', 'Legacy Shop', 'production', 'legacy-worker', 'acct', '${now}', '${now}');
    INSERT INTO project_resources (id, org_id, project_id, connection_id, kind, cloudflare_id, label, created_at)
      VALUES ('r-old', 'org', 'p-old', 'conn', 'd1', 'db-1', 'customers-db', '${now}');
    INSERT INTO project_previews (id, org_id, project_id, connection_id, worker, name, url, created_at, updated_at)
      VALUES ('pv-old', 'org', 'p-old', 'conn', 'legacy-worker', 'pr-7', 'https://pr-7.legacy.workers.dev', '${now}', '${now}');
    INSERT INTO project_repos (id, org_id, project_id, provider, namespace, repo_name, repo_full_name, production_branch, created_at, updated_at)
      VALUES ('rp-old', 'org', 'p-old', 'github', 'acme', 'shop', 'acme/shop', 'main', '${now}', '${now}');
    INSERT INTO activity (id, org_id, seq, project_id, actor_kind, event, summary, created_at)
      VALUES ('a-old', 'org', 1, 'p-old', 'user', 'ui.x', 'Created project Legacy Shop', '${now}');
  `);
  const listedBefore = JSON.parse((await w.call("projects.list", {})).text) as { projects: { name: string }[] };
  assertEqual(listedBefore.projects[0]?.name, "Legacy Shop", "legacy plaintext readable before the job");
  const report = await sealLegacyProjectData(w.db, PROJECT_KEY);
  assert(report.projects === 1 && report.resources === 1 && report.previews === 1 && report.repos === 1 && report.cf_connections === 1, JSON.stringify(report));
  const dump = dumpAll(w.sqlite);
  for (const secret of ["Legacy Shop", "legacy-worker", "customers-db", "pr-7", "acme/shop", "Acme Corp"]) assert(!dump.includes(secret), `${secret} sealed by the job`);
  const again = await sealLegacyProjectData(w.db, PROJECT_KEY);
  assert(Object.values(again).every((n) => n === 0), `idempotent: ${JSON.stringify(again)}`);
  const resources = JSON.parse((await w.call("resources.list", { project: "Legacy Shop" })).text) as { resources: { label: string }[] };
  assertEqual(resources.resources[0]?.label, "customers-db", "found by name via the new hash, label opens");
});

test("the runtime token endpoint is gone", async () => {
  assertEqual(isCloudRoute("POST", "/cloud/v1/connect/token"), false, "not routed");
});

test("retention purges expired grants, stale sessions, dead invites and old activity", async () => {
  const { db, sqlite } = createFakeD1();
  const now = Date.parse("2026-12-01T00:00:00.000Z");
  const old = "2026-01-01T00:00:00.000Z";
  const fresh = "2026-11-30T23:00:00.000Z";
  const later = "2027-01-01T00:00:00.000Z";
  sqlite.exec(`
    INSERT INTO accounts (id, email, created_at) VALUES ('a', 'a@x.com', '${old}');
    INSERT INTO organizations (id, name, created_at) VALUES ('o', 'o', '${old}');
    INSERT INTO oauth_pending (state_hash, client_id, redirect_uri, code_challenge, cf_code_verifier, expires_at) VALUES ('p-old', 'c', 'r', 'x', 'v', '${old}'), ('p-new', 'c', 'r', 'x', 'v', '${later}');
    INSERT INTO oauth_codes (code_hash, client_id, account_id, org_id, connection_id, redirect_uri, code_challenge, expires_at) VALUES ('c-old', 'c', 'a', 'o', 'k', 'r', 'x', '${old}');
    INSERT INTO connections (id, created_at, updated_at) VALUES ('s-stale', '${old}', '${old}'), ('s-live', '${fresh}', '${fresh}');
    INSERT INTO infra_cache (connection_id, account_id, script_name, document_json) VALUES ('s-stale', 'cfa', 'w', 'x');
    INSERT INTO org_invites (id, org_id, email, role, token_hash, invited_by_account_id, created_at, expires_at) VALUES ('i-old', 'o', 'gone@x.com', 'member', 'h1', 'a', '${old}', '${old}');
    INSERT INTO org_invites (id, org_id, email, role, token_hash, invited_by_account_id, created_at, expires_at, accepted_at, accepted_account_id) VALUES ('i-acc', 'o', 'kept@x.com', 'member', 'h2', 'a', '${old}', '${later}', '${old}', 'a');
    INSERT INTO activity (id, org_id, seq, actor_kind, event, summary, created_at) VALUES ('e1', 'o', 1, 'user', 'ui.x', 's', '${old}'), ('e2', 'o', 2, 'user', 'ui.x', 's', '${old}');
  `);
  await purgeExpired(db, now);
  const ids = (table: string, column: string) => (sqlite.prepare(`SELECT ${column} AS v FROM ${table} ORDER BY 1`).all() as { v: string }[]).map((row) => row.v);
  assertEqual(ids("oauth_pending", "state_hash"), ["p-new"], "expired pending authorize gone");
  assertEqual(ids("oauth_codes", "code_hash"), [], "expired codes gone");
  assertEqual(ids("connections", "id"), ["s-live"], "stale session gone");
  assertEqual(ids("infra_cache", "connection_id"), [], "its cache gone");
  assertEqual(ids("org_invites", "id"), ["i-acc"], "dead invite gone");
  assertEqual(ids("org_invites", "email"), [""], "accepted invite keeps no address");
  assertEqual(ids("activity", "id"), ["e2"], "old activity gone, newest seq kept per org");
});

for (const [name, fn] of cases) {
  try {
    await fn();
  } catch (error) {
    console.error(`FAIL ${name}`);
    throw error;
  }
}
console.log("privacy tests passed");
