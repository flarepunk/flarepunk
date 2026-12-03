// Org members (6B.2, 6B.5, 6B.6): invites, accept, removal, leave, rename, and the defence-in-depth joins. Real node:sqlite with all migrations.
import { isCloudRoute } from "../allowlist.ts";
import { handleConnect } from "../connect.ts";
import type { Env } from "../env.ts";
import { createFakeD1, seedAccessToken, type SqliteDb } from "./fake-d1.ts";
import { handleMcp } from "./mcp.ts";
import { handleOAuth, type OAuthDeps } from "./oauth.ts";
import { ProjectLiveCore } from "./project-live-core.ts";
import { sealForSession, SEAL_REFRESH_TOKEN } from "../session-crypto.ts";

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

type Who = "o" | "m" | "i";
// o owns org-o (and is session "so"); m is a member of org-o with an MCP token; i is an outsider (invitee) with email i@x.com.
async function world() {
  const { db, sqlite } = createFakeD1();
  for (const key of ["o", "m", "i"]) {
    sqlite.exec(`INSERT INTO accounts (id, email, created_at) VALUES ('acct-${key}', '${key}@x.com', '${NOW}')`);
    sqlite.exec(`INSERT INTO organizations (id, name, created_at, personal_for_account_id) VALUES ('org-${key}', 'Org ${key}', '${NOW}', 'acct-${key}')`);
    sqlite.exec(`INSERT INTO memberships (org_id, account_id, role, created_at) VALUES ('org-${key}', 'acct-${key}', 'owner', '${NOW}')`);
    sqlite.exec(
      `INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, cf_account_name, refresh_token_enc, scopes, token_client, created_at, updated_at)
       VALUES ('conn-${key}', 'acct-${key}', 'u-${key}', 'cfa-${key}', 'Acct', 'enc', 's', 'mcp', '${NOW}', '${NOW}')`,
    );
    sqlite
      .prepare("INSERT INTO connections (id, account_id, refresh_token, script_name, user_email, cf_connection_id, created_at, updated_at) VALUES (?, ?, ?, 'w', ?, ?, ?, ?)")
      .run(await sha256Hex(`s-${key}`), `cfa-${key}`, await sealForSession(`s-${key}`, SEAL_REFRESH_TOKEN, "rt"), `${key}@x.com`, `conn-${key}`, NOW, NOW);
  }
  sqlite.exec(`INSERT INTO memberships (org_id, account_id, role, invited_by_account_id, created_at) VALUES ('org-o', 'acct-m', 'member', 'acct-o', '${NOW}')`);
  sqlite.exec(`UPDATE connections SET active_org_id = 'org-o' WHERE cf_connection_id = 'conn-m'`);
  const notified: { orgId: string; seq: number }[] = [];
  const revalidated: string[] = [];
  const waits: Promise<unknown>[] = [];
  const env = {
    DB: db,
    OAUTH_CLIENT_ID: "dash-id",
    OAUTH_CLIENT_SECRET: "dash-secret",
    DASHBOARD_ORIGIN: "https://dash.example.com",
    PROJECT_LIVE: {
      idFromName: (name: string) => name,
      get: (orgId: string) => ({
        notify: async (input: { seq: number }) => void notified.push({ orgId, seq: input.seq }),
        revalidate: async () => void revalidated.push(orgId),
      }),
    },
  } as unknown as Env;
  const call = async (as: Who | null, method: "GET" | "POST", path: string, body: Record<string, unknown> = {}) => {
    const url = new URL(`https://cloud.example.com/cloud/v1/connect${path}`);
    const headers: Record<string, string> = as ? { cookie: `fp_connect=s-${as}` } : {};
    const ctx = { waitUntil: (promise: Promise<unknown>) => void waits.push(promise) } as unknown as ExecutionContext;
    const response = await handleConnect(new Request(url, { method, headers }), url.pathname, env, body, ctx);
    await Promise.all(waits);
    const text = await response.text();
    return { status: response.status, text, json: JSON.parse(text) as any };
  };
  const invite = async (email: string) => {
    const created = await call("o", "POST", "/org/invites", { email });
    return { ...created, token: created.status === 200 ? new URL(created.json.link).hash.slice("#t=".length) : "" };
  };
  const activity = () => sqlite.prepare("SELECT * FROM activity WHERE org_id = 'org-o' ORDER BY seq").all() as any[];
  const n = (sql: string, ...params: unknown[]) => Number((sqlite.prepare(sql).get(...params) as { n: number }).n);
  const active = (key: Who) => (sqlite.prepare("SELECT active_org_id FROM connections WHERE cf_connection_id = ?").get(`conn-${key}`) as { active_org_id: string | null }).active_org_id;
  return { db, sqlite, env, call, invite, activity, n, active, notified, revalidated };
}
type World = Awaited<ReturnType<typeof world>>;

async function tokens(w: World, key: Who, org: string, name: string): Promise<{ access: string; refresh: string }> {
  const access = `access-${name}`;
  const refresh = `refresh-${name}`;
  seedAccessToken(w.sqlite, { tokenHash: await sha256Hex(access), accountId: `acct-${key}`, orgId: org, connectionId: `conn-${key}`, createdAt: NOW });
  w.sqlite.prepare("UPDATE access_tokens SET family_id = ? WHERE token_hash = ?").run(`fam-${name}`, await sha256Hex(access));
  w.sqlite
    .prepare("INSERT INTO refresh_tokens (token_hash, client_id, account_id, org_id, connection_id, expires_at, rotated_at, family_id) VALUES (?, 'client-1', ?, ?, ?, '2999-01-01T00:00:00.000Z', NULL, ?)")
    .run(await sha256Hex(refresh), `acct-${key}`, org, `conn-${key}`, `fam-${name}`);
  return { access, refresh };
}

async function mcp(w: World, token: string): Promise<number> {
  const response = await handleMcp(
    new Request("https://mcp.example.com/mcp", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) }),
    w.env,
  );
  return response.status;
}

// ---- Invites: create ----

test("create invite: owner only; the member gets 403 not_owner and nothing is written", async () => {
  const w = await world();
  const refused = await w.call("m", "POST", "/org/invites", { email: "new@x.com" });
  assertEqual([refused.status, refused.json.error], [403, "not_owner"], "member refused");
  assertEqual(w.n("SELECT COUNT(*) AS n FROM org_invites"), 0, "no invite row");
  assertEqual((await w.call(null, "POST", "/org/invites", { email: "new@x.com" })).status, 401, "no session");
});

test("create invite: normalises the email, returns the link once, stores only the hash, writes a masked activity row", async () => {
  const w = await world();
  const created = await w.invite("  New.Person@Example.COM ");
  assertEqual(created.status, 200, "created");
  assertEqual(created.json.email, "new.person@example.com", "normalised email");
  const link = String(created.json.link);
  assertEqual(link.startsWith("https://dash.example.com/invite#t="), true, "link shape");
  assertEqual(/^[A-Za-z0-9_-]{43}$/.test(created.token), true, "32 bytes base64url");
  const row = w.sqlite.prepare("SELECT * FROM org_invites").get() as any;
  assertEqual([row.email, row.role, row.org_id, row.invited_by_account_id], ["new.person@example.com", "member", "org-o", "acct-o"], "row");
  assertEqual(row.token_hash, await sha256Hex(created.token), "hash stored");
  assertEqual(Math.abs(Date.parse(row.expires_at) - Date.now() - 7 * 86400_000) < 5000, true, "7 days");
  const dump = JSON.stringify(w.sqlite.prepare("SELECT * FROM org_invites").all()) + JSON.stringify(w.activity());
  assertEqual(dump.includes(created.token), false, "token not stored anywhere");
  const list = await w.call("o", "GET", "/org/members");
  assertEqual(JSON.stringify(list.json).includes(created.token), false, "token not in the listing");
  assertEqual(list.json.invites.length, 1, "owner sees the pending invite");
  const feed = w.activity();
  assertEqual(feed.length, 1, "one activity row");
  assertEqual(
    [feed[0].event, feed[0].summary, feed[0].actor_kind, feed[0].actor_account_id, feed[0].actor_label, feed[0].project_id, feed[0].payload, feed[0].seq],
    ["ui.member.invite", "Invited n***@example.com", "user", "acct-o", "Dashboard", null, '{"changes":[]}', 1],
    "activity row",
  );
  assertEqual(w.notified.map((item) => item.seq), [1], "payload-free poke");
});

test("create invite: invalid email, own email, existing member, duplicate pending", async () => {
  const w = await world();
  for (const email of ["", "nope", "a@b", "a b@x.com", 5 as unknown as string]) {
    assertEqual((await w.call("o", "POST", "/org/invites", { email })).json.error, "invalid_email", `invalid ${email}`);
  }
  assertEqual((await w.call("o", "POST", "/org/invites", { email: "O@X.com" })).json.error, "own_email", "own email, any case");
  assertEqual((await w.call("o", "POST", "/org/invites", { email: "m@x.com" })).json.error, "already_member", "existing member");
  assertEqual((await w.invite("dup@x.com")).status, 200, "first");
  const again = await w.call("o", "POST", "/org/invites", { email: "DUP@x.com" });
  assertEqual([again.status, again.json.error], [409, "invite_pending"], "duplicate");
  assertEqual(w.n("SELECT COUNT(*) AS n FROM org_invites"), 1, "no extra rows");
});

test("create invite: an expired, revoked or accepted invite does not block a new one", async () => {
  const w = await world();
  const first = await w.invite("again@x.com");
  w.sqlite.exec("UPDATE org_invites SET expires_at = '2000-01-01T00:00:00.000Z'");
  assertEqual((await w.invite("again@x.com")).status, 200, "after expiry");
  w.sqlite.exec(`UPDATE org_invites SET revoked_at = '${NOW}'`);
  assertEqual((await w.invite("again@x.com")).status, 200, "after revoke");
  assertEqual(first.status, 200, "first");
});

test("create invite: 20 pending invites cap (expired ones do not count) and 50 members cap", async () => {
  const w = await world();
  for (let index = 0; index < 20; index++) assertEqual((await w.invite(`p${index}@x.com`)).status, 200, `invite ${index}`);
  const capped = await w.call("o", "POST", "/org/invites", { email: "p20@x.com" });
  assertEqual([capped.status, capped.json.error], [409, "invite_cap"], "21st refused");
  w.sqlite.exec("UPDATE org_invites SET expires_at = '2000-01-01T00:00:00.000Z' WHERE email = 'p0@x.com'");
  assertEqual((await w.invite("p20@x.com")).status, 200, "expired invite frees a slot");

  const v = await world();
  for (let index = 0; index < 48; index++) {
    v.sqlite.exec(`INSERT INTO accounts (id, email, created_at) VALUES ('x${index}', 'x${index}@x.com', '${NOW}')`);
    v.sqlite.exec(`INSERT INTO memberships (org_id, account_id, role, created_at) VALUES ('org-o', 'x${index}', 'member', '${NOW}')`);
  }
  assertEqual(v.n("SELECT COUNT(*) AS n FROM memberships WHERE org_id = 'org-o'"), 50, "50 members");
  const full = await v.call("o", "POST", "/org/invites", { email: "late@x.com" });
  assertEqual([full.status, full.json.error], [409, "member_cap"], "member cap");
});

test("revoke invite: owner only, marks revoked_at, then 404; unknown id 404; peek and accept refuse it", async () => {
  const w = await world();
  const created = await w.invite("r@x.com");
  const refused = await w.call("m", "POST", "/org/invites/revoke", { id: created.json.id });
  assertEqual([refused.status, refused.json.error], [403, "not_owner"], "member refused");
  assertEqual((await w.call("o", "POST", "/org/invites/revoke", { id: created.json.id })).json, { ok: true }, "revoked");
  assertEqual((await w.call("o", "POST", "/org/invites/revoke", { id: created.json.id })).status, 404, "second revoke");
  assertEqual((await w.call("o", "POST", "/org/invites/revoke", { id: "nope" })).json.error, "invite_not_found", "unknown");
  assertEqual((await w.call(null, "GET", `/invites/peek?t=${created.token}`)).status, 404, "peek after revoke");
  assertEqual((await w.call("o", "GET", "/org/members")).json.invites, [], "no longer pending");
});

test("members listing: owner sees invites, a member does not", async () => {
  const w = await world();
  await w.invite("p@x.com");
  const owner = await w.call("o", "GET", "/org/members");
  assertEqual(owner.json.members.map((item: any) => [item.email, item.role]), [["o@x.com", "owner"], ["m@x.com", "member"]], "owner first");
  assertEqual(Object.keys(owner.json.members[0]).sort(), ["account_id", "email", "joined_at", "role"], "member fields");
  assertEqual(Object.keys(owner.json.invites[0]).sort(), ["created_at", "email", "expires_at", "id"], "invite fields");
  const member = await w.call("m", "GET", "/org/members");
  assertEqual("invites" in member.json, false, "member sees no invites");
  assertEqual(member.json.members.length, 2, "member sees members");
});

// ---- Peek ----

test("peek: only the org name and the masked email; no session needed; unknown and expired give the same 404", async () => {
  const w = await world();
  const created = await w.invite("alice@example.com");
  const peek = await w.call(null, "GET", `/invites/peek?t=${created.token}`);
  assertEqual(peek.json, { org_name: "Org o", email_masked: "a***@example.com" }, "peek body");
  const unknown = await w.call(null, "GET", "/invites/peek?t=unknown");
  const none = await w.call(null, "GET", "/invites/peek");
  w.sqlite.exec("UPDATE org_invites SET expires_at = '2000-01-01T00:00:00.000Z'");
  const expired = await w.call(null, "GET", `/invites/peek?t=${created.token}`);
  assertEqual([unknown.status, none.status, expired.status], [404, 404, 404], "404s");
  assertEqual([unknown.text, none.text, expired.text], [expired.text, expired.text, expired.text], "one text");
  assertEqual(unknown.json, { error: "invite_invalid" }, "text");
});

// ---- Accept ----

test("accept: happy path joins in one batch, sets active_org_id, writes the join activity row", async () => {
  const w = await world();
  const created = await w.invite("i@x.com");
  const batches: number[] = [];
  const realBatch = w.db.batch.bind(w.db);
  (w.db as any).batch = async (statements: unknown[]) => (batches.push(statements.length), realBatch(statements as any));
  const joined = await w.call("i", "POST", "/invites/accept", { token: created.token });
  assertEqual(joined.json, { ok: true, org_id: "org-o", org_name: "Org o" }, "response");
  assertEqual(batches, [4], "membership, invite, session, activity in one batch");
  const membership = w.sqlite.prepare("SELECT role, invited_by_account_id FROM memberships WHERE org_id = 'org-o' AND account_id = 'acct-i'").get() as any;
  assertEqual([membership.role, membership.invited_by_account_id], ["member", "acct-o"], "membership");
  const invite = w.sqlite.prepare("SELECT accepted_at, accepted_account_id FROM org_invites").get() as any;
  assertEqual([Boolean(invite.accepted_at), invite.accepted_account_id], [true, "acct-i"], "invite accepted");
  assertEqual(w.active("i"), "org-o", "active org set");
  const row = w.activity().find((item) => item.event === "ui.member.join");
  assertEqual([row.summary, row.actor_account_id, row.actor_label, row.actor_kind, row.payload], ["i@x.com joined", "acct-i", "Dashboard", "user", '{"changes":[]}'], "join row");
  assertEqual(w.notified.length, 2, "invite and join poked");
  const status = await w.call("i", "GET", "/org/members");
  assertEqual(status.json.members.length, 3, "the new member sees the org");
});

test("accept: expired, revoked and reused tokens, and a junk token, all give one 404 text", async () => {
  const w = await world();
  const expired = await w.invite("i@x.com");
  w.sqlite.exec("UPDATE org_invites SET expires_at = '2000-01-01T00:00:00.000Z'");
  const revoked = await w.invite("i@x.com");
  await w.call("o", "POST", "/org/invites/revoke", { id: revoked.json.id });
  const reused = await w.invite("i@x.com");
  assertEqual((await w.call("i", "POST", "/invites/accept", { token: reused.token })).status, 200, "first use");
  w.sqlite.exec("DELETE FROM memberships WHERE account_id = 'acct-i' AND org_id = 'org-o'");
  const results = [];
  for (const token of [expired.token, revoked.token, reused.token, "junk", ""]) results.push(await w.call("i", "POST", "/invites/accept", { token }));
  assertEqual(results.map((item) => item.status), [404, 404, 404, 404, 404], "statuses");
  assertEqual(new Set(results.map((item) => item.text)).size, 1, "one text");
  assertEqual(results[0]!.json, { error: "invite_invalid" }, "text");
  assertEqual(w.n("SELECT COUNT(*) AS n FROM memberships WHERE account_id = 'acct-i' AND org_id = 'org-o'"), 0, "nothing joined");
});

test("accept: the session owner's email must match (case-insensitive); mismatch gives 403 with the masked email and writes nothing", async () => {
  const w = await world();
  const created = await w.invite("alice@example.com");
  const wrong = await w.call("i", "POST", "/invites/accept", { token: created.token });
  assertEqual([wrong.status, wrong.json], [403, { error: "invite_email_mismatch", email_masked: "a***@example.com" }], "mismatch");
  assertEqual(w.n("SELECT COUNT(*) AS n FROM memberships WHERE org_id = 'org-o'"), 2, "no membership");
  assertEqual(w.n("SELECT COUNT(*) AS n FROM org_invites WHERE accepted_at IS NOT NULL"), 0, "still pending");
  assertEqual(w.active("i"), null, "active org untouched");
  w.sqlite.exec("UPDATE accounts SET email = 'Alice@Example.com' WHERE id = 'acct-i'");
  assertEqual((await w.call("i", "POST", "/invites/accept", { token: created.token })).status, 200, "case-insensitive match");
});

test("accept: needs a linked session; an existing member gets 409 and the invite is marked accepted", async () => {
  const w = await world();
  const created = await w.invite("i@x.com");
  assertEqual((await w.call(null, "POST", "/invites/accept", { token: created.token })).json.error, "not_connected", "no session");
  w.sqlite.exec("UPDATE connections SET cf_connection_id = NULL WHERE cf_connection_id = 'conn-i'");
  assertEqual((await w.call("i", "POST", "/invites/accept", { token: created.token })).json.error, "reconnect_required", "unlinked session");
  w.sqlite.exec(`INSERT INTO memberships (org_id, account_id, role, created_at) VALUES ('org-o', 'acct-i', 'member', '${NOW}')`);
  w.sqlite.exec("UPDATE connections SET cf_connection_id = 'conn-i' WHERE id = '" + (await sha256Hex("s-i")) + "'");
  const dup = await w.call("i", "POST", "/invites/accept", { token: created.token });
  assertEqual([dup.status, dup.json.error], [409, "already_member"], "existing member");
  assertEqual(w.n("SELECT COUNT(*) AS n FROM org_invites WHERE accepted_at IS NOT NULL"), 1, "invite marked accepted");
  assertEqual((await w.call("i", "POST", "/invites/accept", { token: created.token })).status, 404, "now spent");
});

// ---- Removal and leave ----

async function removalWorld() {
  const w = await world();
  const member = await tokens(w, "m", "org-o", "m-org-o");
  const personal = await tokens(w, "m", "org-m", "m-org-m");
  const owner = await tokens(w, "o", "org-o", "o-org-o");
  w.sqlite.exec(`INSERT INTO oauth_codes (code_hash, client_id, account_id, org_id, connection_id, redirect_uri, code_challenge, expires_at) VALUES ('c1', 'client-1', 'acct-m', 'org-o', 'conn-m', 'r', 'ch', '2999-01-01')`);
  return { w, member, personal, owner };
}

test("remove: membership, that org's tokens and codes go; other orgs' tokens, the owner's and the session pointer behave; DO revalidated", async () => {
  const { w, member, personal, owner } = await removalWorld();
  assertEqual(await mcp(w, member.access), 200, "member token works before");
  const removed = await w.call("o", "POST", "/org/members/remove", { account_id: "acct-m" });
  assertEqual(removed.json, { ok: true }, "removed");
  assertEqual(w.n("SELECT COUNT(*) AS n FROM memberships WHERE org_id = 'org-o' AND account_id = 'acct-m'"), 0, "membership gone");
  assertEqual(w.n("SELECT COUNT(*) AS n FROM access_tokens WHERE org_id = 'org-o' AND account_id = 'acct-m'"), 0, "access tokens gone");
  assertEqual(w.n("SELECT COUNT(*) AS n FROM refresh_tokens WHERE org_id = 'org-o' AND account_id = 'acct-m'"), 0, "refresh tokens gone");
  assertEqual(w.n("SELECT COUNT(*) AS n FROM oauth_codes WHERE org_id = 'org-o'"), 0, "codes gone");
  assertEqual(w.active("m"), null, "active_org_id cleared");
  assertEqual(w.n("SELECT COUNT(*) AS n FROM memberships WHERE account_id = 'acct-m' AND org_id = 'org-m'"), 1, "personal membership kept");
  assertEqual([await mcp(w, member.access), await mcp(w, personal.access), await mcp(w, owner.access)], [401, 200, 200], "removed 401; personal org and owner tokens still work");
  assertEqual(w.revalidated, ["org-o"], "DO revalidate called once");
  const row = w.activity().find((item) => item.event === "ui.member.remove");
  assertEqual([row.summary, row.actor_account_id, row.actor_label, row.payload], ["Removed m@x.com", "acct-o", "Dashboard", '{"changes":[]}'], "remove row");
  const after = await w.call("m", "GET", "/org/members");
  assertEqual(after.json.members.map((item: any) => item.email), ["m@x.com"], "removed member falls back to their personal org");
});

test("defence in depth: authenticate and refreshGrant refuse a removed member even when token rows are put back by hand", async () => {
  const { w, member } = await removalWorld();
  await w.call("o", "POST", "/org/members/remove", { account_id: "acct-m" });
  const again = await tokens(w, "m", "org-o", "back");
  assertEqual(await mcp(w, again.access), 401, "authenticate refuses (membership join)");

  w.sqlite.exec(`INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES ('client-1', 'C', '["http://localhost:9999/cb"]', '${NOW}')`);
  const deps = { fetch: async () => new Response("{}"), cfFetch: (async () => ({})) as any } as OAuthDeps;
  const envOauth = { ...w.env, TOKEN_ENCRYPTION_KEY: btoa(String.fromCharCode(...new Uint8Array(32))), MCP_OAUTH_CLIENT_ID: "x", MCP_OAUTH_CLIENT_SECRET: "y", MCP_OAUTH_REDIRECT_URI: "https://mcp.example.com/oauth/callback" } as Env;
  const refresh = await handleOAuth(
    new Request("https://mcp.example.com/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", client_id: "client-1", refresh_token: again.refresh }).toString(),
    }),
    envOauth,
    deps,
  );
  assertEqual([refresh!.status, ((await refresh!.json()) as any).error], [400, "invalid_grant"], "refreshGrant refuses");
  assertEqual(w.n("SELECT COUNT(*) AS n FROM refresh_tokens WHERE family_id = 'fam-back'"), 0, "family revoked");
  assertEqual(w.n("SELECT COUNT(*) AS n FROM access_tokens WHERE org_id = 'org-o' AND account_id = 'acct-m'"), 0, "family access tokens revoked");
  assertEqual(w.n("SELECT COUNT(*) AS n FROM access_tokens WHERE family_id = 'fam-back'"), 0, "family access token by family");
  assertEqual(member.access.length > 0, true, "setup");
});

test("remove: owner only; owner cannot be removed; unknown account 404; token deletes stay inside the org", async () => {
  const { w } = await removalWorld();
  const refused = await w.call("m", "POST", "/org/members/remove", { account_id: "acct-o" });
  assertEqual([refused.status, refused.json.error], [403, "not_owner"], "member refused");
  const owner = await w.call("o", "POST", "/org/members/remove", { account_id: "acct-o" });
  assertEqual([owner.status, owner.json.error], [409, "cannot_remove_owner"], "owner refused");
  assertEqual((await w.call("o", "POST", "/org/members/remove", { account_id: "acct-i" })).json.error, "not_a_member", "outsider");
  assertEqual((await w.call("o", "POST", "/org/members/remove", {})).json.error, "not_a_member", "no id");
  assertEqual(w.n("SELECT COUNT(*) AS n FROM memberships WHERE org_id = 'org-o'"), 2, "nothing removed");
  assertEqual(w.revalidated, [], "no revalidate on refusal");
});

test("leave: a member leaves (tokens, session pointer, activity row, revalidate); the owner cannot leave", async () => {
  const { w, member, owner } = await removalWorld();
  const refusedOwner = await w.call("o", "POST", "/org/leave");
  assertEqual([refusedOwner.status, refusedOwner.json.error], [409, "owner_cannot_leave"], "owner refused");
  const left = await w.call("m", "POST", "/org/leave");
  assertEqual(left.json, { ok: true }, "left");
  assertEqual(w.n("SELECT COUNT(*) AS n FROM memberships WHERE org_id = 'org-o' AND account_id = 'acct-m'"), 0, "membership gone");
  assertEqual(w.n("SELECT COUNT(*) AS n FROM access_tokens WHERE org_id = 'org-o' AND account_id = 'acct-m'"), 0, "tokens gone");
  assertEqual(w.active("m"), null, "active cleared");
  assertEqual([await mcp(w, member.access), await mcp(w, owner.access)], [401, 200], "member out, owner in");
  assertEqual(w.revalidated, ["org-o"], "revalidated");
  const row = w.activity().find((item) => item.event === "ui.member.leave");
  assertEqual([row.summary, row.actor_account_id], ["m@x.com left", "acct-m"], "leave row");
  assertEqual(w.n("SELECT COUNT(*) AS n FROM memberships WHERE org_id = 'org-o'"), 1, "owner remains");
});

test("removal: a failing DO revalidate does not fail the request", async () => {
  const { w } = await removalWorld();
  (w.env as any).PROJECT_LIVE = { idFromName: (n: string) => n, get: () => ({ notify: async () => undefined, revalidate: async () => Promise.reject(new Error("down")) }) };
  const real = console.error;
  console.error = () => undefined;
  try {
    assertEqual((await w.call("o", "POST", "/org/members/remove", { account_id: "acct-m" })).json, { ok: true }, "still ok");
  } finally {
    console.error = real;
  }
});

test("DO revalidate closes the removed member's socket with 4401 at once (real ProjectLiveCore on the same database)", async () => {
  const { w } = await removalWorld();
  const sockets: { closed: { code: number } | null; attachment: unknown; send(): void; close(code: number): void; serializeAttachment(v: unknown): void; deserializeAttachment(): unknown }[] = [];
  const makeSocket = () => {
    const socket = {
      closed: null as { code: number } | null,
      attachment: null as unknown,
      send() {},
      close(code: number) {
        socket.closed = { code };
      },
      serializeAttachment(value: unknown) {
        socket.attachment = value;
      },
      deserializeAttachment: () => socket.attachment,
    };
    sockets.push(socket);
    return socket;
  };
  const state = {
    getWebSockets: () => sockets.filter((socket) => socket.closed === null),
    acceptWebSocket: () => undefined,
    storage: { get: async () => undefined, put: async () => undefined, delete: async () => true, list: async () => new Map(), getAlarm: async () => null, setAlarm: async () => undefined },
  };
  const core = new ProjectLiveCore(state as any, { DB: w.db }, { now: () => Date.now(), createPair: () => ({ client: makeSocket() as any, server: makeSocket() as any }) });
  const memberSession = await sha256Hex("s-m");
  const ownerSession = await sha256Hex("s-o");
  makeSocket().serializeAttachment({ sessionId: memberSession, cfConnectionId: "conn-m", orgId: "org-o", sentSeq: 0 });
  w.sqlite.exec(`UPDATE connections SET active_org_id = 'org-o'`);
  makeSocket().serializeAttachment({ sessionId: ownerSession, cfConnectionId: "conn-o", orgId: "org-o", sentSeq: 0 });
  await core.revalidate();
  assertEqual(sockets.map((socket) => socket.closed), [null, null], "valid before");
  (w.env as any).PROJECT_LIVE.get = () => ({ notify: async () => undefined, revalidate: () => core.revalidate() });
  await w.call("o", "POST", "/org/members/remove", { account_id: "acct-m" });
  assertEqual(sockets.map((socket) => socket.closed?.code ?? null), [4401, null], "removed member closed 4401, owner kept");
});

// ---- Rename ----

test("rename: owner only, trimmed 1-60 characters, activity row", async () => {
  const w = await world();
  const refused = await w.call("m", "POST", "/org/rename", { name: "Hacked" });
  assertEqual([refused.status, refused.json.error], [403, "not_owner"], "member refused");
  for (const name of ["", "   ", "x".repeat(61), "bad\nname", 7 as unknown as string]) {
    assertEqual((await w.call("o", "POST", "/org/rename", { name })).json.error, "invalid_name", `invalid ${JSON.stringify(name)}`);
  }
  const org = () => (w.sqlite.prepare("SELECT name FROM organizations WHERE id = 'org-o'").get() as { name: string }).name;
  assertEqual(org(), "Org o", "unchanged so far");
  const renamed = await w.call("o", "POST", "/org/rename", { name: `  ${"x".repeat(60)}  ` });
  assertEqual(renamed.json, { ok: true, name: "x".repeat(60) }, "60 chars accepted, trimmed");
  assertEqual((await w.call("o", "POST", "/org/rename", { name: "Acme <b>&" })).json.name, "Acme <b>&", "stored as text");
  assertEqual(org(), "Acme <b>&", "stored");
  const rows = w.activity().filter((item) => item.event === "ui.org.rename");
  assertEqual(rows.length, 2, "two rows");
  assertEqual([rows[1].actor_kind, rows[1].actor_account_id, rows[1].actor_label, rows[1].payload, rows[1].seq], ["user", "acct-o", "Dashboard", '{"changes":[]}', 2], "row");
});

test("every member route derives the org from the session: no org id is read from the request", async () => {
  const w = await world();
  // A body or query naming another org changes nothing: m's session is on org-o, i's personal org is org-i.
  const listed = await w.call("o", "GET", "/org/members?org_id=org-i", { org_id: "org-i" });
  assertEqual(listed.json.members.map((item: any) => item.email), ["o@x.com", "m@x.com"], "org-o members");
  const refused = await w.call("m", "POST", "/org/rename", { name: "x", org_id: "org-o" });
  assertEqual(refused.json.error, "not_owner", "role comes from the server");
});

test("every new route is on the cloud allowlist with its method", async () => {
  for (const [method, path] of [["GET", "/org/members"], ["POST", "/org/invites"], ["POST", "/org/invites/revoke"], ["GET", "/invites/peek"], ["POST", "/invites/accept"], ["POST", "/org/members/remove"], ["POST", "/org/leave"], ["POST", "/org/rename"]] as const) {
    assertEqual(isCloudRoute(method, `/cloud/v1/connect${path}`), true, `${method} ${path}`);
  }
  assertEqual(isCloudRoute("GET", "/cloud/v1/connect/org/rename"), false, "wrong method");
});

for (const [name, fn] of cases) {
  await fn();
  console.log(`ok - ${name}`);
}
console.log("members tests passed");
