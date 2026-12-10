import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  cloudConfigProblems,
  cloudForbiddenNeedles,
  cloudStatelessDbNeedle,
  cloudStatelessPaths,
  cloudTableProblems,
  dashboardIndexedDb,
  dashboardLocalStorage,
  dashboardSessionStorage,
  isExempt,
  projectTableInsert,
  runtimeCfApiTokenExempt,
  runtimeSealExempt,
  runtimeTokenLog,
  runtimeTokenNeedles,
  runtimeTokenPaths,
} from "./boundary-rules.mjs";

// A needle is a string, or { needle, exemptPaths } to skip paths containing any of those prefixes.
// The dashboard may keep the first-run flag and an in-flight PKCE sign-in in sessionStorage, its backend URL in
// localStorage, and the "remember this device" key pair in IndexedDB (rules in boundary-rules.mjs, with the reason).
// Any other key or storage API fails, and only device-key.ts may name IndexedDB.
// The runtime holds the grant: no browser storage, and `CF_API_TOKEN` only in the self-hosted modules.
// `BOOTSTRAP_TOKEN` on the cloud Worker is covered by cloudForbiddenNeedles below.
const runtimeCfApiToken = { needle: "CF_API_TOKEN", exemptPaths: runtimeCfApiTokenExempt };
const roots = [
  ["apps/dashboard", ["CF_API_TOKEN", "BOOTSTRAP_TOKEN", dashboardLocalStorage, dashboardSessionStorage, dashboardIndexedDb]],
  ["apps/cloud", ["CF_API_TOKEN"]],
  ["apps/runtime", [runtimeCfApiToken, "localStorage", "sessionStorage"]],
  // The MCP Worker is a front door: no token of its own, no storage, no browser storage in its source.
  ["apps/mcp", ["CF_API_TOKEN", "BOOTSTRAP_TOKEN", "localStorage", "sessionStorage"]],
];

function files(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (name === "node_modules" || name === "dist") continue;
    const stat = statSync(path);
    if (stat.isDirectory()) out.push(...files(path));
    else out.push(path);
  }
  return out;
}

const failures = [];
for (const [dir, needles] of roots) {
  for (const path of files(dir)) {
    const text = readFileSync(path, "utf8");
    for (const entry of needles) {
      if (entry.pattern) {
        if (entry.pattern.test(text)) failures.push(`${path} contains ${entry.label}`);
        continue;
      }
      const { needle, exemptPaths = [], label = needle } = typeof entry === "string" ? { needle: entry } : entry;
      if (isExempt(path, { exemptPaths })) continue;
      if (text.includes(needle)) failures.push(`${path} contains ${label}`);
    }
  }
}

// One path to Cloudflare tokens on the cloud Worker: the stateless provisioner's public-client PKCE exchange. It sends
// client_id and no secret, and the tokens it gets live only inside the browser-held sealed continuation.
const tokenPathAllowlist = ["apps/cloud/src/provisioner/oauth.ts"];
for (const path of files("apps/cloud/src")) {
  if (tokenPathAllowlist.includes(path) || path.endsWith(".test.ts")) continue;
  const text = readFileSync(path, "utf8");
  for (const needle of ["refreshCfConnection", "dash.cloudflare.com/oauth2/token", "dash.cloudflare.com/oauth2/revoke"]) {
    if (text.includes(needle)) failures.push(`${path} reaches for Cloudflare tokens via ${needle}`);
  }
}

// One path to Cloudflare tokens in the runtime too: only the grant refresh and the returning sign-in may reach the
// token endpoint (list in boundary-rules.mjs).
for (const path of files("apps/runtime/src")) {
  if (path.endsWith(".test.ts") || runtimeTokenPaths.includes(path)) continue;
  const text = readFileSync(path, "utf8");
  for (const needle of runtimeTokenNeedles) {
    if (text.includes(needle)) failures.push(`${path} reaches for Cloudflare tokens via ${needle}`);
  }
}

// Every cloud migration: no plaintext credential or customer-data columns. Tokens are hashed (`*_hash`) or sealed (`*_enc`).
// Record contents (rows, values, objects) never get a column. The operator allowlist below covers which tables may exist.
const migrationDir = "packages/core/migrations/cloud";
const forbiddenColumns = [/\bapi_token\b/i, /\baccess_token\s+TEXT/i, /\b(row|cell|kv_value|object_body|query_result)s?_json\b/i, /\bsecret_value\b/i];
for (const name of readdirSync(migrationDir).filter((file) => file.endsWith(".sql")).sort()) {
  const sql = readFileSync(join(migrationDir, name), "utf8").replace(/--.*$/gm, "");
  for (const pattern of forbiddenColumns) {
    if (pattern.test(sql)) failures.push(`${migrationDir}/${name} adds a forbidden column (${pattern})`);
  }
}

// The cloud Worker is stateless (rules in boundary-rules.mjs): one D1 binding holding operator tables only, no KV, R2,
// queue or Durable Object, and no invocation logs. Checked on the configs that ship, not on the gitignored local one.
for (const path of ["apps/cloud/wrangler.json", "apps/cloud/wrangler.production.example.json"]) {
  for (const problem of cloudConfigProblems(JSON.parse(readFileSync(path, "utf8")))) failures.push(`${path} ${problem}`);
}

// Replay every cloud migration into in-memory SQLite (Node's built-in driver: the same engine D1 runs, with foreign
// keys on as D1 has them) and assert the tables that are left are a subset of the operator allowlist.
const cloudReplay = new DatabaseSync(":memory:");
cloudReplay.exec("PRAGMA foreign_keys = ON");
for (const name of readdirSync(migrationDir).filter((file) => file.endsWith(".sql")).sort()) {
  cloudReplay.exec(readFileSync(join(migrationDir, name), "utf8"));
}
const cloudTablesLeft = cloudReplay
  .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
  .all()
  .map((row) => row.name);
for (const table of cloudTableProblems(cloudTablesLeft)) failures.push(`${migrationDir} leaves the non-operator table ${table}`);
cloudReplay.close();

// No runtime key material, no client secret, and no storage access from the provisioner or the relay (lists in
// boundary-rules.mjs).
for (const path of files("apps/cloud/src")) {
  if (path.endsWith(".test.ts")) continue;
  const text = readFileSync(path, "utf8");
  for (const needle of cloudForbiddenNeedles) {
    if (text.includes(needle)) failures.push(`${path} contains ${needle} (the cloud Worker holds no key material)`);
  }
  if (cloudStatelessPaths.some((prefix) => path.startsWith(prefix)) && text.includes(cloudStatelessDbNeedle)) {
    failures.push(
      `${path} references ${cloudStatelessDbNeedle} (the provisioner and the relay write nothing to this Worker's storage)`,
    );
  }
}

// Project-level fields: every INSERT into these tables binds sealed values. A writer outside the files that import
// sealField would be writing plaintext. The runtime writes them through the ported connect modules; the one exemption
// (boundary-rules.mjs) is the /v1 operation set the CLI uses. The cloud Worker no longer touches these tables; the scan
// keeps covering it so a reintroduced writer cannot slip through.
for (const path of [...files("apps/cloud/src"), ...files("apps/runtime/src")]) {
  if (path.endsWith(".test.ts") || path.includes(".wrangler")) continue;
  if (runtimeSealExempt.includes(path)) continue;
  const text = readFileSync(path, "utf8");
  if (projectTableInsert.test(text) && !text.includes("sealField") && !text.includes("sealProjectFields")) {
    failures.push(`${path} writes project-level rows without sealField`);
  }
}

// No runtime log line may mention a credential-shaped value (rule and its limits in boundary-rules.mjs).
for (const path of files("apps/runtime/src")) {
  if (path.endsWith(".test.ts")) continue;
  if (runtimeTokenLog.pattern.test(readFileSync(path, "utf8"))) failures.push(`${path} logs ${runtimeTokenLog.label}`);
}

// Operator-specific settings never get committed: only example.* emails and example/placeholder workers.dev
// subdomains in wrangler configs, source and scripts. Real values go in .dev.vars, Worker secrets or deploy config.
const operatorRoots = ["apps/cloud", "apps/runtime", "apps/mcp", "apps/dashboard/src", "apps/dashboard/index.html", "packages", "scripts"];
const emailPattern = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+\.)+[A-Za-z]{2,}/g;
// Reserved (RFC 2606) and obviously fake test domains are fine; anything else looks like a real inbox.
const allowedEmailDomain = /@(([a-z0-9-]+\.)*(example\.(com|org|net)|test|invalid|localhost)|x\.com|b\.co|users\.noreply\.github\.com)$/i;
const workersDevPattern = /\b([a-z0-9-]+)\.workers\.dev\b/gi;
// Generic placeholders used in tests and copy. A real account subdomain (like a person's name plus a hash) is not here.
const allowedWorkersSubdomain = /^(example|account|shop|legacy|acme|demo|test)$/i;
const textFile = /\.(ts|tsx|js|mjs|json|jsonc|toml|html|sql|md|example)$|\.dev\.vars\.example$/;
function operatorFiles(root) {
  try {
    return statSync(root).isDirectory() ? files(root) : [root];
  } catch {
    return [];
  }
}
for (const root of operatorRoots) {
  for (const path of operatorFiles(root)) {
    if (path.includes(".wrangler") || !textFile.test(path)) continue;
    const text = readFileSync(path, "utf8");
    for (const [email] of text.matchAll(emailPattern)) {
      if (!allowedEmailDomain.test(email)) failures.push(`${path} contains a non-example email address (${email})`);
    }
    for (const match of text.matchAll(workersDevPattern)) {
      // The label right before .workers.dev is the account subdomain; only example placeholders are allowed.
      if (!allowedWorkersSubdomain.test(match[1])) failures.push(`${path} contains a real workers.dev subdomain (${match[0]})`);
    }
  }
}

// Licensing (docs/adr/0002-licensing.md): apps are AGPL-3.0-only, packages are Apache-2.0 and ship their LICENSE,
// Apache packages never import AGPL apps, and the dashboard keeps the §7(b) attribution notice.
const licenseFor = { apps: "AGPL-3.0-only", packages: "Apache-2.0" };
for (const [group, license] of Object.entries(licenseFor)) {
  for (const name of readdirSync(group)) {
    const manifest = join(group, name, "package.json");
    try {
      statSync(manifest);
    } catch {
      continue;
    }
    const pkg = JSON.parse(readFileSync(manifest, "utf8"));
    if (pkg.license !== license) failures.push(`${manifest} must have "license": "${license}" (has ${pkg.license})`);
    if (group === "packages") {
      try {
        if (!readFileSync(join(group, name, "LICENSE"), "utf8").includes("Apache License")) throw new Error();
      } catch {
        failures.push(`${group}/${name}/LICENSE must contain the Apache License 2.0 text`);
      }
    }
  }
}
if (JSON.parse(readFileSync("package.json", "utf8")).license !== "AGPL-3.0-only") failures.push(`package.json must have "license": "AGPL-3.0-only"`);
// LICENSE stays the verbatim AGPLv3 so GitHub detects it; the split and the §7(b) term live in NOTICE.
const rootLicense = readFileSync("LICENSE", "utf8");
if (!rootLicense.trimStart().startsWith("GNU AFFERO GENERAL PUBLIC LICENSE")) failures.push("LICENSE must be the unmodified AGPLv3 text (put extra terms in NOTICE)");
const rootNotice = readFileSync("NOTICE", "utf8");
if (!rootNotice.includes("SECTION 7(b)") || !rootNotice.includes("Based on Flarepunk (https://github.com/flarepunk/flarepunk), © Aubry LLC.")) failures.push("NOTICE must keep the section 7(b) attribution term");
const appImport = /(from\s+|import\(\s*|require\(\s*)["'][^"']*(\bapps\/|flarepunk-(dashboard|cloud|connect|runtime)\b)/;
for (const path of files("packages")) {
  if (!/\.(ts|tsx|js|mjs)$/.test(path)) continue;
  if (appImport.test(readFileSync(path, "utf8"))) failures.push(`${path} imports from apps/ (Apache packages must not depend on AGPL apps)`);
}
const attribution = "apps/dashboard/src/attribution.ts";
const notice = 'Based on Flarepunk (${SOURCE_URL}), © Aubry LLC.';
try {
  if (!readFileSync(attribution, "utf8").includes(notice)) failures.push(`${attribution} must keep the attribution notice`);
} catch {
  failures.push(`${attribution} is missing (AGPLv3 §7(b) attribution notice)`);
}
for (const path of ["apps/dashboard/src/shell/user-menu.tsx", "apps/dashboard/src/screens/start/start.tsx"]) {
  if (!readFileSync(path, "utf8").includes("attribution.ts")) failures.push(`${path} must show the attribution notice from attribution.ts`);
}

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
