import assert from "node:assert/strict";
import { test } from "node:test";
import type { RuntimeHealth } from "../update-state.ts";
import { createUpdateCheck, UPDATE_CHECK_INTERVAL_MS, UPDATE_FOCUS_THROTTLE_MS } from "./update-check.ts";

const HEALTHY: RuntimeHealth = { version: "0.1.0", schema: 1 };

function setup(responses: (RuntimeHealth | null | Error)[]) {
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
  const seen: RuntimeHealth[] = [];
  const check = createUpdateCheck({
    fetchHealth: async () => {
      const next = responses[Math.min(fetches, responses.length - 1)]!;
      fetches += 1;
      if (next instanceof Error) throw next;
      return next;
    },
    onHealth: (health) => void seen.push(health),
    now: () => clock,
    doc,
    win,
    setInterval: (fn, ms) => ((tick = fn), (intervalMs = ms), 1),
    clearInterval: () => void (cleared = true),
  });
  return {
    check,
    doc,
    seen,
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
    stats: () => ({ fetches, intervalMs, cleared, listeners: [...listeners.values()].reduce((sum, set) => sum + set.size, 0) }),
  };
}

test("starting reads /health right away", async () => {
  const t = setup([HEALTHY]);
  t.check.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(t.stats().fetches, 1);
  assert.deepEqual(t.seen, [HEALTHY]);
});

test("the timer reads every 5 minutes while visible", async () => {
  const t = setup([HEALTHY]);
  t.check.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(t.stats().intervalMs, UPDATE_CHECK_INTERVAL_MS);
  await t.tick();
  assert.equal(t.stats().fetches, 2);
});

test("a hidden tab does not read", async () => {
  const t = setup([HEALTHY]);
  t.check.start();
  await new Promise((resolve) => setImmediate(resolve));
  t.doc.visibilityState = "hidden";
  await t.tick();
  await t.visibility();
  await t.focus();
  assert.equal(t.stats().fetches, 1);
});

test("a focus check is throttled to once a minute", async () => {
  const t = setup([HEALTHY]);
  t.check.start();
  await new Promise((resolve) => setImmediate(resolve));
  t.advance(UPDATE_FOCUS_THROTTLE_MS - 1);
  await t.focus();
  assert.equal(t.stats().fetches, 1);
  t.advance(1);
  await t.focus();
  assert.equal(t.stats().fetches, 2);
});

test("a failed read changes nothing and the next tick tries again", async () => {
  const t = setup([new Error("offline"), null, HEALTHY]);
  t.check.start();
  await new Promise((resolve) => setImmediate(resolve));
  await t.tick();
  assert.deepEqual(t.seen, []);
  await t.tick();
  assert.deepEqual(t.seen, [HEALTHY]);
  assert.equal(t.stats().fetches, 3);
});

test("stop ends the timer and the listeners", async () => {
  const t = setup([HEALTHY]);
  t.check.start();
  await new Promise((resolve) => setImmediate(resolve));
  t.check.stop();
  assert.equal(t.stats().cleared, true);
  assert.equal(t.stats().listeners, 0);
  t.advance(UPDATE_CHECK_INTERVAL_MS);
  await t.check.check();
  assert.equal(t.stats().fetches, 1);
});
