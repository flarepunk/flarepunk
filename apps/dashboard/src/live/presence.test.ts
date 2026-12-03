import assert from "node:assert/strict";
import { test } from "node:test";
import { nextExpiry, PRESENCE_TTL_MS, reducePresence, type PresenceCall } from "./presence.ts";

const NOW = Date.parse("2026-11-27T10:00:00Z");
const call = (id: string, at = NOW): PresenceCall => ({ call_id: id, tool: "workers.update_from_artifact", actor_label: "Claude", project_id: "p1", at: new Date(at).toISOString() });

test("tool.start adds and tool.done removes", () => {
  const added = reducePresence([], { type: "tool.start", ...call("a") }, NOW);
  assert.deepEqual(added.map((item) => item.call_id), ["a"]);
  assert.deepEqual(reducePresence(added, { type: "tool.done", call_id: "a" }, NOW), []);
  assert.deepEqual(reducePresence(added, { type: "tool.done", call_id: "zzz" }, NOW), added);
});

test("presence replaces all calls", () => {
  const next = reducePresence([call("a")], { type: "presence", calls: [call("b"), call("c")] }, NOW);
  assert.deepEqual(next.map((item) => item.call_id), ["b", "c"]);
});

test("calls expire 120 s after their start", () => {
  const calls = [call("old", NOW - PRESENCE_TTL_MS), call("fresh", NOW - PRESENCE_TTL_MS + 1)];
  assert.deepEqual(reducePresence(calls, { type: "tool.done", call_id: "x" }, NOW).map((item) => item.call_id), ["fresh"]);
  assert.equal(nextExpiry([call("fresh", NOW)], NOW), NOW + PRESENCE_TTL_MS);
  assert.equal(nextExpiry([], NOW), null);
});
