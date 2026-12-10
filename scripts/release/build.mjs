#!/usr/bin/env node
// Build a release: bundle every Worker that ships into a user's account, hash the bundles, list the runtime migrations,
// and write the unsigned manifest that sign.mjs signs.
//
// The bundler is `wrangler deploy --dry-run --outdir`, the same esbuild pass a real deploy runs, so the sha256 in the
// manifest is the sha256 of the module the provisioner uploads and the module the runtime re-uploads when it updates
// itself. Nothing here touches a Cloudflare account or the network.
//
//   node scripts/release/build.mjs --version 0.1.0 --out dist/release
//   node scripts/release/build.mjs --version 0.1.0 --dry     # bundle into a temp dir, print the manifest, write nothing
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseArgs, repoRoot, run, sha256Hex } from "./lib.mjs";

/**
 * Every app a release ships, and the manifest field it fills: the runtime and the MCP Worker it fronts. A manifest that
 * names one bundle is not a release, so a missing app refuses the build instead of shipping half of it.
 */
const TARGETS = [
  { name: "runtime", app: "apps/runtime" },
  { name: "mcp", app: "apps/mcp" },
];

const SEMVER = /^\d+\.\d+\.\d+$/;

run(async () => {
  const flags = parseArgs(process.argv.slice(2));
  const version = String(flags.version ?? tagVersion());
  if (!SEMVER.test(version)) {
    throw new Error(`release_version_invalid: "${version}" is not X.Y.Z — pass --version X.Y.Z or tag the commit vX.Y.Z`);
  }
  const minDashboard = String(flags["min-dashboard"] ?? "0.1.0");
  if (!SEMVER.test(minDashboard)) throw new Error(`release_version_invalid: --min-dashboard "${minDashboard}" is not X.Y.Z`);
  const publishedAt = String(flags["published-at"] ?? new Date().toISOString());
  const dry = flags.dry === true;
  const scratch = dry ? join(tmpdir(), `flarepunk-release-${process.pid}`) : null;
  const outDir = scratch ?? join(repoRoot, String(flags.out ?? "dist/release"));
  const breaking = flags.breaking === true;

  const { MIGRATIONS } = await loadMigrations();
  const artifacts = {};
  const missing = [];
  for (const target of TARGETS) {
    if (!existsSync(join(repoRoot, target.app))) {
      missing.push(target.app);
      continue;
    }
    const artifact = bundleApp(target, join(outDir, `v${version}`, target.name));
    artifacts[target.name] = artifact;
    console.log(`bundled ${target.name}: v${version}/${target.name}/${artifact.file} sha256=${artifact.sha256} bytes=${artifact.size}`);
  }

  if (missing.length) {
    throw new Error(`release_target_missing: ${missing.join(", ")} — a release manifest names both bundles`);
  }

  const manifest = {
    version,
    schema: Math.max(...MIGRATIONS.map((migration) => migration.version)),
    minDashboard,
    breaking,
    runtime: { url: `v${version}/runtime/index.js`, sha256: artifacts.runtime.sha256 },
    mcp: { url: `v${version}/mcp/index.js`, sha256: artifacts.mcp.sha256 },
    migrations: MIGRATIONS.map(({ version: migrationVersion, name, checksum }) => ({ version: migrationVersion, name, checksum })),
    publishedAt,
  };

  console.log(JSON.stringify(manifest, null, 2));
  if (scratch) {
    rmSync(scratch, { recursive: true, force: true });
    console.log(`dry run: bundled into ${scratch} and removed; nothing written to dist`);
    return;
  }
  // The unsigned manifest is what sign.mjs reads; `manifest.json` next to it is the signed envelope that gets published.
  const manifestPath = join(outDir, "manifest.unsigned.json");
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`unsigned manifest: ${manifestPath}\nnext: node scripts/release/sign.mjs --key-id <keyId>`);
});

/** The version of the commit being released, from its exact tag (`v0.1.0` -> `0.1.0`). Empty when it has none. */
function tagVersion() {
  const result = spawnSync("git", ["describe", "--tags", "--exact-match", "HEAD"], { cwd: repoRoot, encoding: "utf8" });
  const tag = result.status === 0 ? result.stdout.trim() : "";
  return tag.startsWith("v") ? tag.slice(1) : "";
}

/** The migrations the runtime will run, read from the module it actually imports. */
async function loadMigrations() {
  try {
    return await import("../../apps/runtime/src/migrations-data.ts");
  } catch (error) {
    if (error?.code === "ERR_UNKNOWN_FILE_EXTENSION" || /Unknown file extension/i.test(String(error?.message))) {
      throw new Error("release_node_too_old: reading apps/runtime/src/migrations-data.ts needs Node >= 22.18 or --experimental-strip-types");
    }
    throw error;
  }
}

/**
 * Bundle one app into `outDir` and return the main module. `index.js` is the only file the updater uploads, so a build
 * that emits more than one module is refused rather than shipped half-checked.
 */
function bundleApp(target, outDir) {
  const appDir = join(repoRoot, target.app);
  const config = ["wrangler.json", "wrangler.jsonc", "wrangler.toml"].find((name) => existsSync(join(appDir, name)));
  if (!config) throw new Error(`release_target_invalid: ${target.app} has no wrangler config`);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const result = spawnSync(localBin(appDir, "wrangler"), ["deploy", "--dry-run", "--outdir", outDir, "--config", config], {
    cwd: appDir,
    encoding: "utf8",
    shell: process.platform === "win32",
    env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" },
  });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || `exit ${result.status}`).trim().split("\n").slice(-8).join("\n");
    throw new Error(`release_bundle_failed: ${target.app}\n${detail}`);
  }

  const files = readdirSync(outDir);
  if (!files.includes("index.js")) throw new Error(`release_bundle_failed: ${target.app} produced ${files.join(", ") || "nothing"}`);
  const extra = files.filter((name) => name.endsWith(".js") && name !== "index.js");
  if (extra.length) throw new Error(`release_bundle_multimodule: ${target.app} produced ${extra.join(", ")}; the updater uploads one main module`);
  // Only the main module ships: the updater re-uploads index.js and nothing else, so a published source map would just
  // be a file nobody fetches.
  for (const name of files) if (name !== "index.js") rmSync(join(outDir, name), { force: true });
  const bytes = readFileSync(join(outDir, "index.js"));
  return { file: "index.js", sha256: sha256Hex(bytes), size: bytes.length };
}

function localBin(appDir, name) {
  const local = join(appDir, "node_modules", ".bin", process.platform === "win32" ? `${name}.cmd` : name);
  return existsSync(local) ? local : name;
}
