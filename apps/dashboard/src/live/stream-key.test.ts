import assert from "node:assert/strict";
import { test } from "node:test";
import { streamKey } from "./stream-key.ts";

const BACKEND = "https://flarepunk-runtime.example.workers.dev";

function key(orgId: string | null | undefined, runtimeUrl = BACKEND): string | null {
  return streamKey(true, orgId, runtimeUrl);
}

test("stream key changes with the org id", () => {
  assert.notEqual(key("o1"), key("o2"));
  assert.equal(key("o1"), key("o1"));
});

test("stream key is null when the stream is off", () => {
  assert.equal(streamKey(false, "o1", BACKEND), null);
});

test("stream key tells an unknown org from a known one", () => {
  assert.notEqual(key(null), key("o1"));
});

test("stream key changes with the runtime URL", () => {
  // A new backend serves a different feed, so the stream has to reconnect even for the same org.
  assert.notEqual(key("o1", "https://a.example.workers.dev"), key("o1", "https://b.example.workers.dev"));
  assert.notEqual(key(null, "https://a.example.workers.dev"), key(null, "https://b.example.workers.dev"));
});
