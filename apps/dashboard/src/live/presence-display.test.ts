import assert from "node:assert/strict";
import { test } from "node:test";
import type { PresenceCall } from "./presence.ts";
import { CHIP_FADE_MS, chipState, nextDisplay, nextDisplayChange, PRESENCE_LINGER_MS, type DisplayCall } from "./presence-display.ts";

const call = (id: string): PresenceCall => ({ call_id: id, tool: "workers.update_from_artifact", actor_label: "Claude", project_id: "p1", at: "2026-11-27T10:00:00Z" });

test("a 1.5 s call is working, then done for 4 s, then leaving for 300 ms, then hidden", () => {
  let display: DisplayCall[] = [];
  display = nextDisplay(display, [call("a")], 0);
  assert.equal(chipState(display, 1_000), "working");
  display = nextDisplay(display, [], 1_500);
  assert.equal(display[0]!.endedAt, 1_500);
  assert.equal(chipState(display, 1_500), "done");
  assert.equal(chipState(display, 1_500 + PRESENCE_LINGER_MS - CHIP_FADE_MS - 1), "done");
  assert.equal(chipState(display, 1_500 + PRESENCE_LINGER_MS - CHIP_FADE_MS), "leaving");
  assert.equal(chipState(display, 1_500 + PRESENCE_LINGER_MS - 1), "leaving");
  assert.equal(chipState(display, 1_500 + PRESENCE_LINGER_MS), "hidden");
  assert.deepEqual(nextDisplay(display, [], 1_500 + PRESENCE_LINGER_MS), []);
});

test("endedAt is stamped once; a later fold keeps it", () => {
  let display = nextDisplay([], [call("a")], 0);
  display = nextDisplay(display, [], 1_000);
  display = nextDisplay(display, [], 2_000);
  assert.equal(display[0]!.endedAt, 1_000);
});

test("a new call during done returns to working, and the ended call drops on its own schedule", () => {
  let display = nextDisplay([], [call("a")], 0);
  display = nextDisplay(display, [], 1_000);
  display = nextDisplay(display, [call("b")], 2_000);
  assert.equal(chipState(display, 2_000), "working");
  assert.equal(display.length, 2);
  display = nextDisplay(display, [call("b")], 5_000);
  assert.deepEqual(display.map((item) => item.call_id), ["b"]);
  display = nextDisplay(display, [], 6_000);
  assert.equal(chipState(display, 6_100), "done");
});

test("a call that expired from the live list (TTL) counts as ended", () => {
  let display = nextDisplay([], [call("a")], 0);
  display = nextDisplay(display, [], 120_000);
  assert.equal(display[0]!.endedAt, 120_000);
  assert.equal(chipState(display, 120_001), "done");
});

test("two calls: the chip stays working until both end; the linger starts from the last end", () => {
  let display = nextDisplay([], [call("a"), call("b")], 0);
  display = nextDisplay(display, [call("b")], 500);
  assert.equal(chipState(display, 600), "working");
  display = nextDisplay(display, [], 2_000);
  assert.equal(chipState(display, 2_000 + PRESENCE_LINGER_MS - CHIP_FADE_MS - 1), "done");
  assert.equal(chipState(display, 2_000 + PRESENCE_LINGER_MS - CHIP_FADE_MS), "leaving");
});

test("nextDisplayChange returns the single timer's due time", () => {
  assert.equal(nextDisplayChange([], 0), null);
  const working = nextDisplay([], [call("a")], 0);
  assert.equal(nextDisplayChange(working, 0), null);
  const done = nextDisplay(working, [], 1_000);
  assert.equal(nextDisplayChange(done, 1_000), 1_000 + PRESENCE_LINGER_MS - CHIP_FADE_MS);
  assert.equal(nextDisplayChange(done, 1_000 + PRESENCE_LINGER_MS - CHIP_FADE_MS), 1_000 + PRESENCE_LINGER_MS);
  assert.equal(nextDisplayChange(done, 1_000 + PRESENCE_LINGER_MS), null);
});
