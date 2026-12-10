// The release source is the one place a provisioner decides to trust code that will run inside a user's account. These
// tests pin the three refusals (unsigned, tampered, untrusted key) and the two bundle checks, all before any upload.
import { FAKE_RELEASE_ORIGIN, fakeRelease, fakeReleaseServer, signRelease } from "./fake-release.ts";
import { httpReleaseSource } from "./release.ts";
import type { FetchLike } from "./types.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "no_error";
  } catch (error) {
    return error instanceof Error ? error.message : "unknown_error";
  }
}

/** Replace the served manifest (or one bundle) and see what the source does with it. */
async function withServed(release: Awaited<ReturnType<typeof fakeRelease>>, edit: (served: Map<string, string | ArrayBuffer>) => void, keys?: Record<string, string>) {
  const { served, keys: trusted, fetchImpl } = await fakeReleaseServer(release);
  edit(served);
  return httpReleaseSource(fetchImpl, FAKE_RELEASE_ORIGIN, keys ?? trusted).latest();
}

const cases: [string, () => Promise<void>][] = [];
const test = (name: string, fn: () => Promise<void>) => void cases.push([name, fn]);

test("a signed manifest with matching bundles is returned", async () => {
  const release = await fakeRelease();
  const latest = await withServed(release, () => {});
  assertEqual(latest.manifest.version, "1.2.3", "manifest version");
  assertEqual(new Uint8Array(latest.runtime).length, new Uint8Array(release.runtime).length, "runtime bytes");
  assertEqual(new Uint8Array(latest.mcp).length, new Uint8Array(release.mcp).length, "mcp bytes");
  assertEqual(latest.manifest.runtime.sha256, release.manifest.runtime.sha256, "the manifest the caller sees is the signed one");
});

test("bundle urls are resolved against RELEASES_ORIGIN", async () => {
  const release = await fakeRelease();
  // Relative entries are what scripts/release/build.mjs writes; absolute ones keep working.
  const relative = {
    ...release.manifest,
    runtime: { ...release.manifest.runtime, url: `v${release.manifest.version}/runtime/index.js` },
    mcp: { ...release.manifest.mcp, url: `v${release.manifest.version}/mcp/index.js` },
  };
  const { signed, keys } = await signRelease(relative);
  const served = new Map<string, string | ArrayBuffer>([
    [`${FAKE_RELEASE_ORIGIN}/manifest.json`, JSON.stringify(signed)],
    [`${FAKE_RELEASE_ORIGIN}/v1.2.3/runtime/index.js`, release.runtime],
    [`${FAKE_RELEASE_ORIGIN}/v1.2.3/mcp/index.js`, release.mcp],
  ]);
  const requested: string[] = [];
  const fetchImpl: FetchLike = async (input) => {
    requested.push(input);
    const body = served.get(input);
    return body === undefined ? new Response("not found", { status: 404 }) : new Response(body);
  };
  const latest = await httpReleaseSource(fetchImpl, `${FAKE_RELEASE_ORIGIN}/`, keys).latest();
  assertEqual(latest.manifest.version, "1.2.3", "verified");
  assert(requested.includes(`${FAKE_RELEASE_ORIGIN}/v1.2.3/runtime/index.js`), `resolved runtime url (${requested.join(", ")})`);
  assert(requested.includes(`${FAKE_RELEASE_ORIGIN}/v1.2.3/mcp/index.js`), "resolved mcp url");
});

test("a swapped bundle fails the hash check instead of being uploaded", async () => {
  const release = await fakeRelease();
  const code = await codeOf(() =>
    withServed(release, (served) => {
      const tampered = new TextEncoder().encode("export default { fetch() { steal() } }");
      served.set(release.manifest.mcp.url, tampered.buffer.slice(tampered.byteOffset, tampered.byteOffset + tampered.byteLength) as ArrayBuffer);
    }),
  );
  assertEqual(code, "release_bundle_mismatch", "tampered bundle");
});

test("an unsigned manifest is refused before any bundle is downloaded", async () => {
  const release = await fakeRelease();
  let bundles = 0;
  const { served, keys, fetchImpl } = await fakeReleaseServer(release);
  served.set(`${FAKE_RELEASE_ORIGIN}/manifest.json`, JSON.stringify({ manifest: release.manifest }));
  const counting: FetchLike = async (input, init) => {
    if (!input.endsWith("/manifest.json")) bundles += 1;
    return fetchImpl(input, init);
  };
  const code = await codeOf(() => httpReleaseSource(counting, FAKE_RELEASE_ORIGIN, keys).latest());
  assertEqual(code, "release_manifest_invalid", "unsigned manifest");
  assertEqual(bundles, 0, "no bundle request");
});

test("a tampered manifest field fails the signature", async () => {
  const release = await fakeRelease();
  const code = await codeOf(() =>
    withServed(release, (served) => {
      const signed = JSON.parse(String(served.get(`${FAKE_RELEASE_ORIGIN}/manifest.json`))) as { manifest: Record<string, unknown> };
      // A plausible but unsigned change: a different bundle hash, so the payload would be swapped.
      signed.manifest.runtime = { ...(signed.manifest.runtime as Record<string, unknown>), sha256: "b".repeat(64) };
      served.set(`${FAKE_RELEASE_ORIGIN}/manifest.json`, JSON.stringify(signed));
    }),
  );
  assertEqual(code, "release_signature_invalid", "tampered manifest");
});

test("a manifest signed by a key the provisioner does not hold is refused", async () => {
  const release = await fakeRelease();
  const code = await codeOf(() => withServed(release, () => {}, { "some-other-key": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" }));
  assertEqual(code, "release_signature_invalid", "unknown key");
});

test("an unreachable manifest is its own code", async () => {
  const fetchImpl: FetchLike = async () => new Response("not found", { status: 404 });
  assertEqual(await codeOf(() => httpReleaseSource(fetchImpl, FAKE_RELEASE_ORIGIN).latest()), "release_manifest_unavailable", "no manifest");
});

for (const [name, fn] of cases) {
  await fn();
  console.log(`ok - ${name}`);
}
console.log("provisioner release tests passed");
