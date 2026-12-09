import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// A needle is a string, or { needle, exemptPaths } to skip paths containing any of those prefixes.
// The MCP authorization server owns `access_tokens`, `project_resources` and `project_previews`; `.wrangler/` is build output.
// project-crypto.ts names the columns it seals; seal-legacy.ts rewrites them; privacy.test.ts asserts on them.
// dashboard-projects.ts deletes a Project's rows in these tables when the dashboard removes the Project (its test checks that).
const mcpScoped = [
  "apps/cloud/src/mcp/",
  "apps/cloud/src/retention.ts",
  "apps/cloud/src/project-crypto.ts",
  "apps/cloud/src/seal-legacy.ts",
  "apps/cloud/src/privacy.test.ts",
  "apps/cloud/src/dashboard-projects.ts",
  "apps/cloud/src/dashboard-projects.test.ts",
  ".wrangler/",
];
const accessTokens = { needle: "access_tokens", exemptPaths: mcpScoped };
const projectResources = { needle: "project_resources", exemptPaths: mcpScoped };
const projectPreviews = { needle: "project_previews", exemptPaths: mcpScoped };

// The dashboard may use sessionStorage only for the "fp-first-run" UI flag (no tokens, no ids). Any other key fails.
const sessionStorageOther = { pattern: /sessionStorage\.(?!(getItem|setItem|removeItem)\("fp-first-run")/, label: "sessionStorage (only the fp-first-run flag is allowed)" };

const roots = [
  ["apps/dashboard", ["CF_API_TOKEN", "BOOTSTRAP_TOKEN", "localStorage", sessionStorageOther]],
  ["apps/cloud", ["CF_API_TOKEN", "BOOTSTRAP_TOKEN", projectResources, projectPreviews, accessTokens]],
  ["apps/connect", ["CF_API_TOKEN", "BOOTSTRAP_TOKEN", "refresh_token", "localStorage"]],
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
      const { needle, exemptPaths = [] } = typeof entry === "string" ? { needle: entry } : entry;
      if (exemptPaths.some((prefix) => path.startsWith(prefix) || path.includes(`/${prefix}`))) continue;
      if (text.includes(needle)) failures.push(`${path} contains ${needle}`);
    }
  }
}

// One path to Cloudflare tokens: only these modules may refresh a Connection token or call the token endpoint.
// oauth.ts performs the Cloudflare authorization-code exchange against the same URL; tests assert on both.
const tokenPathAllowlist = [
  "apps/cloud/src/mcp/cf-token.ts",
  "apps/cloud/src/mcp/connection-tokens.ts",
  "apps/cloud/src/mcp/oauth.ts",
  "apps/cloud/src/connect.ts",
];
for (const path of files("apps/cloud/src")) {
  if (tokenPathAllowlist.includes(path) || path.endsWith(".test.ts")) continue;
  const text = readFileSync(path, "utf8");
  for (const needle of ["refreshCfConnection", "dash.cloudflare.com/oauth2/token", "dash.cloudflare.com/oauth2/revoke"]) {
    if (text.includes(needle)) failures.push(`${path} reaches for Cloudflare tokens via ${needle}`);
  }
}

const cloudSql = readFileSync("packages/core/migrations/cloud/0001_init.sql", "utf8");
for (const needle of ["cloudflare", "api_token", "project_resources", "access_tokens"]) {
  if (cloudSql.toLowerCase().includes(needle)) failures.push(`cloud migration contains ${needle}`);
}

// Every cloud migration: no plaintext credential or customer-data columns. Tokens are hashed (`*_hash`) or sealed (`*_enc`,
// or connections.refresh_token, sealed per session since 0024). Record contents (rows, values, objects) never get a column.
const migrationDir = "packages/core/migrations/cloud";
const forbiddenColumns = [/\bapi_token\b/i, /\baccess_token\s+TEXT/i, /\b(row|cell|kv_value|object_body|query_result)s?_json\b/i, /\bsecret_value\b/i];
for (const name of readdirSync(migrationDir).filter((file) => file.endsWith(".sql")).sort()) {
  const sql = readFileSync(join(migrationDir, name), "utf8").replace(/--.*$/gm, "");
  for (const pattern of forbiddenColumns) {
    if (pattern.test(sql)) failures.push(`${migrationDir}/${name} adds a forbidden column (${pattern})`);
  }
}

// Session-sealed columns: every bound refresh token and every stored infra document goes through sealForSession.
// A plaintext write would show up as a bare `refreshToken`/`rotated` bind or a bare JSON.stringify(document) bind.
const sealedChecks = [
  ["apps/cloud/src/connect.ts", /\.bind\(\s*(refreshToken|rotated)\b/],
  ["apps/cloud/src/infra-cache.ts", /,\s*JSON\.stringify\(document\)\)\s*\n?\s*\.run/],
];
for (const [path, pattern] of sealedChecks) {
  if (pattern.test(readFileSync(path, "utf8"))) failures.push(`${path} writes a sealed column without sealForSession`);
}

// Project-level fields (project-crypto.ts): every INSERT into these tables binds sealed values. A writer outside the
// files that import sealField would be writing plaintext.
const projectTables = /INSERT (OR IGNORE )?INTO (projects|project_resources|project_previews|project_repos|activity)\b/;
for (const path of files("apps/cloud/src")) {
  if (path.endsWith(".test.ts") || path.includes(".wrangler")) continue;
  const text = readFileSync(path, "utf8");
  if (projectTables.test(text) && !text.includes("sealField") && !text.includes("sealProjectFields")) {
    failures.push(`${path} writes project-level rows without sealField`);
  }
}

// Operator-specific settings never get committed: only example.* emails and example/placeholder workers.dev
// subdomains in wrangler configs, source and scripts. Real values go in .dev.vars, Worker secrets or deploy config.
const operatorRoots = ["apps/cloud", "apps/connect", "apps/runtime", "apps/dashboard/src", "apps/dashboard/index.html", "packages", "scripts"];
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
