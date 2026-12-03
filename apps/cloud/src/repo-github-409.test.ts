// Task 0.2 (6B): a failing GitHub import saves no placeholder: 409 github_repo_unknown, no project_repos row, no Project.
// Real SQL (node:sqlite, every cloud migration); fake Cloudflare.
import { handleConnect } from "./connect.ts";
import type { Env } from "./env.ts";
import { createFakeD1 } from "./mcp/fake-d1.ts";
import { sealForSession, SEAL_REFRESH_TOKEN } from "./session-crypto.ts";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const NOW = "2026-01-01T00:00:00.000Z";
type Cf = (url: string, init?: RequestInit) => Response;

async function importWith(cf: Cf, body: Record<string, unknown>) {
  const { db, sqlite } = createFakeD1();
  const env = { DB: db, OAUTH_CLIENT_ID: "id", OAUTH_CLIENT_SECRET: "secret" } as unknown as Env;
  sqlite.exec(`INSERT INTO accounts (id, email, created_at) VALUES ('acct-a', 'a@x.com', '${NOW}')`);
  sqlite.exec(`INSERT INTO organizations (id, name, created_at, personal_for_account_id) VALUES ('org-a', 'a', '${NOW}', 'acct-a')`);
  sqlite.exec(`INSERT INTO memberships (org_id, account_id, role, created_at) VALUES ('org-a', 'acct-a', 'owner', '${NOW}')`);
  sqlite.exec(`INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, cf_account_name, refresh_token_enc, scopes, token_client, created_at, updated_at)
    VALUES ('conn-a', 'acct-a', 'u', 'cfa', 'Acct', 'enc', 's', 'mcp', '${NOW}', '${NOW}')`);
  sqlite
    .prepare("INSERT INTO connections (id, account_id, refresh_token, script_name, user_email, cf_connection_id, created_at, updated_at) VALUES (?, 'cfa', ?, 'w', 'a@x.com', 'conn-a', ?, ?)")
    .run(await sha256Hex("s1"), await sealForSession("s1", SEAL_REFRESH_TOKEN, "rt"), new Date().toISOString(), new Date().toISOString());
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://dash.cloudflare.com/oauth2/token") return Response.json({ access_token: "acc", refresh_token: "rt" });
    return cf(url, init);
  }) as typeof fetch;
  try {
    const url = new URL("https://cloud.example.com/cloud/v1/connect/repo/import");
    const response = await handleConnect(new Request(url, { method: "POST", headers: { cookie: "fp_connect=s1" } }), url.pathname, env, body, { waitUntil() {} } as unknown as ExecutionContext);
    const n = (table: string) => Number((sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
    return { status: response.status, json: (await response.json()) as any, repos: n("project_repos"), projects: n("projects"), activity: n("activity") };
  } finally {
    globalThis.fetch = real;
  }
}

const cases: [string, () => Promise<void>][] = [];
const test = (name: string, fn: () => Promise<void>) => void cases.push([name, fn]);

test("github import failing upstream: 409 github_repo_unknown with repoFullName, nothing written", async () => {
  const res = await importWith(() => new Response("{}", { status: 404 }), { source: "github", repoFullName: "Acme/Nope" });
  assertEqual([res.status, res.json], [409, { error: "github_repo_unknown", repo: "Acme/Nope" }], "409 body");
  assertEqual([res.repos, res.projects, res.activity], [0, 0, 0], "no link, no Project, no activity");
});

test("github import with only repoName reports the name tried", async () => {
  const res = await importWith(() => new Response("{}", { status: 500 }), { source: "github", repoName: "nope" });
  assertEqual([res.status, res.json], [409, { error: "github_repo_unknown", repo: "nope" }], "409 body");
  assertEqual([res.repos, res.projects], [0, 0], "nothing written");
});

test("github import with an unusable 200 body also saves nothing", async () => {
  const res = await importWith(() => Response.json({ result: {} }), { source: "github", repoFullName: "acme/web" });
  assertEqual([res.status, res.json.error], [409, "github_repo_unknown"], "409");
  assertEqual([res.repos, res.projects], [0, 0], "nothing written");
});

test("github import reconnect (403) is unchanged and writes nothing", async () => {
  const res = await importWith(() => new Response("{}", { status: 403 }), { source: "github", repoFullName: "acme/web" });
  assertEqual([res.status, res.json], [403, { error: "reconnect" }], "reconnect");
  assertEqual([res.repos, res.projects], [0, 0], "nothing written");
});

test("github import success still links and auto-creates the Project", async () => {
  const res = await importWith(() => Response.json({ result: { full_name: "acme/web", provider: "github" } }), { source: "github", repoFullName: "acme/web" });
  assertEqual(res.status, 200, "status");
  assertEqual([res.repos, res.projects], [1, 1], "link and Project");
});

test("empty source: Artifacts unavailable gives 502 unavailable and writes nothing", async () => {
  const res = await importWith(() => new Response("{}", { status: 500 }), { source: "empty", repoName: "fresh", confirm: true });
  assertEqual([res.status, res.json], [502, { error: "unavailable" }], "502 body");
  assertEqual([res.repos, res.projects, res.activity], [0, 0, 0], "no link, no Project, no activity");
});

test("empty source with confirm true writes the repo row and Project", async () => {
  const res = await importWith(() => Response.json({ result: { name: "fresh" } }), { source: "empty", repoName: "fresh", confirm: true });
  assertEqual(res.status, 200, "status");
  assertEqual([res.repos, res.projects], [1, 1], "link and Project");
});

for (const [label, extra] of [["missing", {}], ["string true", { confirm: "true" }], ["false", { confirm: false }], ["1", { confirm: 1 }]] as [string, Record<string, unknown>][]) {
  test(`empty source with confirm ${label}: 400 confirmation_required, no Cloudflare call, nothing written`, async () => {
    let cfCalls = 0;
    const res = await importWith(() => (cfCalls++, Response.json({ result: { name: "fresh" } })), { source: "empty", repoName: "fresh", ...extra });
    assertEqual([res.status, res.json], [400, { error: "confirmation_required" }], "400 body");
    assertEqual(cfCalls, 0, "no Cloudflare call");
    assertEqual([res.repos, res.projects, res.activity], [0, 0, 0], "no link, no Project, no activity");
  });
}

test("github import ignores confirm", async () => {
  const res = await importWith(() => Response.json({ result: { full_name: "acme/web", provider: "github" } }), { source: "github", repoFullName: "acme/web" });
  assertEqual([res.status, res.repos], [200, 1], "unchanged");
});

for (const [name, fn] of cases) {
  await fn();
  console.log(`ok - ${name}`);
}
console.log("repo github 409 tests passed");
