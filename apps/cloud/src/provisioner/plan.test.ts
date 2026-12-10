// Resource mapping: missing, ours (marker agrees), adoptable (looks like ours, no marker) and conflict (never touch it).
// A self-hosted runtime (D1 named `flarepunk`) is adoptable through the same rule, and markers that disagree between
// resources are a conflict rather than a guess.
import { fakeCloudflare, installedAccount } from "./fake-cloudflare.ts";
import { fakeRelease, fakeReleaseSource } from "./fake-release.ts";
import { deriveSubdomain, inspect, lookupRuntime } from "./map.ts";
import type { Continuation, PlannedResource } from "./types.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const continuation: Continuation = {
  accessToken: "ACCESS-TOKEN",
  refreshToken: "REFRESH-TOKEN",
  accessExpiresAt: "2026-12-09T13:00:00.000Z",
  cfUserId: "cf-user-1",
  scopes: "d1.write offline_access",
  exp: Math.floor(Date.parse("2026-12-09T12:00:00.000Z") / 1000) + 600,
};

async function inspectWith(seed: Parameters<typeof fakeCloudflare>[0] = {}) {
  const fake = fakeCloudflare(seed);
  const release = await fakeRelease();
  const inspected = await inspect({ fetchImpl: fake.fetchImpl, releases: await fakeReleaseSource(release), continuation, accountId: "account-1" });
  const byName = (name: string): PlannedResource => {
    const found = inspected.plan.resources.find((resource) => resource.name === name);
    if (!found) throw new Error(`no resource ${name} in ${JSON.stringify(inspected.plan.resources)}`);
    return found;
  };
  return { fake, release, inspected, byName };
}

const cases: [string, () => Promise<void>][] = [];
const test = (name: string, fn: () => Promise<void>) => void cases.push([name, fn]);

test("an empty account plans four missing resources and the release hashes", async () => {
  const { inspected, release } = await inspectWith();
  assertEqual(
    inspected.plan.resources.map((resource) => [resource.kind, resource.name, resource.state]),
    [
      ["d1", "flarepunk-data", "missing"],
      ["kv", "flarepunk-cache", "missing"],
      ["runtime", "flarepunk-runtime", "missing"],
      ["mcp", "flarepunk-mcp", "missing"],
    ],
    "everything missing",
  );
  assertEqual(inspected.plan.runtimeUrl, "https://flarepunk-runtime.example.workers.dev", "runtime url from the existing subdomain");
  assertEqual(inspected.plan.installed, false, "not installed");
  assertEqual(inspected.plan.release, {
    version: "1.2.3",
    runtimeSha256: release.manifest.runtime.sha256,
    mcpSha256: release.manifest.mcp.sha256,
  }, "release hashes come from the manifest");
});

test("a missing workers.dev subdomain gets a safe default derived from the account name", async () => {
  const { inspected } = await inspectWith({ subdomain: null });
  assertEqual(inspected.subdomain.current, null, "no subdomain yet");
  assertEqual(inspected.subdomain.next, "acme-shop", "lowercase a-z0-9- only");
  assertEqual(deriveSubdomain("Mark's Personal Account!"), "mark-s-personal-account", "punctuation collapses to hyphens");
  assertEqual(deriveSubdomain("  "), "flarepunk", "empty names still yield a valid subdomain");
});

test("matching markers on every resource make them ours, and /health reports installed", async () => {
  const { inspected, byName } = await inspectWith(installedAccount("installation-1"));
  for (const name of ["flarepunk-data", "flarepunk-cache", "flarepunk-runtime", "flarepunk-mcp"]) {
    assertEqual(byName(name).state, "ours", `${name} is ours`);
  }
  assertEqual(inspected.plan.installed, true, "installed");
  assertEqual(inspected.installationId, "installation-1", "installation id comes from the marker");
  assertEqual(inspected.database, { name: "flarepunk-data", id: "d1-existing" }, "reuses the database");
  assertEqual(inspected.cache, { title: "flarepunk-cache", id: "kv-existing" }, "reuses the cache");
});

test("no marker but our shape is adoptable, not conflict", async () => {
  const { byName } = await inspectWith({
    d1: [{ id: "d1-legacy", name: "flarepunk-data", marker: null, tables: ["projects", "members", "settings"] }],
    kv: [{ id: "kv-legacy", title: "flarepunk-cache", marker: null, keys: [] }],
    workers: [
      { name: "flarepunk-runtime", tags: ["flarepunk"], bindings: [] },
      { name: "flarepunk-mcp", tags: ["flarepunk"], bindings: [] },
    ],
  });
  assertEqual(byName("flarepunk-data").state, "adoptable", "runtime schema is adoptable");
  assertEqual(byName("flarepunk-data").reason, "runtime_schema", "reason names the rule");
  assertEqual(byName("flarepunk-cache").state, "adoptable", "empty cache is adoptable");
  assertEqual(byName("flarepunk-runtime").state, "adoptable", "tagged worker is adoptable");
  assertEqual(byName("flarepunk-mcp").state, "adoptable", "tagged mcp worker is adoptable");
});

test("a self-hosted runtime D1 named `flarepunk` is adoptable", async () => {
  const { byName, inspected } = await inspectWith({
    d1: [
      { id: "d1-operator", name: "flarepunk-operator", marker: null, tables: ["notes"] },
      { id: "d1-self", name: "flarepunk", marker: null, tables: ["schema_migrations", "projects", "settings"] },
    ],
  });
  assertEqual(byName("flarepunk").state, "adoptable", "self-hosted schema");
  assertEqual(byName("flarepunk").reason, "self_hosted_schema", "reason names the self-hosted rule");
  assertEqual(inspected.database, { name: "flarepunk", id: "d1-self" }, "adopts the self-hosted database");
});

test("databases whose names only contain ours are not ours, and are never probed", async () => {
  // Cloudflare's `name=` filter is a substring match, so the search for `flarepunk` also answers with these two.
  const { fake, byName, inspected } = await inspectWith({
    d1: [
      { id: "d1-operator", name: "flarepunk-operator", marker: null, tables: ["notes"] },
      { id: "d1-other", name: "flarepunk-other", marker: null, tables: [] },
    ],
  });
  assertEqual(inspected.plan.resources.filter((resource) => resource.kind === "d1"), [{ kind: "d1", name: "flarepunk-data", state: "missing" }], "one database, missing");
  assertEqual(byName("flarepunk-data").state, "missing", "nothing to reuse");
  assertEqual(inspected.plan.resources.some((resource) => resource.state === "conflict"), false, "a substring match is not a conflict");
  assertEqual(inspected.database, null, "nothing is adopted");
  assertEqual(fake.calls.filter((call) => call.path.includes("d1-operator") || call.path.includes("d1-other")), [], "someone else's database is not even queried");
});

test("a database left by an interrupted apply is adoptable, not a conflict", async () => {
  const { byName } = await inspectWith({
    d1: [{ id: "d1-new", name: "flarepunk-data", marker: null, tables: [] }],
    kv: [{ id: "kv-new", title: "flarepunk-cache", marker: null, keys: [] }],
  });
  assertEqual(byName("flarepunk-data").state, "adoptable", "a database with nothing in it holds nothing to overwrite");
  assertEqual(byName("flarepunk-data").reason, "empty_database", "reason names the rule");
  assertEqual(byName("flarepunk-cache").state, "adoptable", "an empty namespace is adoptable too");
});

test("a fresh database holding only Cloudflare's internal tables is empty, not a conflict", async () => {
  // Every D1 database answers `sqlite_master` with `_cf_KV` (and `sqlite_sequence` once a table uses AUTOINCREMENT), so a
  // database created by the storage step of an interrupted apply is never literally table-free. Those tables are not the
  // user's data: they are left out of both the emptiness and the looks-ours checks.
  const { byName } = await inspectWith({
    d1: [{ id: "d1-fresh", name: "flarepunk-data", marker: null, tables: ["_cf_KV", "sqlite_sequence"] }],
  });
  assertEqual(byName("flarepunk-data").state, "adoptable", "internal tables alone are not somebody's data");
  assertEqual(byName("flarepunk-data").reason, "empty_database", "reason names the rule");
});

test("the catalog query asks D1 to leave the internal tables out", async () => {
  // The code also filters, but a query D1 rejects is a failed read, and a failed read is a conflict, not an empty
  // database: the SQL itself has to carry the exclusion.
  const { fake } = await inspectWith({ d1: [{ id: "d1-new", name: "flarepunk-data", marker: null, tables: [] }] });
  const catalog = fake.queries.filter((query) => query.sql.includes("sqlite_master"));
  assertEqual(catalog.length, 1, "one catalog read");
  const sql = catalog[0]!.sql;
  assert(sql.includes("NOT LIKE '\\_cf\\_%' ESCAPE '\\'"), `the query excludes _cf_ tables: ${sql}`);
  assert(sql.includes("NOT LIKE 'sqlite\\_%' ESCAPE '\\'"), `the query excludes sqlite_ tables: ${sql}`);
});

test("an internal table plus an unrelated user table is still a conflict", async () => {
  const { byName } = await inspectWith({
    d1: [{ id: "d1-someone", name: "flarepunk-data", marker: null, tables: ["_cf_KV", "notes"] }],
  });
  assertEqual(byName("flarepunk-data").state, "conflict", "filtering the internal tables does not make a stranger ours");
  assertEqual(byName("flarepunk-data").reason, "unrecognized", "reason");
});

test("our runtime schema alongside the internal tables is still adoptable", async () => {
  const { byName } = await inspectWith({
    d1: [{ id: "d1-legacy", name: "flarepunk-data", marker: null, tables: ["_cf_KV", "schema_migrations", "projects", "members", "settings"] }],
  });
  assertEqual(byName("flarepunk-data").state, "adoptable", "the schema is recognised with the internal tables present");
  assertEqual(byName("flarepunk-data").reason, "runtime_schema", "reason names the rule");
});

test("a marker-less cache holding only the keys the runtime writes is adoptable", async () => {
  // The runtime writes `infra:` (connect/infra-cache.ts), `shot:` and `shotlock:` (connect/screenshot.ts) and `icon:`
  // (connect/icon.ts); the marker itself is `__flarepunk`. Anything else in the namespace is somebody else's.
  const { byName } = await inspectWith({
    kv: [{ id: "kv-ours", title: "flarepunk-cache", marker: null, keys: ["infra:x", "shot:abc", "shotlock:shot:abc", "icon:def"] }],
  });
  assertEqual(byName("flarepunk-cache").state, "adoptable", "every key in it is one the runtime writes");
  assertEqual(byName("flarepunk-cache").reason, "empty_or_cache_keys", "reason names the rule");
});

test("a marker-less cache holding a key the runtime never writes is a conflict", async () => {
  const { byName } = await inspectWith({
    kv: [{ id: "kv-ours", title: "flarepunk-cache", marker: null, keys: ["infra:x", "user-key"] }],
  });
  assertEqual(byName("flarepunk-cache").state, "conflict", "one foreign key makes the namespace somebody else's");
});

test("resources that are not ours are a conflict", async () => {
  const { byName } = await inspectWith({
    d1: [{ id: "d1-someone", name: "flarepunk-data", marker: null, tables: ["notes", "users"] }],
    kv: [{ id: "kv-someone", title: "flarepunk-cache", marker: null, keys: ["session:abc"] }],
    workers: [
      { name: "flarepunk-runtime", tags: ["something-else"], bindings: [] },
      { name: "flarepunk-mcp", tags: [], bindings: [] },
    ],
  });
  assertEqual(byName("flarepunk-data").state, "conflict", "unrelated schema");
  assertEqual(byName("flarepunk-data").reason, "unrecognized", "reason");
  assertEqual(byName("flarepunk-cache").state, "conflict", "cache holds someone else's keys");
  assertEqual(byName("flarepunk-runtime").state, "conflict", "worker without our tag or marker");
  assertEqual(byName("flarepunk-mcp").state, "conflict", "mcp worker without our tag or marker");
});

test("markers that disagree between resources are a conflict, never a guess", async () => {
  const { byName, inspected } = await inspectWith({
    d1: [{ id: "d1-a", name: "flarepunk-data", marker: "installation-a", tables: ["settings"] }],
    kv: [{ id: "kv-b", title: "flarepunk-cache", marker: "installation-b", keys: [] }],
  });
  assertEqual(byName("flarepunk-data").state, "conflict", "d1 marker disagrees");
  assertEqual(byName("flarepunk-data").reason, "installation_marker_mismatch", "reason");
  assertEqual(byName("flarepunk-cache").state, "conflict", "kv marker disagrees");
  assertEqual(inspected.installationId, null, "no installation id is trusted");
});

test("an account the grant does not cover is refused", async () => {
  const fake = fakeCloudflare();
  const release = await fakeRelease();
  let code = "";
  try {
    await inspect({ fetchImpl: fake.fetchImpl, releases: await fakeReleaseSource(release), continuation, accountId: "account-2" });
  } catch (error) {
    code = error instanceof Error ? error.message : "unknown";
  }
  assertEqual(code, "account_not_authorized", "403 account_not_authorized");
});

test("the cache namespace is found on page 2 of the KV listing", async () => {
  // 100 namespaces fill the first page of a per_page=100 listing; ours is the first one after it.
  const fillers = Array.from({ length: 100 }, (_, index) => ({ id: `kv-other-${index}`, title: `someone-else-${index}`, marker: null, keys: ["session:abc"] }));
  const { byName, inspected } = await inspectWith({
    kv: [...fillers, { id: "kv-page-2", title: "flarepunk-cache", marker: null, keys: [] }],
  });
  assertEqual(byName("flarepunk-cache").state, "adoptable", "an empty cache on page 2 is still adoptable");
  assertEqual(byName("flarepunk-cache").id, "kv-page-2", "the namespace from page 2");
  assertEqual(inspected.cache, { title: "flarepunk-cache", id: "kv-page-2" }, "the cache is reused, not recreated");
});

test("the runtime script is found on page 2 of the scripts listing, by plan and by lookup", async () => {
  const fillers = Array.from({ length: 100 }, (_, index) => ({ name: `someone-else-${index}`, tags: [] as string[], bindings: [] }));
  const { fake, byName } = await inspectWith({ workers: [...fillers, { name: "flarepunk-runtime", tags: ["flarepunk"], bindings: [] }] });
  assertEqual(byName("flarepunk-runtime").state, "adoptable", "the tagged runtime from page 2 is ours to adopt");
  const found = await lookupRuntime({ fetchImpl: fake.fetchImpl, continuation, accountId: "account-1" });
  assertEqual(found, { runtimeUrl: "https://flarepunk-runtime.example.workers.dev" }, "lookup finds the script on page 2 too");
});

test("a scripts listing that ignores paging is read once, not forever", async () => {
  const { fake, byName } = await inspectWith({ ...installedAccount("installation-1"), scriptsPaging: "single" });
  assertEqual(byName("flarepunk-runtime").state, "ours", "the whole list arrived on every page");
  const found = await lookupRuntime({ fetchImpl: fake.fetchImpl, continuation, accountId: "account-1" });
  assertEqual(found, { runtimeUrl: "https://flarepunk-runtime.example.workers.dev" }, "lookup agrees");
});

test("a listing that never ends stops the plan instead of calling the resource missing", async () => {
  const fake = fakeCloudflare({ scriptsPaging: "endless" });
  let code = "";
  try {
    await inspect({ fetchImpl: fake.fetchImpl, releases: await fakeReleaseSource(await fakeRelease()), continuation, accountId: "account-1" });
  } catch (error) {
    code = error instanceof Error ? error.message : "unknown";
  }
  assertEqual(code, "resource_list_incomplete", "a clear code, not a silent missing");
  assertEqual(fake.calls.filter((call) => call.path === "/accounts/account-1/workers/scripts").length, 50, "the walk is bounded at 50 pages");
});

for (const [name, fn] of cases) {
  await fn();
  console.log(`ok - ${name}`);
}
console.log("provisioner plan tests passed");
