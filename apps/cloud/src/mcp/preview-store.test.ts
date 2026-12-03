import { createFakeD1, type SqliteDb } from "./fake-d1.ts";
import {
  assertPreviewPath,
  claimPreviewRow,
  findPreviewRow,
  forgetPreview,
  listPreviewRows,
  maxPreviewNameLength,
  previewNameProblem,
  previewSlug,
  previewUrl,
  recordPreview,
  slugHolder,
} from "./preview-store.ts";

const cases: [string, () => Promise<void> | void][] = [];
function test(name: string, fn: () => Promise<void> | void): void {
  cases.push([name, fn]);
}
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
function throwsInvalidPath(method: string, path: string): boolean {
  try {
    assertPreviewPath(method, path);
  } catch (error) {
    return error instanceof Error && error.message === "invalid_path";
  }
  return false;
}

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const NOW = "2026-01-01T00:00:00.000Z";
const ACCOUNT = "a".repeat(32);
const WORKER = "shop"; // max name length 63 - 5 = 58

function world(): { db: D1Database; sqlite: SqliteDb } {
  const { db, sqlite } = createFakeD1();
  sqlite.exec(`INSERT INTO accounts (id, email, created_at) VALUES ('acct', 'a@x.com', '${NOW}')`);
  sqlite.exec(`INSERT INTO organizations (id, name, created_at) VALUES ('org', 'org', '${NOW}')`);
  sqlite.exec(
    `INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, refresh_token_enc, scopes, created_at, updated_at)
     VALUES ('conn', 'acct', 'u', 'cfa', 'enc', 'x', '${NOW}', '${NOW}')`,
  );
  for (const id of ["p1", "p2"]) {
    sqlite.exec(
      `INSERT INTO projects (id, org_id, connection_id, name, mode, created_by_account_id, created_at, updated_at)
       VALUES ('${id}', 'org', 'conn', '${id}', 'preview', 'acct', '${NOW}', '${NOW}')`,
    );
  }
  return { db, sqlite };
}
const p1 = { id: "p1", org_id: "org", connection_id: "conn" };
const p2 = { id: "p2", org_id: "org", connection_id: "conn" };

test("name rule: limit", () => {
  assertEqual(maxPreviewNameLength(WORKER), 58, "max");
  assertEqual(previewNameProblem(WORKER, "pr-12"), null, "ok");
  assertEqual(previewNameProblem(WORKER, "a".repeat(58)), null, "at limit");
  const refusal = "preview must be lowercase letters, digits and dashes, at most 58 characters for this Worker";
  assertEqual(previewNameProblem(WORKER, "a".repeat(59)), refusal, "over limit");
  assertEqual(previewNameProblem(WORKER, ""), refusal, "empty");
});

test("name rule: refuses uppercase, slash, edge dashes", () => {
  for (const name of ["Pr-1", "a/b", "pr-", "-pr", "a_b", "a b"]) assert(previewNameProblem(WORKER, name) !== null, `refused ${name}`);
});

test("previewSlug", () => {
  assertEqual(previewSlug(WORKER, "Feature/Login_2"), "feature-login-2", "mixed case and punctuation");
  assertEqual(previewSlug(WORKER, "a".repeat(70)), "a".repeat(58), "truncated");
  assertEqual(previewSlug(WORKER, `${"a".repeat(57)}/b`), "a".repeat(57), "trailing dash stripped after cut");
  assertEqual(previewSlug(WORKER, "x!"), "x", "trailing dash stripped");
});

test("slugHolder", () => {
  const previews = [{ name: "Feature/x" }, { name: "other" }];
  assertEqual(slugHolder(previews, WORKER, "feature-x"), "Feature/x", "different name holds slug");
  assertEqual(slugHolder(previews, WORKER, "Feature/x"), null, "same name");
  assertEqual(slugHolder(previews, WORKER, "free"), null, "free");
  assertEqual(slugHolder([{ name: "feature-x" }], WORKER, "Feature-x"), "feature-x", "case-sensitive on name");
});

test("previewUrl", () => {
  assertEqual(previewUrl(["https://a.shop.workers.dev"]), "https://a.shop.workers.dev/", "strings");
  assertEqual(previewUrl([{ href: "https://b.shop.workers.dev" }]), "https://b.shop.workers.dev/", "href objects");
  assertEqual(previewUrl(["http://a.example.com", { href: "https://c.example.com" }]), "https://c.example.com/", "skips non-https");
  assertEqual(previewUrl(["http://a.example.com", "https://127.0.0.1"]), null, "none acceptable");
  assertEqual(previewUrl("https://a.example.com"), null, "not an array");
  assertEqual(previewUrl([null, 3, {}]), null, "junk entries");
});

test("claim: insert, idempotent, held by another Project", async () => {
  const { db } = world();
  const first = await claimPreviewRow(db, KEY, p1, WORKER, "pr-1");
  assert("row" in first, "claimed");
  if (!("row" in first)) return;
  assertEqual(first.row.project_id, "p1", "owner");
  assertEqual(first.row.cloudflare_id, null, "no cf id yet");
  const again = await claimPreviewRow(db, KEY, p1, WORKER, "pr-1");
  assert("row" in again && again.row.id === first.row.id, "same row");
  const other = await claimPreviewRow(db, KEY, p2, WORKER, "pr-1");
  assert("heldBy" in other && other.heldBy.project_id === "p1", "held by p1");
  const row = await findPreviewRow(db, KEY, "conn", WORKER, "pr-1");
  assertEqual(row?.project_id, "p1", "never adopted");
  assertEqual(await findPreviewRow(db, KEY, "conn", "other-worker", "pr-1"), null, "scoped by worker");
  assertEqual(await findPreviewRow(db, KEY, "other-conn", WORKER, "pr-1"), null, "scoped by connection");
});

test("claim: recovers a UNIQUE race by re-reading", async () => {
  const { db, sqlite } = world();
  const realPrepare = db.prepare.bind(db);
  let raced = false;
  (db as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => {
    if (!raced && sql.startsWith("INSERT INTO project_previews")) {
      raced = true;
      sqlite.exec(
        `INSERT INTO project_previews (id, org_id, project_id, connection_id, worker, name, created_at, updated_at) VALUES ('rival', 'org', 'p2', 'conn', '${WORKER}', 'pr-1', '${NOW}', '${NOW}')`,
      );
    }
    return realPrepare(sql);
  };
  const result = await claimPreviewRow(db, KEY, p1, WORKER, "pr-1");
  assert("heldBy" in result && result.heldBy.project_id === "p2", "race loser sees the winner");
});

test("list, record, forget", async () => {
  const { db } = world();
  const a = await claimPreviewRow(db, KEY, p1, WORKER, "a");
  await claimPreviewRow(db, KEY, p2, WORKER, "b");
  await claimPreviewRow(db, KEY, p1, "other-worker", "c");
  assert("row" in a, "claimed");
  if (!("row" in a)) return;
  assertEqual((await listPreviewRows(db, KEY, "conn", WORKER)).map((row) => row.name).join(","), "a,b", "list by connection and worker");
  await recordPreview(db, KEY, a.row, { cloudflareId: "cf-1", url: "https://a.shop.workers.dev/", deploymentId: "dep-1" });
  const recorded = await findPreviewRow(db, KEY, "conn", WORKER, "a");
  assertEqual(recorded?.cloudflare_id, "cf-1", "cloudflare_id");
  assertEqual(recorded?.url, "https://a.shop.workers.dev/", "url");
  assertEqual(recorded?.last_deployment_id, "dep-1", "deployment");
  await forgetPreview(db, a.row.id);
  assertEqual(await findPreviewRow(db, KEY, "conn", WORKER, "a"), null, "forgotten");
  assertEqual((await listPreviewRows(db, KEY, "conn", WORKER)).length, 1, "others kept");
});

test("assertPreviewPath: accepted endpoints", () => {
  const base = `/accounts/${ACCOUNT}/workers/workers/shop/previews`;
  assertPreviewPath("GET", base);
  assertPreviewPath("GET", `${base}?page=2&per_page=50`);
  assertPreviewPath("POST", base);
  assertPreviewPath("GET", `${base}/pv-1`);
  assertPreviewPath("DELETE", `${base}/pv-1`);
  assertPreviewPath("POST", `${base}/pv-1/deployments`);
});

test("assertPreviewPath: the parent Worker is readable only with GET and no subpath", () => {
  const worker = `/accounts/${ACCOUNT}/workers/workers/shop`;
  assertPreviewPath("GET", worker);
  assert(throwsInvalidPath("POST", worker), "POST parent");
  assert(throwsInvalidPath("DELETE", worker), "DELETE parent");
  assert(throwsInvalidPath("PUT", worker), "PUT parent");
  assert(throwsInvalidPath("GET", `${worker}/versions`), "GET with subpath");
  assert(throwsInvalidPath("GET", `${worker}/`), "GET trailing slash");
  assert(throwsInvalidPath("POST", `/accounts/${ACCOUNT}/workers/workers`), "worker create");
});

test("assertPreviewPath: rejections", () => {
  const base = `/accounts/${ACCOUNT}/workers/workers/shop/previews`;
  assert(throwsInvalidPath("GET", `/accounts/${ACCOUNT}/workers/scripts/x`), "scripts GET");
  assert(throwsInvalidPath("PUT", `/accounts/${ACCOUNT}/workers/scripts/x`), "scripts PUT");
  assert(throwsInvalidPath("POST", `/accounts/${ACCOUNT}/workers/workers`), "worker create");
  assert(throwsInvalidPath("DELETE", `/accounts/${ACCOUNT}/workers/workers/shop`), "worker delete");
  assert(throwsInvalidPath("GET", `/accounts/${ACCOUNT}/workers/scripts/shop`), "script read");
  assert(throwsInvalidPath("DELETE", base), "delete list");
  assert(throwsInvalidPath("PUT", `${base}/pv-1`), "put preview");
  assert(throwsInvalidPath("GET", `${base}/pv-1/deployments`), "get deployments");
  assert(throwsInvalidPath("GET", `${base}/`), "trailing slash");
  assert(throwsInvalidPath("POST", `${base}/pv-1/deployments/`), "trailing slash deployments");
  assert(throwsInvalidPath("GET", `${base}/%2e%2e/x`), "encoded dots");
  assert(throwsInvalidPath("GET", `/accounts/${ACCOUNT}/workers/workers/shop%2Fx/previews`), "encoded slash");
  assert(throwsInvalidPath("GET", `${base}/../../scripts/x`), "dot segments");
  assert(throwsInvalidPath("GET", `/accounts/notanid/workers/workers/shop/previews`), "bad account");
});

for (const [name, fn] of cases) {
  await fn();
  console.log(`ok - ${name}`);
}
console.log("preview-store tests passed");
