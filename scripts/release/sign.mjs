#!/usr/bin/env node
// Sign the manifest that build.mjs wrote. The Ed25519 private key is read from RELEASE_SIGNING_KEY only (base64 PKCS8),
// which is a CI secret; it is never written to disk, printed, or put in the output. The signature covers the canonical
// manifest form from packages/core/src/release.ts, so the runtime and the provisioner verify exactly what was signed.
//
//   RELEASE_SIGNING_KEY=... node scripts/release/sign.mjs --key-id release-1
//   RELEASE_SIGNING_KEY=... node scripts/release/sign.mjs --key-id release-1 --in dist/release/manifest.unsigned.json --out dist/release/manifest.json
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { loadReleaseModule, parseArgs, repoRoot, run } from "./lib.mjs";

run(async () => {
  const flags = parseArgs(process.argv.slice(2));
  const keyId = typeof flags["key-id"] === "string" ? flags["key-id"] : "";
  if (!keyId) throw new Error("release_key_id_missing: pass --key-id <keyId> (the entry in RELEASE_PUBLIC_KEYS that this key belongs to)");
  const input = resolve(repoRoot, String(flags.in ?? "dist/release/manifest.unsigned.json"));
  const output = resolve(repoRoot, String(flags.out ?? join(dirname(input), "manifest.json")));

  const encodedKey = process.env.RELEASE_SIGNING_KEY?.trim() ?? "";
  if (!encodedKey) throw new Error("release_signing_key_missing: set RELEASE_SIGNING_KEY to the base64 PKCS8 Ed25519 private key");
  // Extractable so the public half can be derived from the same key material; only the public half is ever printed.
  const privateKey = await crypto.subtle
    .importKey("pkcs8", Buffer.from(encodedKey, "base64"), { name: "Ed25519" }, true, ["sign"])
    .catch(() => null);
  if (!privateKey) throw new Error("release_signing_key_invalid: RELEASE_SIGNING_KEY is not a base64 PKCS8 Ed25519 private key");

  const manifest = JSON.parse(readFileSync(input, "utf8"));
  const { RELEASE_PUBLIC_KEYS, canonicalManifest, verifyReleaseManifest } = await loadReleaseModule();
  const signature = Buffer.from(await crypto.subtle.sign({ name: "Ed25519" }, privateKey, new TextEncoder().encode(canonicalManifest(manifest)))).toString("base64");
  const signed = { manifest, signature, keyId };

  // Self-check with the same function the runtime and the provisioner call, using the public half of this very key.
  const jwk = await crypto.subtle.exportKey("jwk", privateKey);
  const publicKey = Buffer.from(String(jwk.x), "base64url").toString("base64");
  await verifyReleaseManifest(signed, { [keyId]: publicKey }).catch(() => {
    throw new Error("release_signature_invalid: the signature does not verify against the key that made it");
  });

  // Publishing a manifest no runtime can verify is the one failure worth stopping for, so check before writing.
  const trusted = RELEASE_PUBLIC_KEYS[keyId];
  if (trusted !== undefined && trusted !== publicKey) {
    throw new Error(`release_public_key_mismatch: RELEASE_PUBLIC_KEYS["${keyId}"] does not match the key that signed; do not publish this release`);
  }

  writeFileSync(output, `${JSON.stringify(signed, null, 2)}\n`);
  console.log(`signed ${manifest.version} (schema ${manifest.schema}) with keyId ${keyId}`);
  console.log(`public key ${publicKey}`);
  console.log(`signed manifest: ${output}`);
  if (trusted === undefined) {
    console.warn(`warning: ${keyId} is not in RELEASE_PUBLIC_KEYS (packages/core/src/release.ts); every runtime and provisioner refuses this release until it is`);
  }
});
