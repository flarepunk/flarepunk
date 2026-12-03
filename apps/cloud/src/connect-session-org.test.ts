// Dashboard session org (6B.4): sessionOrg fallback, orgs endpoints, status org, and the callers that follow the active org.
import { handleConnect } from "./connect.ts";
import type { Env } from "./env.ts";
import { sessionOrg } from "./mcp/activity-feed.ts";
import { createFakeD1, type SqliteDb } from "./mcp/fake-d1.ts";
import { sealForSession, SEAL_REFRESH_TOKEN } from "./session-crypto.ts";

const NOW = new Date().toISOString();
const cases: [string, () => Promise<void>][] = [];
const test = (name: string, fn: () => Promise<void>) => void cases.push([name, fn]);
function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// acct-a (session "s1", conn-a) owns org-a and is a member of org-b (owned by acct-b).
async function world() {
  const { db, sqlite } = createFakeD1();
  for (const key of ["a", "b"]) {
    sqlite.exec(`INSERT INTO accounts (id, email, created_at) VALUES ('acct-${key}', '${key}@x.com', '${NOW}')`);
    sqlite.exec(`INSERT INTO organizations (id, name, created_at, personal_for_account_id) VALUES ('org-${key}', 'Org ${key}', '${NOW}', 'acct-${key}')`);
    sqlite.exec(`INSERT INTO memberships (org_id, account_id, role, created_at) VALUES ('org-${key}', 'acct-${key}', 'owner', '${NOW}')`);
    sqlite.exec(
      `INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, cf_account_name, refresh_token_enc, scopes, token_client, created_at, updated_at)
       VALUES ('conn-${key}', 'acct-${key}', 'u-${key}', 'cfa-${key}', 'Acct', 'enc', 's', 'mcp', '${NOW}', '${NOW}')`,
    );
    sqlite.exec(
      `INSERT INTO projects (id, org_id, connection_id, name, mode, primary_script, created_by_account_id, created_at, updated_at)
       VALUES ('proj-${key}', 'org-${key}', 'conn-${key}', 'shop-${key}', 'production', 'script-${key}', 'acct-${key}', '${NOW}', '${NOW}')`,
    );
    sqlite
      .prepare(`INSERT INTO activity (id, org_id, seq, project_id, actor_kind, actor_label, event, tool, summary, created_at) VALUES (?, ?, 1, ?, 'agent', 'Claude', 'tool.end', 'projects.create', ?, ?)`)
      .run(`act-${key}`, `org-${key}`, `proj-${key}`, `event in ${key}`, NOW);
  }
  sqlite.exec(`INSERT INTO memberships (org_id, account_id, role, invited_by_account_id, created_at) VALUES ('org-b', 'acct-a', 'member', 'acct-b', '${NOW}')`);
  const id = await sha256Hex("s1");
  sqlite
    .prepare("INSERT INTO connections (id, account_id, refresh_token, script_name, user_email, cf_connection_id, created_at, updated_at) VALUES (?, 'cfa-a', ?, 'w', 'a@x.com', 'conn-a', ?, ?)")
    .run(id, await sealForSession("s1", SEAL_REFRESH_TOKEN, "rt"), NOW, NOW);
  const notified: { orgId: string; seq: number }[] = [];
  const waits: Promise<unknown>[] = [];
  const env = {
    DB: db,
    OAUTH_CLIENT_ID: "dash-id",
    OAUTH_CLIENT_SECRET: "dash-secret",
    PROJECT_LIVE: { idFromName: (name: string) => name, get: (orgId: string) => ({ notify: async (input: { seq: number }) => void notified.push({ orgId, seq: input.seq }) }) },
  } as unknown as Env;
  const call = async (method: "GET" | "POST", path: string, body: Record<string, unknown> = {}) => {
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://dash.cloudflare.com/oauth2/token") return Response.json({ access_token: "acc", refresh_token: "rt" });
      if (init?.method === "PUT" && url.includes("/builds/repos/connections")) return Response.json({ result: {} });
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    try {
      const url = new URL(`https://cloud.example.com/cloud/v1/connect${path}`);
      const ctx = { waitUntil: (promise: Promise<unknown>) => void waits.push(promise) } as unknown as ExecutionContext;
      const response = await handleConnect(new Request(url, { method, headers: { cookie: "fp_connect=s1" } }), url.pathname, env, body, ctx);
      await Promise.all(waits);
      return { status: response.status, json: (await response.json()) as any };
    } finally {
      globalThis.fetch = real;
    }
  };
  const active = (sqlite: SqliteDb) => (sqlite.prepare("SELECT active_org_id FROM connections WHERE id = ?").get(id) as { active_org_id: string | null }).active_org_id;
  return { db, sqlite, env, call, notified, id, active: () => active(sqlite) };
}

test("sessionOrg falls back to the personal org, honours a valid active org, and clears a stale one", async () => {
  const w = await world();
  const session = { id: w.id, cf_connection_id: "conn-a" };
  assertEqual(await sessionOrg(w.db, session), "org-a", "no active org: personal");
  w.sqlite.prepare("UPDATE connections SET active_org_id = 'org-b' WHERE id = ?").run(w.id);
  assertEqual(await sessionOrg(w.db, session), "org-b", "active org with a membership");
  assertEqual(w.active(), "org-b", "valid value kept");
  w.sqlite.exec("DELETE FROM memberships WHERE org_id = 'org-b' AND account_id = 'acct-a'");
  assertEqual(await sessionOrg(w.db, session), "org-a", "membership lost: personal");
  assertEqual(w.active(), null, "stale active_org_id cleared");
  assertEqual(await sessionOrg(w.db, { id: w.id, cf_connection_id: null }), null, "unlinked session has no org");
  w.sqlite.exec("UPDATE cf_connections SET revoked_at = '" + NOW + "' WHERE id = 'conn-a'");
  assertEqual(await sessionOrg(w.db, session), null, "revoked Connection has no org");
});

test("GET orgs lists personal first with role, personal and active flags", async () => {
  const w = await world();
  let res = await w.call("GET", "/orgs");
  assertEqual(res.status, 200, "status");
  assertEqual(res.json, [
    { id: "org-a", name: "Org a", role: "owner", personal: true, active: true },
    { id: "org-b", name: "Org b", role: "member", personal: false, active: false },
  ], "listing");
  await w.call("POST", "/orgs/active", { org_id: "org-b" });
  res = await w.call("GET", "/orgs");
  assertEqual(res.json.map((org: { id: string; active: boolean }) => [org.id, org.active]), [["org-a", false], ["org-b", true]], "active flag follows");
});

test("orgs/active switches for a member and refuses a non-member with 403 not_a_member, writing nothing", async () => {
  const w = await world();
  w.sqlite.exec(`INSERT INTO accounts (id, email, created_at) VALUES ('acct-c', 'c@x.com', '${NOW}')`);
  w.sqlite.exec(`INSERT INTO organizations (id, name, created_at, personal_for_account_id) VALUES ('org-c', 'Org c', '${NOW}', 'acct-c')`);
  w.sqlite.exec(`INSERT INTO memberships (org_id, account_id, role, created_at) VALUES ('org-c', 'acct-c', 'owner', '${NOW}')`);
  const refused = await w.call("POST", "/orgs/active", { org_id: "org-c" });
  assertEqual([refused.status, refused.json], [403, { error: "not_a_member" }], "non-member");
  assertEqual(w.active(), null, "nothing written");
  const unknown = await w.call("POST", "/orgs/active", { org_id: "nope" });
  assertEqual(unknown.status, 403, "unknown org");
  assertEqual((await w.call("POST", "/orgs/active", {})).status, 400, "missing org_id");
  const ok = await w.call("POST", "/orgs/active", { org_id: "org-b" });
  assertEqual([ok.status, w.active()], [200, "org-b"], "member switches");
});

test("status reports the active org with the Account's role", async () => {
  const w = await world();
  assertEqual((await w.call("GET", "/status")).json.org, { id: "org-a", name: "Org a", role: "owner" }, "personal");
  await w.call("POST", "/orgs/active", { org_id: "org-b" });
  assertEqual((await w.call("GET", "/status")).json.org, { id: "org-b", name: "Org b", role: "member" }, "shared");
});

test("activity and projects follow the active org", async () => {
  const w = await world();
  const names = async () => (await w.call("GET", "/projects")).json.projects.map((p: { name: string }) => p.name);
  const summaries = async () => (await w.call("GET", "/activity")).json.events.map((e: { summary: string }) => e.summary);
  assertEqual([await names(), await summaries()], [["shop-a"], ["event in a"]], "personal org");
  await w.call("POST", "/orgs/active", { org_id: "org-b" });
  assertEqual([await names(), await summaries()], [["shop-b"], ["event in b"]], "active org-b");
});

test("the live socket is routed to the active org's Durable Object", async () => {
  const w = await world();
  const forwarded: string[] = [];
  (w.env as unknown as { PROJECT_LIVE: unknown }).PROJECT_LIVE = {
    idFromName: (name: string) => name,
    get: (name: string) => ({ fetch: async (request: Request) => (forwarded.push(`${name}:${request.headers.get("x-fp-live-org")}`), Response.json({})) }),
  };
  await w.call("POST", "/orgs/active", { org_id: "org-b" });
  const url = new URL("https://cloud.example.com/cloud/v1/connect/live");
  await handleConnect(new Request(url, { headers: { cookie: "fp_connect=s1", origin: "http://localhost:5173", upgrade: "websocket" } }), url.pathname, { ...w.env, DASHBOARD_ORIGIN: "http://localhost:5173" } as Env, {});
  assertEqual(forwarded, ["org-b:org-b"], "DO of the active org");
});

test("repo auto-create lands in the active org on the session's own Connection", async () => {
  const w = await world();
  await w.call("POST", "/orgs/active", { org_id: "org-b" });
  const res = await w.call("POST", "/repo/link", { provider: "github", repoFullName: "acme/web", repoName: "web", namespace: "acme" });
  assertEqual(res.status, 200, "link status");
  const created = w.sqlite.prepare("SELECT org_id, connection_id, created_by_account_id, primary_script FROM projects WHERE primary_script = 'w'").all();
  assertEqual(created, [{ org_id: "org-b", connection_id: "conn-a", created_by_account_id: "acct-a", primary_script: "w" }], "Project in org-b on conn-a");
  assertEqual(w.sqlite.prepare("SELECT org_id FROM activity WHERE event = 'ui.project.create'").all(), [{ org_id: "org-b" }], "activity row in org-b");
  assertEqual(w.notified.map((n) => n.orgId), ["org-b"], "org-b DO poked");
});

for (const [name, fn] of cases) {
  await fn();
  console.log(`ok - ${name}`);
}
console.log("connect session org tests passed");
