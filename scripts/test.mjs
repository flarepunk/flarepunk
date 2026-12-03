#!/usr/bin/env node
// Runs every *.test.ts in the workspace with Node's built-in runner (type stripping, no build step).
//   node scripts/test.mjs                 all tests
//   node scripts/test.mjs apps/cloud      tests under one or more paths
import { spawnSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const roots = process.argv.slice(2).length ? process.argv.slice(2) : ["apps", "packages"];
const skip = new Set(["node_modules", "dist", ".wrangler"]);

function find(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (skip.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...find(path));
    else if (name.endsWith(".test.ts")) out.push(path);
  }
  return out;
}

const files = roots.flatMap(find).sort();
if (!files.length) {
  console.error(`No *.test.ts files under ${roots.join(", ")}`);
  process.exit(1);
}
const result = spawnSync(process.execPath, ["--experimental-strip-types", "--test", ...files], { stdio: "inherit" });
process.exit(result.status ?? 1);
