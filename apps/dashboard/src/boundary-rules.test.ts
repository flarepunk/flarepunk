import assert from "node:assert/strict";
import { test } from "node:test";
// The dashboard's browser-storage rules live in scripts/boundary-rules.mjs so the boundary check and this test agree.
import { dashboardLocalStorage, dashboardSessionStorage } from "../../../scripts/boundary-rules.mjs";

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
