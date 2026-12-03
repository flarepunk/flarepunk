// Migration 0021 (members): real SQL. Schema through 0020 with an owner membership and an MCP token seeded, then 0021 applied.
import type { Env } from "./env.ts";
import { applyMigration, createFakeD1, seedAccessToken } from "./mcp/fake-d1.ts";
import { handleMcp } from "./mcp/mcp.ts";

const NOW = "2026-01-01T00:00:00.000Z";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function before0021() {
  const { db, sqlite } = createFakeD1("0021");
  sqlite.exec(`INSERT INTO accounts (id, email, created_at) VALUES ('own', 'o@x.com', '${NOW}'), ('mem', 'm@x.com', '${NOW}')`);
  sqlite.exec(`INSERT INTO organizations (id, name, created_at, personal_for_account_id) VALUES ('org', 'org', '${NOW}', 'own')`);
  sqlite.exec(`INSERT INTO memberships (org_id, account_id, role, created_at) VALUES ('org', 'own', 'owner', '${NOW}')`);
  sqlite.exec(`INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, refresh_token_enc, scopes, created_at, updated_at) VALUES ('conn', 'own', 'u', 'cfa', 'e', 's', '${NOW}', '${NOW}')`);
  seedAccessToken(sqlite, { tokenHash: await sha256Hex("tok"), accountId: "own", orgId: "org", connectionId: "conn", createdAt: NOW });
  return { db, sqlite };
}

const cases: [string, () => Promise<void>][] = [
  [
    "roles are kept and created_at survives the rebuild",
    async () => {
      const { sqlite } = await before0021();
      applyMigration(sqlite, "0021");
      assertEqual(sqlite.prepare("SELECT org_id, account_id, role, created_at, invited_by_account_id FROM memberships").all(), [{ org_id: "org", account_id: "own", role: "owner", created_at: NOW, invited_by_account_id: null }], "owner row");
      assertEqual((sqlite.prepare("SELECT count(*) AS n FROM pragma_index_list('memberships') WHERE name = 'memberships_account'").get() as { n: number }).n, 1, "account index");
    },
  ],
  [
    "'member' is accepted and any other role is refused",
    async () => {
      const { sqlite } = await before0021();
      applyMigration(sqlite, "0021");
      sqlite.exec(`INSERT INTO memberships (org_id, account_id, role, invited_by_account_id, created_at) VALUES ('org', 'mem', 'member', 'own', '${NOW}')`);
      for (const role of ["admin", "viewer", "Owner", ""]) {
        let refused = false;
        try {
          sqlite.exec(`DELETE FROM memberships WHERE account_id = 'mem'; INSERT INTO memberships (org_id, account_id, role, created_at) VALUES ('org', 'mem', '${role}', '${NOW}')`);
        } catch {
          refused = true;
        }
        assertEqual(refused, true, `role '${role}' refused`);
      }
    },
  ],
  [
    "the new tables and columns exist",
    async () => {
      const { sqlite } = await before0021();
      applyMigration(sqlite, "0021");
      const names = (table: string) => (sqlite.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as { name: string }[]).map((row) => row.name);
      assertEqual(names("org_invites"), ["id", "org_id", "email", "role", "token_hash", "invited_by_account_id", "created_at", "expires_at", "accepted_at", "accepted_account_id", "revoked_at"], "org_invites");
      assertEqual(names("connections").includes("active_org_id"), true, "connections.active_org_id");
      assertEqual(["signed_account_id", "signed_connection_id"].every((name) => names("oauth_pending").includes(name)), true, "oauth_pending columns");
    },
  ],
  [
    "an existing MCP access token still authenticates after the rebuild",
    async () => {
      const { db, sqlite } = await before0021();
      applyMigration(sqlite, "0021");
      const call = (token: string) =>
        handleMcp(new Request("https://mcp.example.com/mcp", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }), { DB: db } as Env);
      assertEqual((await call("tok")).status, 200, "token still authenticates");
      assertEqual((await call("wrong")).status, 401, "unknown token still refused");
    },
  ],
];

for (const [name, fn] of cases) {
  await fn();
  console.log(`ok - migration 0021: ${name}`);
}
console.log("migration 0021 tests passed");
