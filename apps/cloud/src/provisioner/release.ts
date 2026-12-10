// Where the runtime and MCP bundles come from. RELEASES_ORIGIN/manifest.json must be a signed manifest whose Ed25519
// signature verifies against a key the provisioner trusts (RELEASE_PUBLIC_KEYS), and every bundle is hashed against the
// manifest before it is uploaded. A swapped manifest or a swapped bundle stops the deploy instead of shipping code into
// someone's account; both failures happen before the first Cloudflare write.
import { verifyReleaseManifest, type ReleaseManifest } from "@flarepunk/core";
import { sha256Hex } from "./crypto.ts";
import type { FetchLike, Release, ReleaseSource } from "./types.ts";

/** Bundle urls in the manifest are relative to RELEASES_ORIGIN; an absolute url is kept as it is. */
function bundleUrl(base: string, url: string): string {
  return new URL(url, `${base}/`).href;
}

/**
 * RELEASES_ORIGIN/manifest.json plus the two bundles it lists. `keys` overrides the trusted public keys, which tests use
 * to inject a keypair; production passes nothing and gets RELEASE_PUBLIC_KEYS.
 *
 * Throws "release_manifest_unavailable" (no manifest), "release_manifest_invalid" (wrong shape), or
 * "release_signature_invalid" (unknown key, bad signature) before downloading anything.
 */
export function httpReleaseSource(fetchImpl: FetchLike, origin: string, keys?: Record<string, string>): ReleaseSource {
  const base = origin.replace(/\/$/, "");
  return {
    async latest(): Promise<Release> {
      const response = await fetchImpl(`${base}/manifest.json`, { signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error("release_manifest_unavailable");
      const manifest: ReleaseManifest = await verifyReleaseManifest(await response.json().catch(() => null), keys);
      const [runtime, mcp] = await Promise.all([
        bundle(fetchImpl, bundleUrl(base, manifest.runtime.url), manifest.runtime.sha256),
        bundle(fetchImpl, bundleUrl(base, manifest.mcp.url), manifest.mcp.sha256),
      ]);
      return { manifest, runtime, mcp };
    },
  };
}

async function bundle(fetchImpl: FetchLike, url: string, sha256: string): Promise<ArrayBuffer> {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error("release_bundle_unavailable");
  const bytes = await response.arrayBuffer();
  if ((await sha256Hex(bytes)) !== sha256) throw new Error("release_bundle_mismatch");
  return bytes;
}
