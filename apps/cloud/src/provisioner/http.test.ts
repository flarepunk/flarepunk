// The four routes as the dashboard calls them: exchange (public client, no secret), plan, apply (NDJSON) and lookup.
// Also the two things the provisioner must never do: touch env.DB, and keep working without its operator config.
import { isCloudRoute } from "../allowlist.ts";
import type { Env } from "../env.ts";
import { provisionCors } from "./cors.ts";
import { fakeCloudflare, installedAccount } from "./fake-cloudflare.ts";
import { FAKE_RELEASE_ORIGIN, fakeRelease, fakeReleaseServer } from "./fake-release.ts";
import { handleProvision } from "./http.ts";
import { openContinuation } from "./seal.ts";
import { httpReleaseSource } from "./release.ts";
import type { Release, ReleaseSource } from "./types.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const SEAL_KEY = "test-seal-key-0123456789abcdef";
const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const ORIGIN = "https://cloud.example.com";

/** Any read or write of env.DB throws, so a route that touches cloud storage fails the test. */
function forbiddenDb(): D1Database {
  return new Proxy({} as D1Database, {
    get() {
      throw new Error("provisioner_touched_db");
    },
  }) as D1Database;
}

function env(overrides: Record<string, unknown> = {}): Env {
  return {
    DB: forbiddenDb(),
    DASHBOARD_ORIGIN: "http://localhost:5173",
    RELEASES_ORIGIN: "https://releases.example.test",
    OAUTH_PUBLIC_CLIENT_ID: "public-client",
    PROVISIONER_SEAL_KEY: SEAL_KEY,
    ...overrides,
  } as unknown as Env;
}

async function post(
  path: string,
  body: unknown,
  options: { env?: Env; fetchImpl?: ReturnType<typeof fakeCloudflare>["fetchImpl"]; releases?: ReleaseSource; release?: Release } = {},
): Promise<Response> {
  const release = options.release ?? (await fakeRelease());
  const releases = options.releases ?? { latest: async () => release };
  return handleProvision(new Request(`${ORIGIN}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), path, options.env ?? env(), body as Record<string, unknown>, {
    fetchImpl: options.fetchImpl ?? fakeCloudflare().fetchImpl,
    releases,
    now: () => NOW,
    sleep: async () => {},
    newInstallationId: () => "installation-new",
    newNonce: () => "nonce-1",
  });
}

async function exchange(fetchImpl: ReturnType<typeof fakeCloudflare>["fetchImpl"], config = env()) {
  const response = await post("/provision/v1/exchange", { code: "CODE", codeVerifier: "VERIFIER", redirectUri: "http://localhost:5173/callback" }, { env: config, fetchImpl });
  const body = (await response.json()) as { continuation: string; accounts: { id: string; name: string }[] };
  return { response, body };
}

const cases: [string, () => Promise<void>][] = [];
const test = (name: string, fn: () => Promise<void>) => void cases.push([name, fn]);

test("exchange uses the public client, sends no secret, and returns every authorized account", async () => {
  const fake = fakeCloudflare({
    accounts: [
      { id: "account-1", name: "Acme Shop" },
      { id: "account-2", name: "Second Account" },
    ],
  });
  const { response, body } = await exchange(fake.fetchImpl);
  assertEqual(response.status, 200, "200");
  assertEqual(body.accounts, [
    { id: "account-1", name: "Acme Shop" },
    { id: "account-2", name: "Second Account" },
  ], "all accounts, no auto-pick");

  const form = fake.tokenRequests[0];
  assert(form !== undefined, "the token endpoint was called");
  assertEqual(form.get("grant_type"), "authorization_code", "authorization code grant");
  assertEqual(form.get("client_id"), "public-client", "public client id");
  assertEqual(form.get("code"), "CODE", "code");
  assertEqual(form.get("code_verifier"), "VERIFIER", "PKCE verifier");
  assertEqual(form.get("redirect_uri"), "http://localhost:5173/callback", "redirect uri");
  assertEqual(form.get("client_secret"), null, "a public client never sends a secret");
  assertEqual(form.get("refresh_token"), null, "no refresh grant here");

  // The continuation round-trips and carries the grant; the browser cannot read it.
  const opened = await openContinuation(SEAL_KEY, body.continuation, NOW);
  assert(opened !== null, "continuation opens");
  assertEqual([opened.accessToken, opened.refreshToken, opened.cfUserId, opened.scopes], ["ACCESS-TOKEN", "REFRESH-TOKEN", "cf-user-1", "d1.write offline_access"], "sealed grant");
  assertEqual(opened.exp, Math.floor(NOW / 1000) + 600, "ten minute lifetime");
  assert(!body.continuation.includes("ACCESS-TOKEN"), "tokens are not readable");
});

test("every route answers 503 until the public client and seal key are configured", async () => {
  for (const missing of [{ OAUTH_PUBLIC_CLIENT_ID: undefined }, { PROVISIONER_SEAL_KEY: undefined }]) {
    const config = env(missing);
    for (const path of ["/provision/v1/exchange", "/provision/v1/plan", "/provision/v1/apply", "/provision/v1/lookup"]) {
      const response = await post(path, { code: "CODE", codeVerifier: "VERIFIER", redirectUri: "http://localhost:5173/callback", continuation: "v1.a.b", accountId: "account-1" }, { env: config });
      assertEqual(response.status, 503, `${path} with ${Object.keys(missing)[0]} missing`);
      assertEqual(((await response.json()) as { error: string }).error, "provisioner_not_configured", "error code");
    }
  }
});

test("a tampered or expired continuation is rejected on every continuation route", async () => {
  const fake = fakeCloudflare();
  const { body } = await exchange(fake.fetchImpl);
  const [version, iv, sealed] = body.continuation.split(".") as [string, string, string];
  const tampered = `${version}.${iv}.${sealed.startsWith("A") ? "B" : "A"}${sealed.slice(1)}`;
  for (const path of ["/provision/v1/plan", "/provision/v1/apply", "/provision/v1/lookup"]) {
    const bad = await post(path, { continuation: tampered, accountId: "account-1" }, { fetchImpl: fake.fetchImpl });
    assertEqual([bad.status, ((await bad.json()) as { error: string }).error], [400, "continuation_invalid"], `${path} rejects a tampered blob`);
    const missing = await post(path, { accountId: "account-1" }, { fetchImpl: fake.fetchImpl });
    assertEqual(missing.status, 400, `${path} rejects a missing blob`);
  }
  // Same blob, ten minutes later.
  const late = await handleProvision(
    new Request(`${ORIGIN}/provision/v1/plan`, { method: "POST", body: JSON.stringify({ continuation: body.continuation, accountId: "account-1" }) }),
    "/provision/v1/plan",
    env(),
    { continuation: body.continuation, accountId: "account-1" },
    { fetchImpl: fake.fetchImpl, releases: { latest: async () => fakeRelease() }, now: () => NOW + 601_000 },
  );
  assertEqual([late.status, ((await late.json()) as { error: string }).error], [400, "continuation_invalid"], "expired blob");
});

test("plan and lookup refuse an account the grant does not cover", async () => {
  const fake = fakeCloudflare();
  const { body } = await exchange(fake.fetchImpl);
  for (const path of ["/provision/v1/plan", "/provision/v1/lookup"]) {
    const response = await post(path, { continuation: body.continuation, accountId: "account-other" }, { fetchImpl: fake.fetchImpl });
    assertEqual([response.status, ((await response.json()) as { error: string }).error], [403, "account_not_authorized"], `${path} refuses a foreign account`);
  }
});

test("lookup finds the runtime URL, and returns null when the account has no runtime", async () => {
  const fake = fakeCloudflare();
  const { body } = await exchange(fake.fetchImpl);
  const empty = await post("/provision/v1/lookup", { continuation: body.continuation, accountId: "account-1" }, { fetchImpl: fake.fetchImpl });
  assertEqual(await empty.json(), { runtimeUrl: null }, "no runtime yet");

  const installed = fakeCloudflare(installedAccount("installation-1"));
  const found = await exchange(installed.fetchImpl);
  const response = await post("/provision/v1/lookup", { continuation: found.body.continuation, accountId: "account-1" }, { fetchImpl: installed.fetchImpl });
  assertEqual(await response.json(), { runtimeUrl: "https://flarepunk-runtime.example.workers.dev" }, "runtime URL");
});

test("plan returns the contract shape and apply streams NDJSON", async () => {
  const fake = fakeCloudflare();
  const { body } = await exchange(fake.fetchImpl);
  const plan = await post("/provision/v1/plan", { continuation: body.continuation, accountId: "account-1" }, { fetchImpl: fake.fetchImpl });
  assertEqual(plan.headers.get("cache-control"), "no-store", "not cached");
  const planned = (await plan.json()) as Record<string, unknown>;
  assertEqual(Object.keys(planned).sort(), ["accountId", "installed", "release", "resources", "runtimeUrl"], "plan shape");
  assertEqual((planned.resources as { kind: string }[]).map((resource) => resource.kind), ["d1", "kv", "runtime", "mcp"], "resource kinds");

  const applied = await post("/provision/v1/apply", { continuation: body.continuation, accountId: "account-1", adopt: [] }, { fetchImpl: fake.fetchImpl });
  assertEqual(applied.headers.get("content-type"), "application/x-ndjson", "ndjson stream");
  const lines = (await applied.text()).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  assertEqual(lines[lines.length - 1]?.done, true, "final line is the handover");
});

test("no route reads or writes env.DB", async () => {
  // env.DB is a proxy that throws on any access; reaching it would surface as request_failed.
  const fake = fakeCloudflare();
  const { response, body } = await exchange(fake.fetchImpl);
  assertEqual(response.status, 200, "exchange never touches the cloud database");
  for (const [path, payload] of [
    ["/provision/v1/plan", { continuation: body.continuation, accountId: "account-1" }],
    ["/provision/v1/lookup", { continuation: body.continuation, accountId: "account-1" }],
    ["/provision/v1/apply", { continuation: body.continuation, accountId: "account-1", adopt: [] }],
  ] as [string, unknown][]) {
    const result = await post(path, payload, { fetchImpl: fake.fetchImpl });
    assert(result.status === 200, `${path} status ${result.status}`);
  }
});

test("the provision routes are in the cloud allowlist, and only as POST", async () => {
  for (const path of ["/provision/v1/exchange", "/provision/v1/plan", "/provision/v1/apply", "/provision/v1/lookup"]) {
    assert(isCloudRoute("POST", path), `${path} routed`);
    assert(!isCloudRoute("GET", path), `${path} is not a GET`);
  }
});

test("the provision CORS policy is the dashboard origin only, with no credentials", async () => {
  const allowed = provisionCors(new Request(`${ORIGIN}/provision/v1/plan`, { headers: { origin: "http://localhost:5173" } }), Response.json({ ok: true }), "http://localhost:5173");
  assertEqual(allowed.headers.get("access-control-allow-origin"), "http://localhost:5173", "exact origin echoed");
  assertEqual(allowed.headers.get("access-control-allow-credentials"), null, "no credentials: the provisioner never sets a cookie");
  assertEqual(allowed.headers.get("access-control-allow-methods"), "POST, OPTIONS", "POST only");
  assertEqual(allowed.headers.get("access-control-allow-headers"), "content-type", "no authorization header needed");

  const foreign = provisionCors(new Request(`${ORIGIN}/provision/v1/plan`, { headers: { origin: "https://evil.example.test" } }), Response.json({ ok: true }), "http://localhost:5173");
  assertEqual(foreign.headers.get("access-control-allow-origin"), null, "another origin gets nothing");
  const anonymous = provisionCors(new Request(`${ORIGIN}/provision/v1/plan`), Response.json({ ok: true }), "http://localhost:5173");
  assertEqual(anonymous.headers.get("access-control-allow-origin"), null, "no origin header, no CORS");
});

test("the release source verifies the signature, the bundle hashes and the manifest shape", async () => {
  const release = await fakeRelease();
  const { served, keys, fetchImpl } = await fakeReleaseServer(release);
  const source = httpReleaseSource(fetchImpl, FAKE_RELEASE_ORIGIN, keys);
  const latest = await source.latest();
  assertEqual(latest.manifest.version, "1.2.3", "manifest version");
  assertEqual(new Uint8Array(latest.runtime).length, new Uint8Array(release.runtime).length, "runtime bytes");

  // A swapped bundle fails the hash check instead of being uploaded.
  served.set(release.manifest.mcp.url, new TextEncoder().encode("tampered").buffer as ArrayBuffer);
  let code = "";
  try {
    await source.latest();
  } catch (error) {
    code = error instanceof Error ? error.message : "unknown";
  }
  assertEqual(code, "release_bundle_mismatch", "tampered bundle rejected");

  // And a manifest without the required fields is rejected before any download.
  const broken = httpReleaseSource((async () => Response.json({ version: "1.2.3" })) as unknown as Parameters<typeof httpReleaseSource>[0], "https://releases.example.test");
  let shapeCode = "";
  try {
    await broken.latest();
  } catch (error) {
    shapeCode = error instanceof Error ? error.message : "unknown";
  }
  assertEqual(shapeCode, "release_manifest_invalid", "manifest shape checked");
});

test("an unreadable listing is a 502 with its own code, not a plan full of missing resources", async () => {
  const fake = fakeCloudflare({ scriptsPaging: "endless" });
  const { body } = await exchange(fake.fetchImpl);
  const response = await post("/provision/v1/plan", { continuation: body.continuation, accountId: "account-1" }, { fetchImpl: fake.fetchImpl });
  assertEqual([response.status, ((await response.json()) as { error: string }).error], [502, "resource_list_incomplete"], "plan refuses to guess");
});

for (const [name, fn] of cases) {
  await fn();
  console.log(`ok - ${name}`);
}
console.log("provisioner http tests passed");
