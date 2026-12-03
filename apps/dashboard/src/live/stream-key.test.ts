import assert from "node:assert/strict";
import { test } from "node:test";
import { streamKey } from "./stream-key.ts";

test("stream key changes with the org id", () => {
  assert.notEqual(streamKey(true, "https://c", "o1"), streamKey(true, "https://c", "o2"));
  assert.equal(streamKey(true, "https://c", "o1"), streamKey(true, "https://c", "o1"));
});

test("stream key is null when disabled or without an origin", () => {
  assert.equal(streamKey(false, "https://c", "o1"), null);
  assert.equal(streamKey(true, "", "o1"), null);
});

test("stream key tells an unknown org from a known one", () => {
  assert.notEqual(streamKey(true, "https://c", null), streamKey(true, "https://c", "o1"));
});
