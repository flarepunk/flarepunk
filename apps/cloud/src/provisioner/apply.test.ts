// Apply: the four NDJSON steps, the write barrier before any confirmation, idempotent reruns after a partial failure, and
// the one-time grant handover. The INSTALL_CHALLENGE binding must be the sha256 of the nonce that /install then receives.
import { applyProvision, type ApplyOptions } from "./apply.ts";
import { sha256Hex, utf8 } from "./crypto.ts";
import { fakeCloudflare, installedAccount, type FakeState } from "./fake-cloudflare.ts";
import { FAKE_RELEASE_ORIGIN, fakeRelease, fakeReleaseServer, fakeReleaseSource } from "./fake-release.ts";
import { httpReleaseSource } from "./release.ts";
import type { Release } from "./types.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const CONTINUATION: ApplyOptions["continuation"] = {
  accessToken: "ACCESS-TOKEN",
  refreshToken: "REFRESH-TOKEN",
  accessExpiresAt: "2026-12-09T13:00:00.000Z",
  cfUserId: "cf-user-1",
  scopes: "d1.write offline_access",
  exp: Math.floor(NOW / 1000) + 600,
};
const CONFIG: ApplyOptions["config"] = {
  clientId: "public-client",
  sealKey: "test-seal-key-0123456789abcdef",
  releasesOrigin: "https://releases.example.test",
  dashboardOrigin: "http://localhost:5173",
};
const NONCE = "nonce-1";

type Line = Record<string, unknown>;

async function apply(
  fake: ReturnType<typeof fakeCloudflare>,
  release: Release,
  adopt: string[] = [],
  overrides: Partial<ApplyOptions> = {},
): Promise<{ lines: Line[]; events: Line[]; final: Line }> {
  const stream = applyProvision({
    fetchImpl: fake.fetchImpl,
    releases: await fakeReleaseSource(release),
    config: CONFIG,
    continuation: CONTINUATION,
    accountId: "account-1",
    adopt,
    sleep: async () => {},
    now: () => NOW,
    newInstallationId: () => "installation-new",
    newNonce: () => NONCE,
    ...overrides,
  });
  const text = await new Response(stream).text();
  const lines = text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Line);
  const final = lines[lines.length - 1] ?? {};
  return { lines, events: lines.filter((line) => !("done" in line)), final };
}

function bindingsOf(metadata: Record<string, unknown>): { type: string; name: string; text?: string; id?: string; namespace_id?: string; service?: string }[] {
  return (metadata.bindings ?? []) as { type: string; name: string; text?: string; id?: string; namespace_id?: string; service?: string }[];
}

function writes(fake: ReturnType<typeof fakeCloudflare>): string[] {
  // Reads are GET, plus the D1 query API (a POST that only reads).
  return fake.calls
    .filter((call) => call.method !== "GET" && !(call.method === "POST" && call.path.endsWith("/query")))
    .map((call) => `${call.method} ${call.path}`);
}

const cases: [string, () => Promise<void>][] = [];
const test = (name: string, fn: () => Promise<void>) => void cases.push([name, fn]);

test("a conflict stops before the first write", async () => {
  const fake = fakeCloudflare({ d1: [{ id: "d1-someone", name: "flarepunk-data", marker: null, tables: ["notes"] }] });
  const { lines, final } = await apply(fake, await fakeRelease());
  assertEqual(final, { done: false, error: "conflict" }, "conflict");
  assertEqual(lines.length, 1, "no step events before the barrier");
  assertEqual(writes(fake), [], "nothing was created");
  assertEqual(fake.state.d1.length, 1, "the foreign database is untouched");
  assertEqual(fake.state.kv.length, 0, "no namespace was created");
});

test("an adoptable resource stops until it is named in adopt", async () => {
  const seed: Partial<FakeState> = {
    d1: [{ id: "d1-legacy", name: "flarepunk-data", marker: null, tables: ["projects", "members", "settings"] }],
  };
  const blocked = fakeCloudflare(seed);
  const blockedRun = await apply(blocked, await fakeRelease());
  assertEqual(blockedRun.final, { done: false, error: "needs_confirmation" }, "needs_confirmation");
  assertEqual(writes(blocked), [], "nothing was created before confirmation");

  const adopted = fakeCloudflare(seed);
  const adoptedRun = await apply(adopted, await fakeRelease(), ["flarepunk-data"]);
  assertEqual(adoptedRun.final.done, true, "proceeds once adopted");
  assertEqual(adopted.state.d1.length, 1, "the adopted database is reused, not recreated");
  const runtimeUpload = adopted.uploads.find((upload) => upload.name === "flarepunk-runtime");
  assert(runtimeUpload !== undefined, "runtime uploaded");
  const db = bindingsOf(runtimeUpload.metadata).find((binding) => binding.name === "DB");
  assertEqual(db, { type: "d1", name: "DB", id: "d1-legacy" }, "the runtime binds the adopted database");
});

test("the happy path runs storage → backend → database → agents and hands over the grant", async () => {
  const fake = fakeCloudflare();
  const release = await fakeRelease();
  const { events, final } = await apply(fake, release);

  assertEqual(
    events.map((event) => `${event.step}:${event.state}`),
    [
      "storage:active",
      "storage:done",
      "backend:active",
      "backend:done",
      "database:active",
      "database:done",
      "agents:active",
      "agents:done",
    ],
    "step order",
  );
  assertEqual(final, {
    done: true,
    runtimeUrl: "https://flarepunk-runtime.example.workers.dev",
    token: "RUNTIME-TOKEN",
    expiresAt: "2026-12-09T01:00:00.000Z",
    installationId: "installation-new",
  }, "handover");

  // The upload carries the contract's bindings, tags and keep_bindings.
  const runtimeUpload = fake.uploads.find((upload) => upload.name === "flarepunk-runtime");
  assert(runtimeUpload !== undefined, "runtime uploaded");
  assertEqual(runtimeUpload.metadata.main_module, "index.js", "module upload");
  assertEqual(runtimeUpload.metadata.tags, ["flarepunk"], "tagged");
  assertEqual(runtimeUpload.metadata.keep_bindings, ["secret_text"], "secrets survive a re-upload");
  assertEqual(
    bindingsOf(runtimeUpload.metadata).map((binding) => `${binding.type}:${binding.name}`),
    [
      "d1:DB",
      "kv_namespace:CACHE",
      "browser:BROWSER",
      "plain_text:INSTALLATION_ID",
      "plain_text:CF_ACCOUNT_ID",
      "plain_text:D1_DATABASE_ID",
      "plain_text:OAUTH_CLIENT_ID",
      "plain_text:DASHBOARD_ORIGINS",
      "plain_text:RELEASES_ORIGIN",
      "plain_text:RUNTIME_VERSION",
      "plain_text:INSTALL_CHALLENGE",
    ],
    "runtime bindings",
  );
  const bindings = bindingsOf(runtimeUpload.metadata);
  const text = (name: string) => bindings.find((binding) => binding.name === name)?.text;
  assertEqual(text("INSTALLATION_ID"), "installation-new", "installation marker");
  assertEqual(text("CF_ACCOUNT_ID"), "account-1", "account id");
  assertEqual(text("D1_DATABASE_ID"), fake.state.d1[0]!.id, "the migrator can take a Time Travel bookmark");
  assertEqual(text("OAUTH_CLIENT_ID"), "public-client", "public client id");
  assertEqual(text("DASHBOARD_ORIGINS"), "http://localhost:5173", "dashboard origins");
  assertEqual(text("RELEASES_ORIGIN"), "https://releases.example.test", "releases origin");
  assertEqual(text("RUNTIME_VERSION"), "1.2.3", "runtime version");

  // The one-time handover: sha256(nonce) was uploaded, and /install received that nonce and nothing else as its bearer.
  const challenge = text("INSTALL_CHALLENGE");
  assertEqual(challenge, await sha256Hex(utf8(NONCE)), "INSTALL_CHALLENGE is sha256(nonce)");
  assert(challenge !== NONCE, "the nonce itself never leaves this process");
  assertEqual(fake.installs.length, 1, "one /install call");
  assertEqual(fake.installs[0]!.authorization, `Bearer ${NONCE}`, "the nonce is the bearer");
  assertEqual(fake.installs[0]!.body, {
    refreshToken: "REFRESH-TOKEN",
    accessToken: "ACCESS-TOKEN",
    accessExpiresIn: 3600,
    cfUserId: "cf-user-1",
    accountId: "account-1",
    scopes: "d1.write offline_access",
  }, "install body");

  // Cron, workers.dev and the MCP Worker.
  assert(fake.calls.some((call) => call.method === "PUT" && call.path === "/accounts/account-1/workers/scripts/flarepunk-runtime/schedules"), "daily cron set");
  assertEqual(fake.state.exposed, ["flarepunk-runtime", "flarepunk-mcp"], "both Workers exposed on workers.dev");
  const mcpUpload = fake.uploads.find((upload) => upload.name === "flarepunk-mcp");
  assert(mcpUpload !== undefined, "mcp uploaded");
  assertEqual(mcpUpload.metadata.tags, ["flarepunk"], "mcp tagged");
  assertEqual(
    bindingsOf(mcpUpload.metadata).map((binding) => [binding.type, binding.name, binding.service ?? binding.text]),
    [
      ["service", "RUNTIME", "flarepunk-runtime"],
      ["plain_text", "INSTALLATION_ID", "installation-new"],
    ],
    "mcp bindings",
  );
});

test("a rerun after a partial failure resumes instead of starting over", async () => {
  const fake = fakeCloudflare();
  const release = await fakeRelease();

  fake.state.failures.install = Infinity;
  const first = await apply(fake, release);
  assertEqual(first.final, { done: false, error: "install_failed" }, "first run fails at the handover");
  assert(fake.installs.length > 1, "the install step retried while workers.dev propagated");

  // The storage step created an empty database and an empty namespace before the failure, so the resumed plan offers them
  // as adoptable (nothing in them to overwrite) and apply waits for that one confirmation.
  fake.state.failures.install = 0;
  assertEqual((await apply(fake, release)).final, { done: false, error: "needs_confirmation" }, "empty leftovers need one confirmation");

  const second = await apply(fake, release, ["flarepunk-data", "flarepunk-cache"]);
  assertEqual(second.final.done, true, "second run finishes");
  assertEqual(second.final.token, "RUNTIME-TOKEN", "grant handed over on the resume");

  const created = (suffix: string, method = "POST") => fake.calls.filter((call) => call.method === method && call.path === `/accounts/account-1/${suffix}`).length;
  assertEqual(created("d1/database"), 1, "the database is created once");
  assertEqual(created("storage/kv/namespaces"), 1, "the cache is created once");
  assertEqual(fake.uploads.filter((upload) => upload.name === "flarepunk-runtime").length, 1, "an up-to-date runtime is not re-uploaded");
  assertEqual(fake.state.d1.length, 1, "one database");
  assertEqual(fake.state.kv.length, 1, "one namespace");
});

test("a forged or unsigned manifest stops before the first Cloudflare write", async () => {
  const release = await fakeRelease();
  const forgeries: [string, (signed: Record<string, unknown>) => unknown, string][] = [
    ["unsigned", (signed) => ({ manifest: signed.manifest }), "release_manifest_invalid"],
    ["tampered", (signed) => ({ ...signed, manifest: { ...(signed.manifest as Record<string, unknown>), version: "9.9.9" } }), "release_signature_invalid"],
    ["untrusted key", (signed) => ({ ...signed, keyId: "someone-elses-key" }), "release_signature_invalid"],
  ];
  for (const [name, forge, code] of forgeries) {
    const fake = fakeCloudflare();
    const { served, fetchImpl } = await fakeReleaseServer(release);
    const signed = JSON.parse(String(served.get(`${FAKE_RELEASE_ORIGIN}/manifest.json`))) as Record<string, unknown>;
    served.set(`${FAKE_RELEASE_ORIGIN}/manifest.json`, JSON.stringify(forge(signed)));

    const { lines, final } = await apply(fake, release, [], { releases: httpReleaseSource(fetchImpl, FAKE_RELEASE_ORIGIN) });
    assertEqual(final, { done: false, error: code }, `${name} manifest refused`);
    assertEqual(lines.length, 1, `${name}: the stream ends with the failure and nothing else`);
    assertEqual(writes(fake), [], `${name}: no Cloudflare write`);
    assertEqual(fake.uploads.length, 0, `${name}: nothing uploaded`);
    assertEqual(fake.installs.length, 0, `${name}: the grant was never handed over`);
  }
});

test("a 410 from /install reports installed and does not hand the grant over again", async () => {
  const fake = fakeCloudflare({ ...installedAccount("installation-1"), installed: false });
  const { final } = await apply(fake, await fakeRelease());
  assertEqual(final, { done: true, runtimeUrl: "https://flarepunk-runtime.example.workers.dev" }, "installed, no token");
  assertEqual(fake.installs.length, 1, "one /install attempt");
});

test("an already-installed backend only runs the check step", async () => {
  const fake = fakeCloudflare(installedAccount("installation-1"));
  const { events, final } = await apply(fake, await fakeRelease());
  assertEqual(final, { done: true, runtimeUrl: "https://flarepunk-runtime.example.workers.dev" }, "no token for a returning user");
  assertEqual(events.map((event) => `${event.step}:${event.state}`), ["backend:active", "backend:done"], "only the check step");
  assertEqual(fake.installs.length, 0, "no handover");
  assertEqual(writes(fake), [], "no writes");
  assertEqual(fake.uploads.length, 0, "no uploads");
});

test("an installed backend with no MCP Worker finishes only the agents step", async () => {
  const seed = installedAccount("installation-1");
  const fake = fakeCloudflare({ ...seed, workers: seed.workers?.filter((worker) => worker.name === "flarepunk-runtime") });
  const { events, final } = await apply(fake, await fakeRelease());
  assertEqual(final, { done: true, runtimeUrl: "https://flarepunk-runtime.example.workers.dev" }, "installed, no token");
  assertEqual(events.map((event) => `${event.step}:${event.state}`), ["backend:active", "backend:done", "agents:active", "agents:done"], "resumes at agents");
  assertEqual(fake.uploads.map((upload) => upload.name), ["flarepunk-mcp"], "only the missing Worker is uploaded");
  assertEqual(fake.installs.length, 0, "no handover");
});

test("a full apply logs no token, code, verifier, nonce or refresh token", async () => {
  const captured: string[] = [];
  const real = { error: console.error, log: console.log, warn: console.warn };
  const record = (...args: unknown[]) => void captured.push(args.map((arg) => String(arg)).join(" "));
  console.error = record;
  console.log = record;
  console.warn = record;
  try {
    // A failing run logs the most: retries and the step failure line.
    const failing = fakeCloudflare();
    failing.state.failures.install = Infinity;
    await apply(failing, await fakeRelease());
    // And a successful one.
    await apply(fakeCloudflare(), await fakeRelease());
  } finally {
    console.error = real.error;
    console.log = real.log;
    console.warn = real.warn;
  }
  assert(captured.length > 0, "the failing run logged something");
  for (const secret of ["ACCESS-TOKEN", "REFRESH-TOKEN", "RUNTIME-TOKEN", "nonce-1", await sha256Hex(utf8(NONCE)), "code", "verifier"]) {
    assert(!captured.join("\n").includes(secret), `logs never contain ${secret}`);
  }
});

for (const [name, fn] of cases) {
  await fn();
  console.log(`ok - ${name}`);
}
console.log("provisioner apply tests passed");
