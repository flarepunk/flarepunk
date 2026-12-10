// The runtime's boundary rules live in scripts/boundary-rules.mjs so the check and this test agree: no log line that
// names a credential, one path to the Cloudflare token endpoint, and no unsealed write to a project-level table.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  dashboardSessionStorage,
  projectTableInsert,
  runtimeSealExempt,
  runtimeTokenLog,
  runtimeTokenNeedles,
  runtimeTokenPaths,
} from "../../../../scripts/boundary-rules.mjs";

const SRC = new URL("..", import.meta.url).pathname;

/** Every runtime source file, tests excluded, as `apps/runtime/src/...` paths like the check uses. */
function sourceFiles(): { path: string; text: string }[] {
  const out: { path: string; text: string }[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules") continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!full.endsWith(".ts") || full.endsWith(".test.ts")) continue;
      out.push({ path: `apps/runtime/src/${full.slice(SRC.length)}`, text: readFileSync(full, "utf8") });
    }
  };
  walk(SRC);
  return out;
}

/** Built rather than written out, so this file does not trip the check it is testing. */
function logCall(args: string): string {
  return `console.error(${args});`;
}

test("the dashboard's form stash is the third and last browser-storage key", () => {
  // The API name is assembled rather than written out, so this file does not trip the rule it is testing: the runtime
  // itself may never name browser storage, and the check scans this file too.
  const api = "session" + "Storage";
  const call = (key: string, method = "setItem") => `${api}.${method}("${key}"${method === "setItem" ? ", value" : ""})`;
  for (const method of ["getItem", "setItem", "removeItem"]) {
    assert.equal(dashboardSessionStorage.pattern.test(call("fp-form-stash", method)), false, method);
  }
  // A stash key is still one exact key: a neighbour or a token-shaped name is refused.
  for (const key of ["fp-form-stash-extra", "fp-token", "fp-bearer"]) {
    assert.equal(dashboardSessionStorage.pattern.test(call(key)), true, key);
  }
});

test("a console call that mentions a credential is refused", () => {
  for (const name of ["token", "refreshToken", "accessToken", "code", "verifier", "ticket", "nonce"]) {
    const source = logCall(`"failed", ${name}`);
    assert.equal(runtimeTokenLog.pattern.test(source), true, source);
    const interpolated = logCall(`\`failed \${${name}}\``);
    assert.equal(runtimeTokenLog.pattern.test(interpolated), true, interpolated);
  }
});

test("a console call that logs an error code or a status is allowed", () => {
  const allowed = [
    logCall('"oauth_refresh_rejected", response.status, errorCode'),
    logCall('"d1_query_failed", response.status, error?.code ?? ""'),
    logCall('"oauth_worker_create_failed", uploaded.status, parsed?.errors?.[0]?.code ?? ""'),
    logCall('"install_secret_write_failed", name'),
    logCall('"field_key_missing"'),
    logCall('"scheduled_grant_refresh_failed", error instanceof Error ? error.message : "error"'),
  ];
  for (const source of allowed) assert.equal(runtimeTokenLog.pattern.test(source), false, source);
});

test("no runtime source file logs a credential-shaped value", () => {
  const offenders = sourceFiles().filter((file) => runtimeTokenLog.pattern.test(file.text)).map((file) => file.path);
  assert.deepEqual(offenders, []);
});

test("only the grant refresh and the returning sign-in reach the Cloudflare token endpoint", () => {
  const offenders = sourceFiles()
    .filter((file) => !runtimeTokenPaths.includes(file.path))
    .filter((file) => runtimeTokenNeedles.some((needle: string) => file.text.includes(needle)))
    .map((file) => file.path);
  assert.deepEqual(offenders, []);
  // The allowlist still names the two files that really do it, so the rule cannot silently become a no-op.
  const allowed = sourceFiles().filter((file) => runtimeTokenPaths.includes(file.path));
  assert.deepEqual(allowed.map((file) => file.path).sort(), [...runtimeTokenPaths].sort());
  for (const file of allowed) {
    assert.ok(
      runtimeTokenNeedles.some((needle: string) => file.text.includes(needle)),
      `${file.path} is on the token allowlist but no longer reaches the endpoint`,
    );
  }
});

test("the project-table INSERT rule matches the tables whose columns are sealed", () => {
  assert.equal(projectTableInsert.test("INSERT INTO projects (id, name) VALUES (?, ?)"), true);
  assert.equal(projectTableInsert.test("INSERT OR IGNORE INTO project_resources (id) VALUES (?)"), true);
  for (const table of ["project_previews", "project_repos", "activity"]) {
    assert.equal(projectTableInsert.test(`INSERT INTO ${table} (id) VALUES (?)`), true, table);
  }
  assert.equal(projectTableInsert.test("INSERT INTO settings (key) VALUES (?)"), false);
});

test("every runtime writer of a project-level table seals it, except the /v1 operations", () => {
  const writers = sourceFiles().filter((file) => projectTableInsert.test(file.text));
  assert.ok(writers.length > 0, "the scan found the ported connect writers");
  const unsealed = writers
    .filter((file) => !runtimeSealExempt.includes(file.path))
    .filter((file) => !file.text.includes("sealField") && !file.text.includes("sealProjectFields"))
    .map((file) => file.path);
  assert.deepEqual(unsealed, []);
  for (const path of runtimeSealExempt) {
    assert.ok(writers.some((file) => file.path === path), `${path} is exempt but writes nothing project-level`);
  }
});
