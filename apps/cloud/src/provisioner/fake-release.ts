// Test double for RELEASES_ORIGIN: two tiny bundles, a manifest whose sha256s match them, and an Ed25519 signature over
// the manifest made with a keypair generated per call. Tests that need the real release source use fakeReleaseServer and
// pass its `keys`; tests that only need a `Release` value use fakeRelease.
import { canonicalManifest, type SignedManifest } from "@flarepunk/core";
import { sha256Hex } from "./crypto.ts";
import { httpReleaseSource } from "./release.ts";
import type { FetchLike, Release, ReleaseManifest, ReleaseSource } from "./types.ts";

export const FAKE_RELEASE_ORIGIN = "https://releases.example.test";

export async function fakeRelease(version = "1.2.3"): Promise<Release> {
  const runtime = await bytes("export default { fetch() {} } // flarepunk-runtime");
  const mcp = await bytes("export default { fetch() {} } // flarepunk-mcp");
  const manifest: ReleaseManifest = {
    version,
    schema: 1,
    minDashboard: "0.1.0",
    breaking: false,
    runtime: { url: `${FAKE_RELEASE_ORIGIN}/v${version}/runtime/index.js`, sha256: await sha256Hex(runtime) },
    mcp: { url: `${FAKE_RELEASE_ORIGIN}/v${version}/mcp/index.js`, sha256: await sha256Hex(mcp) },
    migrations: [{ version: 1, name: "0001_init.sql", checksum: await sha256Hex(await bytes("CREATE TABLE projects (id TEXT PRIMARY KEY);")) }],
    publishedAt: "2026-12-09T12:00:00.000Z",
  };
  return { manifest, runtime, mcp };
}

/** Sign a manifest with a fresh keypair. `keys` is what a verifier needs to trust it. */
export async function signRelease(manifest: ReleaseManifest, keyId = "test-release-key"): Promise<{ signed: SignedManifest; keys: Record<string, string> }> {
  // Ed25519 is an asymmetric algorithm, so generateKey returns a keypair; the workers-types overload still widens the
  // result to `CryptoKey | CryptoKeyPair`.
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const signature = await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(canonicalManifest(manifest)));
  const publicKey = (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer;
  return { signed: { manifest, signature: base64(new Uint8Array(signature)), keyId }, keys: { [keyId]: base64(new Uint8Array(publicKey)) } };
}

/**
 * An in-memory RELEASES_ORIGIN for one fake release. `served` is keyed by URL so a test can swap the manifest or a
 * bundle and watch the release source refuse it.
 */
export async function fakeReleaseServer(release: Release): Promise<{ served: Map<string, string | ArrayBuffer>; keys: Record<string, string>; fetchImpl: FetchLike }> {
  const { signed, keys } = await signRelease(release.manifest);
  const served = new Map<string, string | ArrayBuffer>([
    [`${FAKE_RELEASE_ORIGIN}/manifest.json`, JSON.stringify(signed)],
    [release.manifest.runtime.url, release.runtime],
    [release.manifest.mcp.url, release.mcp],
  ]);
  const fetchImpl: FetchLike = async (input) => {
    const body = served.get(input);
    if (body === undefined) return new Response("not found", { status: 404 });
    return new Response(body);
  };
  return { served, keys, fetchImpl };
}

/** The real release source (signature + bundle checks included) over the in-memory origin. */
export async function fakeReleaseSource(release: Release): Promise<ReleaseSource> {
  const { fetchImpl, keys } = await fakeReleaseServer(release);
  return httpReleaseSource(fetchImpl, FAKE_RELEASE_ORIGIN, keys);
}

async function bytes(text: string): Promise<ArrayBuffer> {
  const encoded = new TextEncoder().encode(text);
  return encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength) as ArrayBuffer;
}

function base64(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary);
}
