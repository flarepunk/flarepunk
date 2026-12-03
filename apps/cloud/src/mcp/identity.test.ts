import { decryptToken, encryptToken, TokenCryptoError } from "./crypto.ts";
import { IdentityError, signInWithCloudflare, type CfFetch, type IdentityEnv } from "./identity.ts";
import { openField } from "../project-crypto.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

async function assertRejects(fn: () => Promise<unknown>, check: (error: unknown) => boolean, message: string): Promise<void> {
  try {
    await fn();
  } catch (error) {
    assert(check(error), `${message}: wrong error ${String(error)}`);
    return;
  }
  throw new Error(`${message}: expected rejection`);
}

// Real SQL engine (node:sqlite, in memory) with the real migrations applied, wrapped in the slice of
// D1Database the sign-in code uses. Loaded dynamically because the Worker tsconfig has no Node types.
const nodeSqlite = "node:sqlite";
const nodeFs = "node:fs";
const nodePath = "node:path";
const { DatabaseSync } = (await import(nodeSqlite)) as { DatabaseSync: new (path: string) => SqliteDb };
const fs = (await import(nodeFs)) as { readdirSync(p: string): string[]; readFileSync(p: string, enc: string): string };
const path = (await import(nodePath)) as { join(...p: string[]): string };

type SqliteDb = {
  exec(sql: string): void;
  prepare(sql: string): { get(...p: unknown[]): unknown; run(...p: unknown[]): unknown; all(...p: unknown[]): unknown[] };
};

const migrationsDir = new URL("../../../../packages/core/migrations/cloud", (import.meta as unknown as { url: string }).url).pathname;

function createDb(): { env: IdentityEnv; sqlite: SqliteDb; batches: number[] } {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of fs.readdirSync(migrationsDir).filter((name) => name.endsWith(".sql")).sort()) {
    sqlite.exec(fs.readFileSync(path.join(migrationsDir, file), "utf8"));
  }
  const batches: number[] = [];
  const prepare = (sql: string) => {
    const make = (params: unknown[]) => ({
      __sql: sql,
      __params: params,
      first: async () => sqlite.prepare(sql).get(...params) ?? null,
    });
    return { ...make([]), bind: (...params: unknown[]) => make(params) };
  };
  const db = {
    prepare,
    batch: async (statements: { __sql: string; __params: unknown[] }[]) => {
      batches.push(statements.length);
      sqlite.exec("BEGIN");
      try {
        for (const statement of statements) sqlite.prepare(statement.__sql).run(...statement.__params);
        sqlite.exec("COMMIT");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
      return [];
    },
  };
  const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
  return { env: { DB: db as unknown as D1Database, TOKEN_ENCRYPTION_KEY: key }, sqlite, batches };
}

function fakeCf(userId: string, email: string, accounts: { id: string; name: string }[]): CfFetch {
  return (async (_token: string, path: string) => {
    if (path === "/user") return { result: { id: userId, email } };
    if (path === "/accounts") return { result: accounts };
    throw new Error(`unexpected path ${path}`);
  }) as CfFetch;
}

const tokens = { accessToken: "access-1", refreshToken: "refresh-secret-1", scopes: "zone.read offline_access" };
const accountsAB = [{ id: "cfa-a", name: "Alpha" }, { id: "cfa-b", name: "Beta" }];

function count(sqlite: SqliteDb, table: string): number {
  return (sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
}

// new user
{
  const { env, sqlite, batches } = createDb();
  const result = await signInWithCloudflare(env, tokens, "cfa-a", fakeCf("u1", "Ada@Example.com", accountsAB));
  assertEqual(batches.length, 1, "new user: one batch");
  const account = sqlite.prepare("SELECT * FROM accounts WHERE id = ?").get(result.accountId) as Record<string, string>;
  assertEqual(account.email, "ada@example.com", "new user: email normalized");
  assertEqual(account.cf_user_id, "u1", "new user: cf_user_id");
  const member = sqlite.prepare("SELECT * FROM memberships WHERE org_id = ? AND account_id = ?").get(result.orgId, result.accountId) as Record<string, string>;
  assertEqual(member.role, "owner", "new user: owner membership");
  const conn = sqlite.prepare("SELECT * FROM cf_connections WHERE id = ?").get(result.connectionId) as Record<string, string | null>;
  assertEqual(conn.cf_account_id, "cfa-a", "new user: connection account");
  assert(conn.cf_account_name !== "Alpha", "new user: account name sealed at rest");
  assertEqual(await openField(env.TOKEN_ENCRYPTION_KEY, "cf_connections.cf_account_name", String(conn.cf_account_name)), "Alpha", "new user: account name");
  assertEqual(conn.owner_account_id, result.accountId, "new user: connection owner");
  assert(!String(conn.refresh_token_enc).includes("refresh-secret-1"), "new user: token not stored in plaintext");
  assertEqual(await decryptToken(env.TOKEN_ENCRYPTION_KEY, String(conn.refresh_token_enc)), "refresh-secret-1", "new user: stored token decrypts");
}

// returning user, email refreshed on a repeat sign-in
{
  const { env, sqlite } = createDb();
  const first = await signInWithCloudflare(env, tokens, "cfa-a", fakeCf("u1", "ada@example.com", accountsAB));
  const second = await signInWithCloudflare(env, { ...tokens, refreshToken: "refresh-2" }, "cfa-a", fakeCf("u1", "ada@example.com", accountsAB));
  assertEqual(second.accountId, first.accountId, "returning: same account");
  assertEqual(second.orgId, first.orgId, "returning: same org");
  assertEqual(second.connectionId, first.connectionId, "returning: same connection");
  assertEqual(count(sqlite, "accounts"), 1, "returning: one account");
  assertEqual(count(sqlite, "organizations"), 1, "returning: one org");
  assertEqual(count(sqlite, "cf_connections"), 1, "returning: one connection");
  const conn = sqlite.prepare("SELECT refresh_token_enc FROM cf_connections").get() as { refresh_token_enc: string };
  assertEqual(await decryptToken(env.TOKEN_ENCRYPTION_KEY, conn.refresh_token_enc), "refresh-2", "returning: refresh token replaced");
}

// replaced token and token_client
{
  const { env, sqlite } = createDb();
  const cf = fakeCf("u1", "ada@example.com", accountsAB);
  const first = await signInWithCloudflare(env, tokens, "cfa-a", cf);
  assertEqual(first.replaced, null, "replaced: none on first sign-in");
  assertEqual((sqlite.prepare("SELECT token_client AS c FROM cf_connections").get() as { c: string }).c, "mcp", "token_client: mcp by default");
  const same = await signInWithCloudflare(env, tokens, "cfa-a", cf);
  assertEqual(same.replaced, null, "replaced: none when the token did not change");
  const changed = await signInWithCloudflare(env, { ...tokens, refreshToken: "refresh-2" }, "cfa-a", cf);
  assertEqual(changed.replaced?.refreshToken, "refresh-secret-1", "replaced: old token returned");
  assertEqual(changed.replaced?.tokenClient, "mcp", "replaced: carries the old token_client");
  sqlite.exec("UPDATE cf_connections SET token_client = NULL");
  const legacy = await signInWithCloudflare(env, tokens, "cfa-a", cf);
  assertEqual(legacy.replaced?.tokenClient, null, "replaced: legacy row reports NULL token_client");
}

// dashboard flow records identity only (Task 0.1)
{
  const { env, sqlite } = createDb();
  const cf = fakeCf("u1", "ada@example.com", accountsAB);
  const row = () => sqlite.prepare("SELECT * FROM cf_connections").get() as Record<string, string | null>;

  const fresh = await signInWithCloudflare(env, { ...tokens, refreshToken: "dash-1", scopes: "dash-scope" }, "cfa-a", cf, "dashboard");
  assertEqual(fresh.replaced, null, "dashboard new row: replaced null");
  const placeholder = row();
  assertEqual(JSON.stringify([placeholder.refresh_token_enc, placeholder.token_client, placeholder.scopes]), JSON.stringify(["", "none", ""]), "dashboard new row: placeholder columns");

  // MCP over 'none': writes the token, sets 'mcp', nothing to revoke
  const mcp = await signInWithCloudflare(env, tokens, "cfa-a", cf);
  assertEqual(mcp.replaced, null, "mcp over none: replaced null");
  assertEqual(row().token_client, "mcp", "mcp over none: token_client mcp");
  assertEqual(await decryptToken(env.TOKEN_ENCRYPTION_KEY, String(row().refresh_token_enc)), "refresh-secret-1", "mcp over none: token written");

  // dashboard over 'mcp': only cf_account_name changes
  sqlite.exec("UPDATE cf_connections SET cf_account_name = 'Old', updated_at = '2020-01-01T00:00:00.000Z', revoked_at = '2021-01-01T00:00:00.000Z'");
  const before = row();
  const over = await signInWithCloudflare(env, { ...tokens, refreshToken: "dash-2", scopes: "other" }, "cfa-a", cf, "dashboard");
  assertEqual(over.replaced, null, "dashboard over mcp: replaced null");
  const after = row();
  assertEqual(await openField(env.TOKEN_ENCRYPTION_KEY, "cf_connections.cf_account_name", String(after.cf_account_name)), "Alpha", "dashboard over mcp: account name updated");
  assertEqual(
    JSON.stringify({ ...after, cf_account_name: null }),
    JSON.stringify({ ...before, cf_account_name: null }),
    "dashboard over mcp: refresh_token_enc, token_client, scopes, revoked_at, updated_at untouched (revoked_at kept)",
  );
  assertEqual(after.revoked_at, "2021-01-01T00:00:00.000Z", "dashboard over revoked row keeps revoked_at");
}

// email change for the same CF user
{
  const { env, sqlite } = createDb();
  const first = await signInWithCloudflare(env, tokens, "cfa-a", fakeCf("u1", "old@example.com", accountsAB));
  const second = await signInWithCloudflare(env, tokens, "cfa-a", fakeCf("u1", "new@example.com", accountsAB));
  assertEqual(second.accountId, first.accountId, "email change: same account");
  const account = sqlite.prepare("SELECT email, updated_at FROM accounts").get() as { email: string; updated_at: string | null };
  assertEqual(account.email, "new@example.com", "email change: email refreshed");
  assert(account.updated_at, "email change: updated_at set");
  assertEqual(count(sqlite, "accounts"), 1, "email change: no duplicate account");
}

// legacy adopt: row with cf_user_id NULL is stamped once, not duplicated
{
  const { env, sqlite } = createDb();
  sqlite.exec("INSERT INTO accounts (id, email, created_at) VALUES ('legacy-1', 'ada@example.com', '2024-01-01T00:00:00Z')");
  const result = await signInWithCloudflare(env, tokens, "cfa-a", fakeCf("u1", "ada@example.com", accountsAB));
  assertEqual(result.accountId, "legacy-1", "legacy: adopted existing id");
  assertEqual(count(sqlite, "accounts"), 1, "legacy: no new account");
  const account = sqlite.prepare("SELECT cf_user_id, created_at FROM accounts").get() as { cf_user_id: string; created_at: string };
  assertEqual(account.cf_user_id, "u1", "legacy: stamped");
  assertEqual(account.created_at, "2024-01-01T00:00:00Z", "legacy: created_at preserved");
  // a different CF user with the same email must not steal the now-stamped row
  await assertRejects(
    () => signInWithCloudflare(env, tokens, "cfa-a", fakeCf("u2", "ada@example.com", accountsAB)),
    (error) => error instanceof IdentityError && error.code === "email_conflict",
    "legacy: second user refused",
  );
}

// email conflict refused, nothing merged or written
{
  const { env, sqlite } = createDb();
  await signInWithCloudflare(env, tokens, "cfa-a", fakeCf("u1", "ada@example.com", accountsAB));
  const before = [count(sqlite, "accounts"), count(sqlite, "organizations"), count(sqlite, "cf_connections")].join(",");
  await assertRejects(
    () => signInWithCloudflare(env, tokens, "cfa-a", fakeCf("u2", "ada@example.com", accountsAB)),
    (error) => error instanceof IdentityError && error.code === "email_conflict",
    "conflict: new user on taken email",
  );
  // existing user changing email onto another user's email
  await signInWithCloudflare(env, tokens, "cfa-a", fakeCf("u3", "bob@example.com", accountsAB));
  await assertRejects(
    () => signInWithCloudflare(env, tokens, "cfa-a", fakeCf("u3", "ada@example.com", accountsAB)),
    (error) => error instanceof IdentityError && error.code === "email_conflict",
    "conflict: email change onto taken email",
  );
  const after = [count(sqlite, "accounts"), count(sqlite, "organizations"), count(sqlite, "cf_connections")].join(",");
  assertEqual(before, "1,1,1", "conflict: baseline counts");
  assertEqual(after, "2,2,2", "conflict: only the legitimate second user was added");
  const bob = sqlite.prepare("SELECT email FROM accounts WHERE cf_user_id = 'u3'").get() as { email: string };
  assertEqual(bob.email, "bob@example.com", "conflict: email unchanged after refusal");
}

// second CF account makes a second connection under the same account and org
{
  const { env, sqlite } = createDb();
  const first = await signInWithCloudflare(env, tokens, "cfa-a", fakeCf("u1", "ada@example.com", accountsAB));
  const second = await signInWithCloudflare(env, tokens, "cfa-b", fakeCf("u1", "ada@example.com", accountsAB));
  assertEqual(second.accountId, first.accountId, "second CF account: same account");
  assertEqual(second.orgId, first.orgId, "second CF account: same org");
  assert(second.connectionId !== first.connectionId, "second CF account: new connection id");
  assertEqual(count(sqlite, "cf_connections"), 2, "second CF account: two connections");
}

// revoke then sign in again clears revoked_at
{
  const { env, sqlite } = createDb();
  const first = await signInWithCloudflare(env, tokens, "cfa-a", fakeCf("u1", "ada@example.com", accountsAB));
  sqlite.exec("UPDATE cf_connections SET revoked_at = '2025-01-01T00:00:00Z'");
  const second = await signInWithCloudflare(env, tokens, "cfa-a", fakeCf("u1", "ada@example.com", accountsAB));
  assertEqual(second.connectionId, first.connectionId, "revoke: connection reused");
  const conn = sqlite.prepare("SELECT revoked_at FROM cf_connections").get() as { revoked_at: string | null };
  assertEqual(conn.revoked_at, null, "revoke: revoked_at cleared");
}

// personal org: schema allows one per account
{
  const { sqlite } = createDb();
  sqlite.exec("INSERT INTO organizations (id, name, created_at, personal_for_account_id) VALUES ('o1', 'a', 't', 'acct-1')");
  let refused = false;
  try {
    sqlite.exec("INSERT INTO organizations (id, name, created_at, personal_for_account_id) VALUES ('o2', 'b', 't', 'acct-1')");
  } catch {
    refused = true;
  }
  assert(refused, "personal org: second personal org for one account refused");
  sqlite.exec("INSERT INTO organizations (id, name, created_at) VALUES ('o3', 'c', 't'), ('o4', 'd', 't')");
  assertEqual(count(sqlite, "organizations"), 3, "personal org: NULL column rows are not constrained");
}

// personal org: lost first-sign-in race is absorbed, one org and one owner membership remain
{
  const { env, sqlite, batches } = createDb();
  const realDb = env.DB as unknown as { prepare: unknown; batch: (s: unknown[]) => Promise<unknown> };
  let raced = false;
  const racing = {
    ...realDb,
    batch: async (statements: unknown[]) => {
      if (!raced) {
        raced = true;
        // the winner commits its account, org and membership after our reads but before our batch
        sqlite.exec("INSERT INTO accounts (id, email, created_at, cf_user_id, updated_at) VALUES ('winner-acct', 'ada@example.com', 't', 'u1', 't')");
        sqlite.exec("INSERT INTO organizations (id, name, created_at, personal_for_account_id) VALUES ('winner-org', 'ada@example.com', 't', 'winner-acct')");
        sqlite.exec("INSERT INTO memberships (org_id, account_id, role, created_at) VALUES ('winner-org', 'winner-acct', 'owner', 't')");
      }
      return realDb.batch(statements);
    },
  };
  const result = await signInWithCloudflare({ ...env, DB: racing as unknown as D1Database }, tokens, "cfa-a", fakeCf("u1", "ada@example.com", accountsAB));
  assert(raced, "race: interleaving happened");
  assertEqual(batches.length, 2, "race: failed batch then retried batch");
  assertEqual(result.accountId, "winner-acct", "race: adopted winner account");
  assertEqual(result.orgId, "winner-org", "race: adopted winner org");
  assertEqual(count(sqlite, "accounts"), 1, "race: one account");
  assertEqual(count(sqlite, "organizations"), 1, "race: one organization");
  assertEqual(count(sqlite, "memberships"), 1, "race: one membership");
  assertEqual((sqlite.prepare("SELECT role FROM memberships").get() as { role: string }).role, "owner", "race: owner role");
  assertEqual(count(sqlite, "cf_connections"), 1, "race: one connection");
}

// personal org: winner already had the account, only the org insert races
{
  const { env, sqlite } = createDb();
  sqlite.exec("INSERT INTO accounts (id, email, created_at, cf_user_id) VALUES ('acct-1', 'ada@example.com', 't', 'u1')");
  const realDb = env.DB as unknown as { prepare: unknown; batch: (s: unknown[]) => Promise<unknown> };
  let raced = false;
  const racing = {
    ...realDb,
    batch: async (statements: unknown[]) => {
      if (!raced) {
        raced = true;
        sqlite.exec("INSERT INTO organizations (id, name, created_at, personal_for_account_id) VALUES ('winner-org', 'x', 't', 'acct-1')");
        sqlite.exec("INSERT INTO memberships (org_id, account_id, role, created_at) VALUES ('winner-org', 'acct-1', 'owner', 't')");
      }
      return realDb.batch(statements);
    },
  };
  const result = await signInWithCloudflare({ ...env, DB: racing as unknown as D1Database }, tokens, "cfa-a", fakeCf("u1", "ada@example.com", accountsAB));
  assert(raced, "org race: interleaving happened");
  assertEqual(result.orgId, "winner-org", "org race: adopted winner org");
  assertEqual(count(sqlite, "organizations"), 1, "org race: one organization");
  assertEqual(count(sqlite, "memberships"), 1, "org race: one membership");
}

// personal org: membership that predates the column is adopted and stamped, not duplicated
{
  const { env, sqlite } = createDb();
  sqlite.exec("INSERT INTO accounts (id, email, created_at, cf_user_id) VALUES ('acct-1', 'ada@example.com', 't', 'u1')");
  sqlite.exec("INSERT INTO organizations (id, name, created_at) VALUES ('old-org', 'ada@example.com', 't')");
  sqlite.exec("INSERT INTO memberships (org_id, account_id, role, created_at) VALUES ('old-org', 'acct-1', 'owner', 't')");
  const result = await signInWithCloudflare(env, tokens, "cfa-a", fakeCf("u1", "ada@example.com", accountsAB));
  assertEqual(result.orgId, "old-org", "adopt: existing org reused");
  assertEqual(count(sqlite, "organizations"), 1, "adopt: no second org");
  const org = sqlite.prepare("SELECT personal_for_account_id AS p FROM organizations").get() as { p: string | null };
  assertEqual(org.p, "acct-1", "adopt: org stamped personal");
  const again = await signInWithCloudflare(env, tokens, "cfa-a", fakeCf("u1", "ada@example.com", accountsAB));
  assertEqual(again.orgId, "old-org", "adopt: stable on next sign-in");
  assertEqual(count(sqlite, "organizations"), 1, "adopt: still one org");
}

// the selected CF account must exist on the user
{
  const { env, sqlite } = createDb();
  await assertRejects(
    () => signInWithCloudflare(env, tokens, "cfa-missing", fakeCf("u1", "ada@example.com", accountsAB)),
    (error) => error instanceof IdentityError && error.code === "account_not_found",
    "selection: unknown account refused",
  );
  assertEqual(count(sqlite, "accounts"), 0, "selection: nothing written");
}

// encryption
{
  const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
  const otherKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
  const stored = await encryptToken(key, "secret-token");
  assert(stored.startsWith("v1."), "crypto: versioned");
  assertEqual(stored.split(".").length, 3, "crypto: version.iv.ciphertext");
  assert(!stored.includes("secret-token"), "crypto: no plaintext");
  assertEqual(await decryptToken(key, stored), "secret-token", "crypto: round trip");
  assert((await encryptToken(key, "secret-token")) !== stored, "crypto: fresh iv per call");
  await assertRejects(() => decryptToken(otherKey, stored), (e) => e instanceof TokenCryptoError, "crypto: wrong key fails");
  await assertRejects(() => decryptToken(key, "v0.aa.bb"), (e) => e instanceof TokenCryptoError, "crypto: unknown version fails");
  await assertRejects(() => encryptToken(undefined, "x"), (e) => e instanceof TokenCryptoError, "crypto: missing key");
  await assertRejects(() => encryptToken(btoa("short"), "x"), (e) => e instanceof TokenCryptoError, "crypto: wrong-length key");
}

console.log("identity tests passed");
