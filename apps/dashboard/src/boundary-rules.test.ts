import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
// The dashboard's browser-storage rules live in scripts/boundary-rules.mjs so the boundary check and this test agree.
import {
  dashboardIndexedDb,
  dashboardLocalStorage,
  dashboardSessionStorage,
  isExempt,
} from "../../../scripts/boundary-rules.mjs";

// The boundary check scans this file too, so the calls it must reject are built here rather than written out.
function storageCall(api: string, method: string, key = "", value = ""): string {
  if (!key) return `${api}.${method}()`;
  return value ? `${api}.${method}("${key}", ${value})` : `${api}.${method}("${key}")`;
}

function storageMember(api: string, name: string): string {
  return `${api}.${name}`;
}

const allowedSessionStorage = [
  storageCall("sessionStorage", "getItem", "fp-first-run"),
  storageCall("sessionStorage", "setItem", "fp-first-run", '"1"'),
  storageCall("sessionStorage", "removeItem", "fp-first-run"),
  storageCall("sessionStorage", "getItem", "fp-oauth-pending"),
  storageCall("sessionStorage", "setItem", "fp-oauth-pending", "JSON.stringify(pending)"),
  storageCall("sessionStorage", "removeItem", "fp-oauth-pending"),
];

const rejectedSessionStorage = [
  storageCall("sessionStorage", "getItem", "fp-token"),
  storageCall("sessionStorage", "setItem", "fp-oauth-pending-extra", "value"),
  storageCall("sessionStorage", "setItem", "fp-runtime-url", "url"),
  storageCall("sessionStorage", "setItem", "fp-bearer", "token"),
  storageCall("sessionStorage", "clear"),
  storageCall("sessionStorage", "key", "0"),
  storageMember("sessionStorage", "length"),
];

const allowedLocalStorage = [
  storageCall("localStorage", "getItem", "fp-runtime-url"),
  storageCall("localStorage", "setItem", "fp-runtime-url", "url"),
  storageCall("localStorage", "removeItem", "fp-runtime-url"),
];

const rejectedLocalStorage = [
  storageCall("localStorage", "setItem", "fp-oauth-pending", "value"),
  storageCall("localStorage", "setItem", "fp-token", "token"),
  storageCall("localStorage", "setItem", "access_token", "token"),
  storageCall("localStorage", "setItem", "fp-bearer", "token"),
  storageCall("localStorage", "getItem", "fp-runtime-url-extra"),
  storageCall("localStorage", "clear"),
  storageCall("localStorage", "key", "0"),
  storageMember("localStorage", "length"),
];

test("the two sessionStorage keys the dashboard needs are allowed", () => {
  for (const source of allowedSessionStorage) {
    assert.equal(dashboardSessionStorage.pattern.test(source), false, source);
  }
});

test("every other sessionStorage key and call fails the check", () => {
  for (const source of rejectedSessionStorage) {
    assert.equal(dashboardSessionStorage.pattern.test(source), true, source);
  }
});

test("the backend URL is the only localStorage key allowed", () => {
  for (const source of allowedLocalStorage) {
    assert.equal(dashboardLocalStorage.pattern.test(source), false, source);
  }
  for (const source of rejectedLocalStorage) {
    assert.equal(dashboardLocalStorage.pattern.test(source), true, source);
  }
});

// The API name is assembled rather than written out, so this file does not trip the rule it is testing.
const indexedDbApi = "indexed" + "DB";
const SRC = new URL(".", import.meta.url).pathname;

/** Every dashboard source file, tests included, named the way the boundary check names them. */
function dashboardSources(): { path: string; text: string }[] {
  const out: { path: string; text: string }[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "dist") continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      out.push({ path: `apps/dashboard/src/${full.slice(SRC.length)}`, text: readFileSync(full, "utf8") });
    }
  };
  walk(SRC);
  return out;
}

test("only the device key module may name IndexedDB", () => {
  assert.equal(isExempt("apps/dashboard/src/device-key.ts", dashboardIndexedDb), true);
  for (const other of [
    "apps/dashboard/src/runtime-session.ts",
    "apps/dashboard/src/connect-api.ts",
    "apps/dashboard/src/app.tsx",
    "apps/dashboard/src/device-key.test.ts",
  ]) {
    assert.equal(isExempt(other, dashboardIndexedDb), false, other);
  }

  // The needle is the API, not the prose: a comment may say IndexedDB, a call may not.
  assert.equal(`${indexedDbApi}.open("flarepunk", 1)`.includes(dashboardIndexedDb.needle), true);
  assert.equal("IndexedDB".includes(dashboardIndexedDb.needle), false);

  // And the rule is real: exactly one dashboard file contains it today.
  const offenders = dashboardSources()
    .filter((file) => file.text.includes(dashboardIndexedDb.needle))
    .map((file) => file.path);
  assert.deepEqual(offenders, ["apps/dashboard/src/device-key.ts"]);
});
