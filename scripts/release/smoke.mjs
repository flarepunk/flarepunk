#!/usr/bin/env node
// Smoke check for the release build: it bundles both Workers with `wrangler deploy --dry-run` — the same esbuild pass a
// real deploy runs — and asserts the manifest names a runtime bundle AND an MCP bundle with a sha256 each. No network, no
// Cloudflare account. `node scripts/test.mjs` does not run it, because it spawns wrangler for two apps; CI runs it before
// a release, and a maintainer runs it after touching either Worker:
//
//   node scripts/release/smoke.mjs
//
// A sandbox without a working wrangler fails with `release_smoke_failed` and the last lines of the bundler's output: that
// is a real failure to report, never something to fake.
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { repoRoot, run } from "./lib.mjs";

const OUT = "dist/release-smoke";
const SHA256 = /^[0-9a-f]{64}$/;

run(async () => {
  const outDir = join(repoRoot, OUT);
  rmSync(outDir, { recursive: true, force: true });
  try {
    const result = spawnSync(
      process.execPath,
      [
        "scripts/release/build.mjs",
        "--version",
        "0.0.1",
        "--published-at",
        "1970-01-01T00:00:00.000Z",
        "--out",
        OUT,
      ],
      { cwd: repoRoot, encoding: "utf8" },
    );
    if (result.status !== 0) {
      const detail = (result.stderr || result.stdout || `exit ${result.status}`).trim().split("\n").slice(-6).join("\n");
      throw new Error(`release_smoke_failed: the dry build did not finish (wrangler must work offline)\n${detail}`);
    }
    const manifest = JSON.parse(readFileSync(join(outDir, "manifest.unsigned.json"), "utf8"));
    for (const name of ["runtime", "mcp"]) {
      const bundle = manifest[name];
      if (!bundle || !SHA256.test(String(bundle.sha256)) || bundle.url !== `v${manifest.version}/${name}/index.js`) {
        throw new Error(`release_smoke_failed: the manifest has no usable ${name} bundle`);
      }
    }
    if (!Array.isArray(manifest.migrations) || manifest.migrations.length === 0) {
      throw new Error("release_smoke_failed: the manifest lists no runtime migrations");
    }
    console.log(
      `ok - dry release build: runtime ${manifest.runtime.sha256.slice(0, 12)}, mcp ${manifest.mcp.sha256.slice(0, 12)}, ` +
        `schema ${manifest.schema}, ${manifest.migrations.length} migrations`,
    );
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});
