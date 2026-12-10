import assert from "node:assert/strict";
import { test } from "node:test";
import { parseScopes, safeLink } from "./config.ts";

test("parseScopes splits the space-separated list from config.json", () => {
  assert.deepEqual(parseScopes("d1.read d1.write  offline_access"), ["d1.read", "d1.write", "offline_access"]);
  assert.deepEqual(parseScopes(""), []);
  assert.deepEqual(parseScopes("   "), []);
});

test("safeLink keeps only absolute https links", () => {
  assert.equal(safeLink("https://example.com/privacy"), "https://example.com/privacy");
  assert.equal(safeLink("http://example.com/privacy"), "");
  assert.equal(safeLink("/privacy"), "");
  assert.equal(safeLink(""), "");
  assert.equal(safeLink(undefined), "");
});
