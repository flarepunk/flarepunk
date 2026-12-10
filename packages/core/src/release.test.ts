// The shared release-manifest contract: a manifest is trusted only when its Ed25519 signature verifies against a key
// the caller trusts, over a canonical form that does not depend on key order. The tests generate their own keypair and
// pass `keys` explicitly, so nothing here depends on the production key shipped in RELEASE_PUBLIC_KEYS.
import { RELEASE_PUBLIC_KEYS, canonicalManifest, compareVersions, verifyReleaseManifest, type ReleaseManifest, type SignedManifest } from "./release.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const CHECKSUM = "a".repeat(64);

function manifest(overrides: Partial<ReleaseManifest> = {}): ReleaseManifest {
  return {
    version: "1.2.3",
    schema: 4,
    minDashboard: "0.1.0",
    breaking: false,
    runtime: { url: "v1.2.3/runtime/index.js", sha256: CHECKSUM },
    mcp: { url: "v1.2.3/mcp/index.js", sha256: CHECKSUM },
    migrations: [{ version: 1, name: "0001_init.sql", checksum: CHECKSUM }],
    publishedAt: "2026-12-09T12:00:00.000Z",
    ...overrides,
  };
}

// packages/core compiles with lib ES2022 only, so the two host globals these tests log and encode with are declared
// here (both exist in the Node runner that executes this file).
declare const console: { log(...values: unknown[]): void };
declare const btoa: (value: string) => string;

// And the WebCrypto surface.
type SubtleLike = {
  generateKey(algorithm: { name: "Ed25519" }, extractable: boolean, keyUsages: string[]): Promise<{ privateKey: object; publicKey: object }>;
  exportKey(format: "raw", key: object): Promise<ArrayBuffer>;
  sign(algorithm: { name: "Ed25519" }, key: object, data: Uint8Array): Promise<ArrayBuffer>;
};
const subtle = (globalThis as unknown as { crypto: { subtle: SubtleLike } }).crypto.subtle;
const Encoder = (globalThis as unknown as { TextEncoder: new () => { encode(input: string): Uint8Array } }).TextEncoder;

function base64(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function newKey(): Promise<{ privateKey: object; publicKey: string }> {
  const pair = await subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  return { privateKey: pair.privateKey, publicKey: base64(await subtle.exportKey("raw", pair.publicKey)) };
}

async function sign(privateKey: object, value: ReleaseManifest, keyId: string): Promise<SignedManifest> {
  const signature = await subtle.sign({ name: "Ed25519" }, privateKey, new Encoder().encode(canonicalManifest(value)));
  return { manifest: value, signature: base64(signature), keyId };
}

async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "no_error";
  } catch (error) {
    return error instanceof Error ? error.message : "unknown_error";
  }
}

const cases: [string, () => Promise<void>][] = [];
const test = (name: string, fn: () => Promise<void>) => void cases.push([name, fn]);

test("a manifest signed by a trusted key verifies and comes back whole", async () => {
  const key = await newKey();
  const signed = await sign(key.privateKey, manifest(), "release-1");
  const verified = await verifyReleaseManifest(signed, { "release-1": key.publicKey });
  assertEqual(verified, manifest(), "the verified manifest");
  assertEqual(verified.schema, 4, "schema");
  assertEqual(verified.migrations.length, 1, "migrations");
});

test("a tampered field fails the signature", async () => {
  const key = await newKey();
  const signed = await sign(key.privateKey, manifest(), "release-1");
  for (const tampered of [
    { ...signed, manifest: { ...signed.manifest, version: "9.9.9" } },
    { ...signed, manifest: { ...signed.manifest, breaking: true } },
    { ...signed, manifest: { ...signed.manifest, runtime: { ...signed.manifest.runtime, sha256: "b".repeat(64) } } },
    { ...signed, manifest: { ...signed.manifest, migrations: [] } },
  ]) {
    assertEqual(await codeOf(() => verifyReleaseManifest(tampered, { "release-1": key.publicKey })), "release_signature_invalid", `tampered ${JSON.stringify(tampered.manifest).slice(0, 40)}`);
  }
});

test("an unknown keyId is a signature failure, and inherited object keys never count", async () => {
  const key = await newKey();
  const signed = await sign(key.privateKey, manifest(), "release-1");
  assertEqual(await codeOf(() => verifyReleaseManifest(signed, { "release-2": key.publicKey })), "release_signature_invalid", "another keyId");
  assertEqual(await codeOf(() => verifyReleaseManifest(signed, {})), "release_signature_invalid", "empty key map");
  for (const inherited of ["constructor", "__proto__", "toString"]) {
    const forged: SignedManifest = { ...signed, keyId: inherited };
    assertEqual(await codeOf(() => verifyReleaseManifest(forged, { "release-1": key.publicKey })), "release_signature_invalid", `keyId ${inherited}`);
  }
});

test("the shipped key map trusts only the production key", async () => {
  const key = await newKey();
  assertEqual(Object.keys(RELEASE_PUBLIC_KEYS), ["prod-2026-12"], "exactly one trusted key id");
  // A key generated here is never the production key, so a manifest it signs is refused by the default map.
  const signed = await sign(key.privateKey, manifest(), "prod-2026-12");
  assertEqual(await codeOf(() => verifyReleaseManifest(signed)), "release_signature_invalid", "default keys refuse a foreign signature");
});

test("a malformed signed envelope or manifest is invalid, not merely unverified", async () => {
  const key = await newKey();
  const signed = await sign(key.privateKey, manifest(), "release-1");
  const keys = { "release-1": key.publicKey };
  assertEqual(await codeOf(() => verifyReleaseManifest(null, keys)), "release_manifest_invalid", "null");
  assertEqual(await codeOf(() => verifyReleaseManifest("manifest.json", keys)), "release_manifest_invalid", "string");
  assertEqual(await codeOf(() => verifyReleaseManifest({ ...signed, signature: "" }, keys)), "release_manifest_invalid", "no signature");
  assertEqual(await codeOf(() => verifyReleaseManifest({ ...signed, keyId: "" }, keys)), "release_manifest_invalid", "no keyId");
  assertEqual(await codeOf(() => verifyReleaseManifest({ manifest: signed.manifest }, keys)), "release_manifest_invalid", "unsigned");
  for (const broken of [
    { ...manifest(), version: "1.2" },
    { ...manifest(), schema: 4.5 },
    { ...manifest(), minDashboard: "latest" },
    { ...manifest(), breaking: "no" },
    { ...manifest(), runtime: { url: "", sha256: CHECKSUM } },
    { ...manifest(), mcp: { url: "v1.2.3/mcp/index.js", sha256: "not-a-hash" } },
    { ...manifest(), migrations: [{ version: 1, name: "0001_init.sql", checksum: "short" }] },
    { ...manifest(), nextKeys: ["not-base64!"] },
    { ...manifest(), nextKeys: ["AAAA"] },
  ]) {
    const envelope = await sign(key.privateKey, broken as ReleaseManifest, "release-1");
    assertEqual(await codeOf(() => verifyReleaseManifest(envelope, keys)), "release_manifest_invalid", `manifest ${JSON.stringify(broken).slice(0, 60)}`);
  }
});

test("the canonical form does not depend on key order", async () => {
  const key = await newKey();
  const ordered = manifest();
  // Same content, keys written in a different order at every depth.
  const reordered: ReleaseManifest = {
    publishedAt: ordered.publishedAt,
    migrations: [{ checksum: CHECKSUM, name: "0001_init.sql", version: 1 }],
    mcp: { sha256: ordered.mcp.sha256, url: ordered.mcp.url },
    runtime: { sha256: ordered.runtime.sha256, url: ordered.runtime.url },
    breaking: ordered.breaking,
    minDashboard: ordered.minDashboard,
    schema: ordered.schema,
    version: ordered.version,
  };
  assertEqual(canonicalManifest(ordered), canonicalManifest(reordered), "same canonical JSON");
  assert(!canonicalManifest(ordered).includes("\n"), "no whitespace");
  assert(canonicalManifest(ordered).startsWith('{"breaking":'), "keys are sorted");

  const signed = await sign(key.privateKey, ordered, "release-1");
  const verified = await verifyReleaseManifest({ ...signed, manifest: reordered }, { "release-1": key.publicKey });
  assertEqual(verified.version, "1.2.3", "a reordered manifest still verifies");
});

test("nextKeys only count when the manifest carrying them verified", async () => {
  const current = await newKey();
  const next = await newKey();
  const rotated = manifest({ nextKeys: [next.publicKey] });

  const signed = await sign(current.privateKey, rotated, "release-1");
  const verified = await verifyReleaseManifest(signed, { "release-1": current.publicKey });
  assertEqual(verified.nextKeys, [next.publicKey], "the verified manifest names the next key");

  // From the next release on, the runtime trusts the old key and the new one; a manifest signed by the new key verifies.
  const trusted = { "release-1": current.publicKey, "release-2": next.publicKey };
  const byNext = await sign(next.privateKey, manifest({ version: "1.3.0" }), "release-2");
  assertEqual((await verifyReleaseManifest(byNext, trusted)).version, "1.3.0", "the rotated key is trusted");

  // An untrusted key cannot add keys: its nextKeys never reach the trusted set.
  const attacker = await newKey();
  const forged = await sign(attacker.privateKey, manifest({ nextKeys: [attacker.publicKey] }), "release-2");
  assertEqual(await codeOf(() => verifyReleaseManifest(forged, trusted)), "release_signature_invalid", "a forged rotation is refused");
});

test("compareVersions orders numerically, not lexicographically", async () => {
  assertEqual(compareVersions("1.2.3", "1.2.3"), 0, "equal");
  assertEqual(compareVersions("1.2.3", "1.2.4"), -1, "patch");
  assertEqual(compareVersions("1.3.0", "1.2.9"), 1, "minor");
  assertEqual(compareVersions("2.0.0", "1.99.99"), 1, "major");
  assertEqual(compareVersions("10.0.0", "9.0.0"), 1, "numeric");
  assertEqual(compareVersions("0.0.1", "0.0.0"), 1, "the first release is newer than nothing");
  assertEqual(await codeOf(async () => compareVersions("1.2", "1.2.3")), "release_manifest_invalid", "not semver");
  assertEqual(await codeOf(async () => compareVersions("1.2.3", "")), "release_manifest_invalid", "empty");
});

for (const [name, fn] of cases) {
  await fn();
  console.log(`ok - ${name}`);
}
console.log("core release tests passed");
