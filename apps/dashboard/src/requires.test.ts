import assert from "node:assert/strict";
import { test } from "node:test";
import { compareVersions, parseVersion, REQUIRES, satisfies } from "./requires.ts";

test("a version parses to three numbers, with an optional v and any suffix ignored", () => {
  assert.deepEqual(parseVersion("1.2.3"), { major: 1, minor: 2, patch: 3 });
  assert.deepEqual(parseVersion("v0.1.0"), { major: 0, minor: 1, patch: 0 });
  assert.deepEqual(parseVersion("2.0.0-rc.1"), { major: 2, minor: 0, patch: 0 });
  assert.deepEqual(parseVersion("2.0.0+build.7"), { major: 2, minor: 0, patch: 0 });
  assert.equal(parseVersion("1.2"), null);
  assert.equal(parseVersion("dev"), null);
  assert.equal(parseVersion(""), null);
});

test("compareVersions orders by major, then minor, then patch", () => {
  assert.equal(compareVersions("0.1.0", "0.1.0"), 0);
  assert.ok(compareVersions("0.2.0", "0.1.9") > 0);
  assert.ok(compareVersions("0.1.9", "0.2.0") < 0);
  assert.ok(compareVersions("1.0.0", "0.99.99") > 0);
  // An unreadable version compares equal rather than throwing: callers treat that as "not satisfied".
  assert.equal(compareVersions("dev", "0.1.0"), 0);
});

test("satisfies reads the >= range the dashboard declares", () => {
  assert.equal(satisfies("0.1.0", ">=0.1.0"), true);
  assert.equal(satisfies("0.1.1", ">=0.1.0"), true);
  assert.equal(satisfies("1.0.0", ">=0.1.0"), true);
  assert.equal(satisfies("0.0.9", ">=0.1.0"), false);
  assert.equal(satisfies("v0.1.0", ">=0.1.0"), true);
});

test("an unreadable version or an unsupported range is not satisfied", () => {
  assert.equal(satisfies("dev", ">=0.1.0"), false);
  assert.equal(satisfies("", ">=0.1.0"), false);
  assert.equal(satisfies("1.0.0", ""), false);
  assert.equal(satisfies("1.0.0", "0.1.0"), false);
  assert.equal(satisfies("1.0.0", "<2.0.0"), false);
});

test("the dashboard declares what it needs from the runtime", () => {
  assert.equal(REQUIRES.runtime, ">=0.1.0");
  // packages/core/migrations/runtime/0002_device_keys.sql is the highest migration in this release.
  assert.equal(REQUIRES.schema, 2);
});
