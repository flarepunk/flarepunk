import assert from "node:assert/strict";
import { test } from "node:test";
import { createVersionCheck, VERSION_INTERVAL_MS, VERSION_THROTTLE_MS } from "./version-check.ts";

function setup(responses: (string | null | Error)[], current = "a") {
  let clock = 1_000_000;
  const listeners = new Map<string, Set<() => void>>();
  const target = (extra: object = {}) => ({
    ...extra,
    addEventListener: (type: string, fn: () => void) => void (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(fn),
    removeEventListener: (type: string, fn: () => void) => void listeners.get(type)?.delete(fn),
  });
  const doc = target({ visibilityState: "visible" }) as ReturnType<typeof target> & { visibilityState: string };
  const win = target();
  let tick: (() => void) | null = null;
  let intervalMs = 0;
  let cleared = false;
  let fetches = 0;
  let stale = 0;
  const check = createVersionCheck({
    fetchVersion: async () => {
      const next = responses[Math.min(fetches, responses.length - 1)]!;
      fetches += 1;
      if (next instanceof Error) throw next;
      return next;
    },
    now: () => clock,
    current,
    onStale: () => void (stale += 1),
    doc,
    win,
    setInterval: (fn, ms) => ((tick = fn), (intervalMs = ms), 1),
    clearInterval: () => void (cleared = true),
  });
  return {
    check,
    doc,
    advance: (ms: number) => void (clock += ms),
    focus: async () => {
      for (const fn of [...(listeners.get("focus") ?? [])]) fn();
      await new Promise((resolve) => setImmediate(resolve));
    },
    visibility: async () => {
      for (const fn of [...(listeners.get("visibilitychange") ?? [])]) fn();
      await new Promise((resolve) => setImmediate(resolve));
    },
    tick: async () => {
      tick?.();
      await new Promise((resolve) => setImmediate(resolve));
    },
    stats: () => ({ fetches, stale, intervalMs, cleared, listeners: [...listeners.values()].reduce((sum, set) => sum + set.size, 0) }),
  };
}

test("focus checks are throttled to once per 5 minutes", async () => {
  const t = setup(["a"]);
  t.check.start();
  t.advance(VERSION_THROTTLE_MS - 1);
  await t.focus();
  assert.equal(t.stats().fetches, 0);
  t.advance(1);
  await t.focus();
  assert.equal(t.stats().fetches, 1);
  await t.visibility();
  await t.focus();
  assert.equal(t.stats().fetches, 1);
  t.advance(VERSION_THROTTLE_MS);
  await t.visibility();
  assert.equal(t.stats().fetches, 2);
});

test("a hidden tab does not check on events or on the timer", async () => {
  const t = setup(["a"]);
  t.check.start();
  t.doc.visibilityState = "hidden";
  t.advance(VERSION_THROTTLE_MS);
  await t.visibility();
  await t.tick();
  assert.equal(t.stats().fetches, 0);
});

test("a 30 minute timer checks while visible", async () => {
  const t = setup(["a"]);
  t.check.start();
  assert.equal(t.stats().intervalMs, VERSION_INTERVAL_MS);
  await t.tick();
  assert.equal(t.stats().fetches, 1);
});

test("a different build id calls onStale once and stops all checking", async () => {
  const t = setup(["b"]);
  t.check.start();
  await t.tick();
  assert.equal(t.stats().stale, 1);
  assert.equal(t.stats().cleared, true);
  assert.equal(t.stats().listeners, 0);
  t.advance(VERSION_THROTTLE_MS * 2);
  await t.focus();
  await t.tick();
  await t.check.check();
  assert.equal(t.stats().fetches, 1);
  assert.equal(t.stats().stale, 1);
});

test("errors and non-JSON responses are ignored with no retry loop", async () => {
  const t = setup([new Error("offline"), null, "a"]);
  t.check.start();
  await t.tick();
  await t.tick();
  assert.equal(t.stats().stale, 0);
  assert.equal(t.stats().fetches, 2);
  await t.tick();
  assert.equal(t.stats().stale, 0);
});

test("the same build id does nothing", async () => {
  const t = setup(["a"]);
  t.check.start();
  await t.tick();
  assert.equal(t.stats().stale, 0);
  assert.equal(t.stats().cleared, false);
});
