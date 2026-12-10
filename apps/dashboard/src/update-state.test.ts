import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyHealth,
  classifyHealth,
  noteRuntimeConflict,
  resetUpdateState,
  subscribeUpdateState,
  updateState,
  writesBlocked,
  type RuntimeHealth,
} from "./update-state.ts";

/** The runtime this dashboard build expects: REQUIRES.runtime ">=0.1.0", REQUIRES.schema 1. */
const MATCHING: RuntimeHealth = { version: "0.1.0", schema: 1 };

test("a matching runtime shows nothing and blocks nothing", () => {
  resetUpdateState();
  applyHealth(MATCHING);
  assert.deepEqual(updateState(), { version: "0.1.0", additive: null, breaking: null, migrationFailed: null, updateFailed: null });
  assert.equal(writesBlocked(), false);
});

test("an additive release is a banner, not a block", () => {
  resetUpdateState();
  applyHealth({ ...MATCHING, update: { available: true, version: "0.2.0" } });
  assert.deepEqual(updateState().additive, { version: "0.2.0" });
  assert.equal(updateState().breaking, null);
  assert.equal(writesBlocked(), false);
});

test("a release that needs a newer dashboard blocks writes and names the release", () => {
  resetUpdateState();
  applyHealth({ ...MATCHING, update: { available: true, version: "0.3.0", breaking: true } });
  assert.equal(updateState().additive, null);
  assert.deepEqual(updateState().breaking, { version: "0.3.0", reason: "runtime_newer" });
  assert.equal(writesBlocked(), true);
});

test("a schema ahead of this build blocks writes", () => {
  resetUpdateState();
  applyHealth({ ...MATCHING, schema: 2 });
  assert.deepEqual(updateState().breaking, { version: "0.1.0", reason: "schema_ahead" });
  assert.equal(writesBlocked(), true);
});

test("a schema behind this build blocks writes", () => {
  resetUpdateState();
  applyHealth({ ...MATCHING, schema: 0 });
  assert.deepEqual(updateState().breaking, { version: "0.1.0", reason: "schema_behind" });
});

test("a runtime older than this page needs blocks writes", () => {
  resetUpdateState();
  applyHealth({ version: "0.0.9", schema: 1 });
  assert.deepEqual(updateState().breaking, { version: "0.0.9", reason: "runtime_older" });
});

test("an unreadable runtime version is treated as too old", () => {
  resetUpdateState();
  applyHealth({ version: "dev", schema: 1 });
  assert.equal(updateState().breaking?.reason, "runtime_older");
});

test("a 409 contract_upgrade_required blocks writes", () => {
  resetUpdateState();
  applyHealth(MATCHING);
  noteRuntimeConflict("contract_upgrade_required");
  assert.deepEqual(updateState().breaking, { version: "0.1.0", reason: "runtime_newer" });
  assert.equal(writesBlocked(), true);
});

test("a 409 schema_ahead blocks writes", () => {
  resetUpdateState();
  applyHealth(MATCHING);
  noteRuntimeConflict("schema_ahead");
  assert.equal(updateState().breaking?.reason, "schema_ahead");
});

test("migration_failed is a support state, not an update", () => {
  resetUpdateState();
  applyHealth(MATCHING);
  noteRuntimeConflict("migration_failed");
  assert.deepEqual(updateState().migrationFailed, { code: "migration_failed" });
  assert.equal(updateState().breaking, null);
  assert.equal(writesBlocked(), true);
});

test("a conflict the runtime reported survives a healthy read until the page reloads", () => {
  resetUpdateState();
  applyHealth(MATCHING);
  noteRuntimeConflict("contract_upgrade_required");
  applyHealth(MATCHING);
  assert.equal(updateState().breaking?.reason, "runtime_newer");
  resetUpdateState();
  assert.equal(writesBlocked(), false);
  assert.equal(updateState().breaking, null);
});

test("an unrelated 409 changes nothing", () => {
  resetUpdateState();
  applyHealth(MATCHING);
  noteRuntimeConflict("dns_missing");
  assert.equal(writesBlocked(), false);
  assert.equal(updateState().breaking, null);
});

test("a failed update is a warning, not a block", () => {
  resetUpdateState();
  applyHealth({ ...MATCHING, update_failed: { version: "0.2.0", code: "release_signature_invalid", at: "2026-01-01T00:00:00Z" } });
  assert.deepEqual(updateState().updateFailed, { version: "0.2.0" });
  assert.equal(writesBlocked(), false);
});

test("a later healthy read clears the warning", () => {
  resetUpdateState();
  applyHealth({ ...MATCHING, update_failed: { version: "0.2.0" } });
  applyHealth(MATCHING);
  assert.equal(updateState().updateFailed, null);
});

test("classifyHealth is pure and leaves the conflict fields out", () => {
  const state = classifyHealth({ version: "0.2.0", schema: 1, update: { available: false } });
  assert.deepEqual(state, { version: "0.2.0", additive: null, breaking: null, updateFailed: null });
});

test("subscribers hear every change and can leave", () => {
  resetUpdateState();
  let heard = 0;
  const leave = subscribeUpdateState(() => void (heard += 1));
  applyHealth(MATCHING);
  noteRuntimeConflict("schema_ahead");
  leave();
  noteRuntimeConflict("migration_failed");
  assert.equal(heard, 2);
});
