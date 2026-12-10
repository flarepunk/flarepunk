// Signed release manifests. One pure module shared by three callers: the release tooling (Node), the stateless
// provisioner and the runtime Worker that updates itself. It uses WebCrypto only, so it runs in Workers and in Node
// without a dependency.
//
// A manifest is trusted only after its Ed25519 signature verifies against a key in RELEASE_PUBLIC_KEYS, or against a
// key that an earlier verified manifest added through `nextKeys` (key rotation). The signature covers the canonical
// JSON form, so the published manifest can be pretty-printed and the bundles it names are pinned by sha256.

export type ReleaseManifest = {
  /** semver "X.Y.Z" */
  version: string;
  /** the highest runtime migration version in this release */
  schema: number;
  /** semver; the oldest dashboard build contract this runtime serves */
  minDashboard: string;
  /** true when this release needs the dashboard to block writes until it has updated */
  breaking: boolean;
  /** url relative to RELEASES_ORIGIN */
  runtime: { url: string; sha256: string };
  mcp: { url: string; sha256: string };
  migrations: { version: number; name: string; checksum: string }[];
  publishedAt: string;
  /** Key rotation: base64 raw Ed25519 public keys trusted from the next release on. */
  nextKeys?: string[];
};

export type SignedManifest = { manifest: ReleaseManifest; signature: string /* base64 */; keyId: string };

/**
 * keyId -> base64 raw Ed25519 public key. A manifest naming any other keyId is refused, so whoever controls
 * releases.flarepunk.com cannot push code into a user's account.
 */
export const RELEASE_PUBLIC_KEYS: Record<string, string> = {
  // The production release key. Its private half exists only in the GitHub secret RELEASE_SIGNING_KEY and in the
  // operator's offline backup, never in a working copy (docs/releases.md). Replacing this entry is a release of its own:
  // a runtime verifies only the keys its own build carries.
  "prod-2026-12": "cueebsDSD/msJzYubEyxxBHnVf5JPaCfm0bd6sP7AT8=",
};

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Stable JSON for signing: object keys sorted at every depth, no whitespace, arrays in order. A signature made over
 * this form verifies no matter how the manifest was formatted on the way in.
 */
export function canonicalManifest(manifest: ReleaseManifest): string {
  return canonicalJson(manifest);
}

/** Numeric ordering of "X.Y.Z" versions: -1, 0 or 1. Anything else is not a version this module trusts. */
export function compareVersions(a: string, b: string): number {
  const left = SEMVER.exec(a);
  const right = SEMVER.exec(b);
  if (!left || !right) throw new Error("release_manifest_invalid");
  for (let part = 1; part <= 3; part += 1) {
    const difference = Number(left[part]) - Number(right[part]);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * Verify a `SignedManifest` (the shape served at RELEASES_ORIGIN/manifest.json) and return its manifest.
 * Throws "release_manifest_invalid" when the shape is wrong and "release_signature_invalid" when the key is unknown,
 * malformed, or the signature does not cover the manifest.
 */
export async function verifyReleaseManifest(signed: unknown, keys: Record<string, string> = RELEASE_PUBLIC_KEYS): Promise<ReleaseManifest> {
  const candidate = signed as Partial<SignedManifest> | null;
  if (!candidate || typeof candidate !== "object") throw new Error("release_manifest_invalid");
  const manifest = readManifest(candidate.manifest);
  if (typeof candidate.keyId !== "string" || !candidate.keyId) throw new Error("release_manifest_invalid");
  if (typeof candidate.signature !== "string" || !candidate.signature) throw new Error("release_manifest_invalid");

  // A keyId that is not in the trusted map is a signature failure, not a malformed manifest: the manifest may be
  // perfectly well formed and simply signed by someone we do not trust. `typeof` also keeps inherited object
  // properties ("constructor", "__proto__") from ever counting as a key.
  const encodedKey = keys[candidate.keyId];
  if (typeof encodedKey !== "string") throw new Error("release_signature_invalid");

  const key = await importRawEd25519(encodedKey);
  const signature = base64Bytes(candidate.signature);
  if (!key || !signature) throw new Error("release_signature_invalid");
  const verified = await subtle()
    .verify({ name: "Ed25519" }, key, signature, utf8(canonicalManifest(manifest)))
    .catch(() => false);
  if (!verified) throw new Error("release_signature_invalid");
  return manifest;
}

function readManifest(value: unknown): ReleaseManifest {
  const manifest = value as Partial<ReleaseManifest> | null;
  if (!manifest || typeof manifest !== "object") throw new Error("release_manifest_invalid");
  if (typeof manifest.version !== "string" || !SEMVER.test(manifest.version)) throw new Error("release_manifest_invalid");
  if (!Number.isInteger(manifest.schema) || (manifest.schema ?? -1) < 0) throw new Error("release_manifest_invalid");
  if (typeof manifest.minDashboard !== "string" || !SEMVER.test(manifest.minDashboard)) throw new Error("release_manifest_invalid");
  if (typeof manifest.breaking !== "boolean") throw new Error("release_manifest_invalid");
  if (typeof manifest.publishedAt !== "string" || !manifest.publishedAt) throw new Error("release_manifest_invalid");
  if (!isBundle(manifest.runtime) || !isBundle(manifest.mcp)) throw new Error("release_manifest_invalid");
  if (!Array.isArray(manifest.migrations)) throw new Error("release_manifest_invalid");
  for (const migration of manifest.migrations) {
    const entry = migration as Partial<ReleaseManifest["migrations"][number]> | null;
    if (!entry || !Number.isInteger(entry.version) || (entry.version ?? -1) < 0) throw new Error("release_manifest_invalid");
    if (typeof entry.name !== "string" || !entry.name) throw new Error("release_manifest_invalid");
    if (typeof entry.checksum !== "string" || !SHA256_HEX.test(entry.checksum)) throw new Error("release_manifest_invalid");
  }
  if (manifest.nextKeys !== undefined) {
    // Fail closed on a malformed rotation list: a runtime stores these keys, so a junk entry must not be trusted
    // silently. Only a verified manifest's nextKeys ever reach that step.
    if (!Array.isArray(manifest.nextKeys)) throw new Error("release_manifest_invalid");
    for (const next of manifest.nextKeys) {
      const bytes = typeof next === "string" ? base64Bytes(next) : null;
      if (!bytes || bytes.length !== 32) throw new Error("release_manifest_invalid");
    }
  }
  return manifest as ReleaseManifest;
}

function isBundle(entry: unknown): entry is { url: string; sha256: string } {
  const bundle = entry as { url?: unknown; sha256?: unknown } | null;
  return typeof bundle?.url === "string" && bundle.url.length > 0 && typeof bundle.sha256 === "string" && SHA256_HEX.test(bundle.sha256);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  return `{${entries.join(",")}}`;
}

async function importRawEd25519(encodedKey: string): Promise<object | null> {
  const bytes = base64Bytes(encodedKey);
  if (!bytes || bytes.length !== 32) return null;
  return subtle()
    .importKey("raw", bytes, { name: "Ed25519" }, false, ["verify"])
    .catch(() => null);
}

function base64Bytes(value: string): Uint8Array | null {
  if (!value || !BASE64.test(value)) return null;
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return null;
  }
}

// packages/core compiles with lib ES2022 and no DOM or Node types, and this module is the one place that needs the
// three WebCrypto-era globals both runtimes provide. Declaring the small surface used here keeps the package free of
// a Workers-only or Node-only type dependency.
type SubtleLike = {
  importKey(format: "raw", keyData: Uint8Array, algorithm: { name: "Ed25519" }, extractable: boolean, keyUsages: string[]): Promise<object>;
  verify(algorithm: { name: "Ed25519" }, key: object, signature: Uint8Array, data: Uint8Array): Promise<boolean>;
};
type Globals = {
  crypto: { subtle: SubtleLike };
  TextEncoder: new () => { encode(input: string): Uint8Array };
  atob: (value: string) => string;
};

function subtle(): SubtleLike {
  return (globalThis as unknown as Globals).crypto.subtle;
}

function utf8(value: string): Uint8Array {
  const Encoder = (globalThis as unknown as Globals).TextEncoder;
  return new Encoder().encode(value);
}

function atob(value: string): string {
  return (globalThis as unknown as Globals).atob(value);
}
