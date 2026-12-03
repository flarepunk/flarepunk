import fs from "node:fs";
import path from "node:path";

const cloudDir = "apps/cloud/src";
const runtimeFile = "apps/runtime/src/cloudflare.ts";
const cliDir = "packages/cli";
const dashboardDir = "apps/dashboard";

/** Read a file as UTF-8. */
function read(file) {
  return fs.readFileSync(file, "utf8");
}

/** Extract a named function block by balancing braces. */
function findFunctionBlock(source, name) {
  const re = new RegExp(`\\bfunction\\s+${name}\\s*\\(`);
  const start = source.search(re);
  if (start === -1) return null;
  const braceStart = source.indexOf("{", start);
  if (braceStart === -1) return null;
  let depth = 1;
  let i = braceStart + 1;
  while (i < source.length && depth > 0) {
    const ch = source[i];
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    i++;
  }
  return source.slice(braceStart, i);
}

/**
 * Return a copy of the source code with the contents of string literals and
 * comments replaced by spaces. This makes cheap structural searches reliable
 * without confusing code inside strings or comments for real syntax. Position
 * lengths are preserved so later index-based extraction works on the cleaned
 * string as well as the original.
 */
function cleanCode(code) {
  const chars = code.split("");
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i];

    // String literals: "...", '...', `...` (template strings are treated as
    // opaque; interpolation braces get blanked out along with everything else).
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      const start = i;
      i++;
      while (i < chars.length && chars[i] !== quote) {
        if (chars[i] === "\\") i += 2;
        else i++;
      }
      const end = i < chars.length ? i : chars.length - 1;
      for (let k = start; k <= end; k++) {
        chars[k] = " ";
      }
      i++;
      continue;
    }

    // Line comments.
    if (ch === "/" && code[i + 1] === "/") {
      while (i < code.length && code[i] !== "\n") {
        chars[i] = " ";
        i++;
      }
      continue;
    }

    // Block comments.
    if (ch === "/" && code[i + 1] === "*") {
      const start = i;
      i += 2;
      while (i < code.length && !(code[i] === "*" && code[i + 1] === "/")) {
        i++;
      }
      const end = i < code.length ? i + 1 : chars.length - 1;
      for (let k = start; k <= end; k++) {
        chars[k] = " ";
      }
      if (i < code.length) i += 2;
      continue;
    }

    i++;
  }
  return chars.join("");
}

/**
 * Extract the argument expression from a function call where `openIdx` points
 * at the opening parenthesis.
 */
function extractCallArgument(code, openIdx) {
  if (code[openIdx] !== "(") return "";
  let depth = 1;
  let i = openIdx + 1;
  while (i < code.length && depth > 0) {
    const c = code[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      if (depth === 1) break;
      depth--;
    }
    i++;
  }
  return code.slice(openIdx + 1, i).trim();
}

/**
 * Extract the expression following a return keyword up to its terminator
 * (`;` or a closing `}` at depth 0).
 */
function extractReturnExpression(code, returnEndIdx) {
  let i = returnEndIdx;
  while (i < code.length && /\s/.test(code[i])) i++;
  const start = i;
  let depth = 0;
  while (i < code.length) {
    const c = code[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) break;
      depth--;
    } else if (c === ";" && depth === 0) {
      break;
    }
    i++;
  }
  return code.slice(start, i).trim();
}

/**
 * Collect every variable assigned an object literal that contains the literal
 * `refresh_token`. All assignments are checked, not just the first.
 */
function objectLiteralVarsWithRefreshToken(code) {
  const names = new Set();
  const assignRe = /\b([A-Za-z_]\w*)\s*=\s*\{/g;
  for (const m of code.matchAll(assignRe)) {
    const name = m[1];
    const braceStart = m.index + m[0].length - 1; // position of `{`
    let depth = 1;
    let j = braceStart + 1;
    while (j < code.length && depth > 0) {
      const c = code[j];
      if (c === "{") depth++;
      else if (c === "}") depth--;
      j++;
    }
    const literal = code.slice(braceStart, j);
    if (literal.includes("refresh_token")) {
      names.add(name);
    }
  }
  return names;
}

/**
 * Determine whether the connectToken function can return a response that
 * exposes refresh_token. Storing a rotated refresh token in D1 is allowed.
 */
function canReturnRefreshToken(source) {
  const block = findFunctionBlock(source, "connectToken");
  if (!block) return false; // no function means no leak from it

  const clean = cleanCode(block);

  // Direct property assignment inside the function is an obvious leak vector.
  if (clean.includes(".refresh_token =")) return true;

  // Variables that are assigned an object literal containing refresh_token.
  const leakVars = objectLiteralVarsWithRefreshToken(clean);

  // Inspect every Response.json(...) call, not only those inside return
  // statements, because some variants may store the result and return it later.
  const responseJsonRe = /\bResponse\.json\s*\(/g;
  for (const m of clean.matchAll(responseJsonRe)) {
    const arg = extractCallArgument(clean, m.index + m[0].length - 1);
    if (arg.includes("refresh_token")) return true;
    const ident = arg.match(/^([A-Za-z_]\w*)$/);
    if (ident && (ident[1] === "row" || leakVars.has(ident[1]))) return true;
  }

  // Inspect every return statement as well.
  const returnRe = /\breturn\b/g;
  for (const m of clean.matchAll(returnRe)) {
    const expr = extractReturnExpression(clean, m.index + 6);
    if (!expr) continue;
    if (expr.includes("refresh_token")) return true;

    // A bare return of a variable that holds a leaking object literal.
    const bareReturnVar = expr.match(/^([A-Za-z_]\w*)$/);
    if (bareReturnVar && leakVars.has(bareReturnVar[1])) return true;

    // A return that wraps Response.json(aLeakVar).
    for (const rm of expr.matchAll(responseJsonRe)) {
      const arg = extractCallArgument(expr, rm.index + rm[0].length - 1);
      if (arg.includes("refresh_token")) return true;
      const ident = arg.match(/^([A-Za-z_]\w*)$/);
      if (ident && (ident[1] === "row" || leakVars.has(ident[1]))) return true;
    }
  }

  return false;
}

/** Directories to skip while scanning. */
const skipDirs = new Set([
  "node_modules",
  "dist",
  ".git",
  ".next",
  "build",
  "coverage",
]);

/** True if the file appears to be a non-empty text file (no null bytes). */
function isTextFile(file) {
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(4096);
    const bytes = fs.readSync(fd, buffer, 0, 4096, 0);
    if (bytes === 0) return false;
    for (let i = 0; i < bytes; i++) {
      if (buffer[i] === 0) return false;
    }
    return true;
  } finally {
    fs.closeSync(fd);
  }
}

/** Recursively list files under a directory, skipping build/dependency folders. */
function listFiles(dir, files = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue;
      listFiles(full, files);
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

/** Find text files under a directory that contain refresh_token. */
function findLeaks(dir) {
  const leaks = [];
  for (const file of listFiles(dir)) {
    if (!isTextFile(file)) continue;
    const content = read(file);
    if (content.includes("refresh_token")) {
      leaks.push(file);
    }
  }
  return leaks;
}

const checks = [];
let failed = false;

function add(name, ok, detail) {
  checks.push({ name, ok, detail });
  if (!ok) failed = true;
}

// 1. Cloud app must store/use refresh_token.
const cloud = listFiles(cloudDir)
  .filter((file) => file.endsWith(".ts"))
  .map(read)
  .join("\n");
add("cloud app stores refresh_token", cloud.includes("refresh_token"), cloudDir);

// 2. Runtime connection module must not see refresh_token.
add(
  "runtime connection module does not contain refresh_token",
  !read(runtimeFile).includes("refresh_token"),
  runtimeFile,
);

// 3. CLI must not receive refresh_token (directory scan).
const cliLeaks = findLeaks(cliDir);
add(
  "CLI does not contain refresh_token",
  cliLeaks.length === 0,
  cliLeaks,
);

// 4. Dashboard must not receive refresh_token (directory scan).
const dashboardLeaks = findLeaks(dashboardDir);
add(
  "dashboard does not contain refresh_token",
  dashboardLeaks.length === 0,
  dashboardLeaks,
);

// 5. The connectToken route must not return refresh_token in any response.
add(
  "cloud token route response does not include refresh_token",
  !canReturnRefreshToken(cloud),
  cloudDir,
);

for (const { name, ok, detail } of checks) {
  if (ok) {
    console.log(`OK: ${name}`);
  } else {
    console.error(`FAIL: ${name}${detail ? ` — ${Array.isArray(detail) ? detail.join(", ") : detail}` : ""}`);
  }
}

process.exit(failed ? 1 : 0);
