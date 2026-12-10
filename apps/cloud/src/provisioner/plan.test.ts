// Resource mapping: missing, ours (marker agrees), adoptable (looks like ours, no marker) and conflict (never touch it).
// A self-hosted runtime (D1 named `flarepunk`) is adoptable through the same rule, and markers that disagree between
// resources are a conflict rather than a guess.
import { fakeCloudflare, installedAccount } from "./fake-cloudflare.ts";
import { fakeRelease, fakeReleaseSource } from "./fake-release.ts";
import { deriveSubdomain, inspect } from "./map.ts";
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
    d1: [{ id: "d1-self", name: "flarepunk", marker: null, tables: ["schema_migrations", "projects", "settings"] }],
  });
  assertEqual(byName("flarepunk").state, "adoptable", "self-hosted schema");
  assertEqual(byName("flarepunk").reason, "self_hosted_schema", "reason names the self-hosted rule");
  assertEqual(inspected.database, { name: "flarepunk", id: "d1-self" }, "adopts the self-hosted database");
});

test("an empty database left by an interrupted apply is adoptable, not a conflict", async () => {
  const { byName } = await inspectWith({
    d1: [{ id: "d1-new", name: "flarepunk-data", marker: null, tables: [] }],
    kv: [{ id: "kv-new", title: "flarepunk-cache", marker: null, keys: [] }],
  });
  assertEqual(byName("flarepunk-data").state, "adoptable", "an empty database holds nothing to overwrite");
  assertEqual(byName("flarepunk-data").reason, "empty_database", "reason names the rule");
  assertEqual(byName("flarepunk-cache").state, "adoptable", "an empty namespace is adoptable too");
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

for (const [name, fn] of cases) {
  await fn();
  console.log(`ok - ${name}`);
}
console.log("provisioner plan tests passed");
