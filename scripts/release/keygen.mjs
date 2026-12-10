#!/usr/bin/env node
// Make an Ed25519 release key for local development. The private key is written to a gitignored file and the public key
// is printed; the private key is never printed. Production uses the same key material, generated once, stored only in the
// GitHub Actions secret RELEASE_SIGNING_KEY (docs/releases.md).
//
//   node scripts/release/keygen.mjs --key-id local-dev
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs, repoRoot, run } from "./lib.mjs";

const DEFAULT_KEY_PATH = "scripts/.release-signing-key";

run(async () => {
  const flags = parseArgs(process.argv.slice(2));
  const keyId = typeof flags["key-id"] === "string" ? flags["key-id"] : "local-dev";
  const custom = typeof flags.out === "string";
  const keyPath = custom ? String(flags.out) : join(repoRoot, DEFAULT_KEY_PATH);
  if (existsSync(keyPath) && flags.force !== true) {
    throw new Error(`release_key_exists: ${keyPath} already exists; pass --force to replace it (the old key's releases become unverifiable)`);
  }

  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64");
  writeFileSync(keyPath, `${pkcs8}\n`, { mode: 0o600 });
  chmodSync(keyPath, 0o600);

  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64");
  console.log(`wrote ${keyPath} (mode 0600${custom ? "" : ", gitignored"})`);
  console.log(`never commit or share this file; it is the private half of every release signed with ${keyId}`);
  console.log(`\nload it for signing:\n  export RELEASE_SIGNING_KEY="$(cat ${keyPath})"`);
  console.log(`\ntrust its public half in packages/core/src/release.ts (RELEASE_PUBLIC_KEYS):\n  "${keyId}": "${publicKey}",`);
});
