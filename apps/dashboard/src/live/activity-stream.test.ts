import assert from "node:assert/strict";
import { test } from "node:test";
import { ActivityStream, shouldKick, type StreamBatch } from "./activity-stream.ts";
import { makeEvent } from "./test-helpers.ts";
import type { ActivityPage } from "./types.ts";

function harness(options: { random?: () => number; visibleMs?: number } = {}) {
  let time = 1_000_000;
  let nextHandle = 1;
  const timers = new Map<number, { at: number; cb: () => void }>();
  const listeners = new Set<() => void>();
  const doc = {
    visibilityState: "visible",
    addEventListener: (_: "visibilitychange", listener: () => void) => listeners.add(listener),
    removeEventListener: (_: "visibilitychange", listener: () => void) => listeners.delete(listener),
  };
  const calls: { since: number; signal: AbortSignal }[] = [];
  let respond: (since: number, signal: AbortSignal) => Promise<ActivityPage> = async (since) => page([], since, since);
  let inFlight = 0;
  let maxInFlight = 0;
  const stream = new ActivityStream({
    fetchPage: async (since, signal) => {
      calls.push({ since, signal });
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        return await respond(since, signal);
      } finally {
        inFlight--;
      }
    },
    setTimeout: (cb, ms) => {
      const handle = nextHandle++;
      timers.set(handle, { at: time + ms, cb });
      return handle;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number);
    },
    visibleMs: options.visibleMs,
    now: () => time,
    random: options.random ?? (() => 0.5),
    document: doc,
  });
  const batches: StreamBatch[] = [];
  stream.subscribe((batch) => batches.push(batch));
  const flush = async () => {
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  return {
    stream,
    doc,
    calls,
    batches,
    flush,
    setRespond: (fn: typeof respond) => (respond = fn),
    maxInFlight: () => maxInFlight,
    pending: () => [...timers.values()].map((timer) => timer.at - time),
    setVisibility: async (state: string) => {
      doc.visibilityState = state;
      for (const listener of [...listeners]) listener();
      await flush();
    },
    advance: async (ms: number) => {
      const target = time + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        time = Math.max(time, due[1].at);
        due[1].cb();
        await flush();
      }
      time = target;
    },
  };
}

function page(events: ReturnType<typeof makeEvent>[], nextSince: number, latest: number, hasMore = false): ActivityPage {
  return { events, next_since: nextSince, latest_seq: latest, has_more: hasMore };
}

test("first poll is an initial batch and sets since", async () => {
  const h = harness();
  h.setRespond(async () => page([makeEvent({ seq: 7 })], 7, 7));
  h.stream.start();
  await h.flush();
  assert.equal(h.batches.length, 1);
  assert.equal(h.batches[0]!.kind, "initial");
  assert.equal(h.stream.since, 7);
  assert.equal(h.stream.status, "running");
  assert.deepEqual(h.calls.map((call) => call.since), [0]);
});

test("visible cadence is 10 s, then live batches carry events", async () => {
  const h = harness();
  h.stream.start();
  await h.flush();
  assert.deepEqual(h.pending(), [10_000]);
  h.setRespond(async () => page([makeEvent({ seq: 1 })], 1, 1));
  await h.advance(10_000);
  assert.equal(h.batches[1]!.kind, "live");
  assert.equal(h.batches[1]!.hidden, false);
  assert.equal(h.stream.since, 1);
  assert.deepEqual(h.calls.map((call) => call.since), [0, 0]);
});

test("empty polls emit no batch", async () => {
  const h = harness();
  h.stream.start();
  await h.flush();
  await h.advance(10_000);
  assert.equal(h.batches.length, 1);
});

test("after 5 minutes without events the cadence slows to 30 s, and any event restores 10 s", async () => {
  const h = harness();
  h.stream.start();
  await h.flush();
  await h.advance(300_000);
  assert.deepEqual(h.pending(), [30_000]);
  h.setRespond(async () => page([makeEvent({ seq: 1 })], 1, 1));
  await h.advance(30_000);
  assert.deepEqual(h.pending(), [10_000]);
});

test("a fixed visible cadence polls every 5 s and never slows down (runtime mode)", async () => {
  const h = harness({ visibleMs: 5_000 });
  h.setRespond(async (since) => page([makeEvent({ seq: since + 1 })], since + 1, since + 1));
  h.stream.start();
  await h.flush();
  assert.deepEqual(h.pending(), [5_000]);
  await h.advance(5_000);
  assert.equal(h.batches[1]!.kind, "live");
  assert.deepEqual(h.pending(), [5_000]);
  // Well past the 5 minute idle mark the cadence stays at 5 s.
  await h.advance(600_000);
  assert.deepEqual(h.pending(), [5_000]);
  // Hidden still backs off; the fixed cadence is for a visible tab only.
  await h.setVisibility("hidden");
  assert.deepEqual(h.pending(), [60_000]);
});

test("hidden cadence is 60 s and the batch is flagged hidden", async () => {
  const h = harness();
  h.stream.start();
  await h.flush();
  await h.setVisibility("hidden");
  assert.deepEqual(h.pending(), [60_000]);
  h.setRespond(async () => page([makeEvent({ seq: 1 })], 1, 1));
  await h.advance(60_000);
  assert.equal(h.batches[1]!.hidden, true);
});

test("becoming visible polls at once and cancels the pending timer", async () => {
  const h = harness();
  h.stream.start();
  await h.flush();
  await h.setVisibility("hidden");
  const before = h.calls.length;
  await h.setVisibility("visible");
  assert.equal(h.calls.length, before + 1);
  assert.deepEqual(h.pending(), [10_000]);
});

test("jitter stays within ±20%", async () => {
  const low = harness({ random: () => 0 });
  low.stream.start();
  await low.flush();
  assert.deepEqual(low.pending(), [8_000]);
  const high = harness({ random: () => 1 });
  high.stream.start();
  await high.flush();
  assert.deepEqual(high.pending(), [12_000]);
});

test("never more than one request in flight, even on visibility changes", async () => {
  const h = harness();
  let release: () => void = () => undefined;
  h.setRespond(
    (since) =>
      new Promise((resolve) => {
        release = () => resolve(page([], since, since));
      }),
  );
  h.stream.start();
  await h.flush();
  await h.setVisibility("hidden");
  await h.setVisibility("visible");
  await h.setVisibility("visible");
  assert.equal(h.calls.length, 1);
  release();
  await h.flush();
  assert.equal(h.maxInFlight(), 1);
  assert.equal(h.pending().length, 1);
});

test("stop aborts the in-flight request and clears timers", async () => {
  const h = harness();
  h.setRespond(() => new Promise(() => undefined));
  h.stream.start();
  await h.flush();
  h.stream.stop();
  assert.equal(h.calls[0]!.signal.aborted, true);
  assert.deepEqual(h.pending(), []);
  assert.equal(h.stream.status, "stopped");
});

test("network and 5xx errors back off 10, 20, 40, 120 s and recover", async () => {
  const h = harness();
  h.setRespond(async () => {
    throw Object.assign(new Error("x"), { status: 503 });
  });
  h.stream.start();
  await h.flush();
  assert.deepEqual(h.pending(), [10_000]);
  await h.advance(10_000);
  assert.deepEqual(h.pending(), [20_000]);
  await h.advance(20_000);
  assert.deepEqual(h.pending(), [40_000]);
  await h.advance(40_000);
  assert.deepEqual(h.pending(), [120_000]);
  await h.advance(120_000);
  assert.deepEqual(h.pending(), [120_000]);
  h.setRespond(async (since) => page([], since, since));
  await h.advance(120_000);
  // 5 minutes have passed with no events, so the recovered cadence is the idle 30 s.
  assert.deepEqual(h.pending(), [30_000]);
  assert.equal(h.stream.status, "running");
});

test("a 401 stops the stream and sets stopped-unauthorized; start restarts it", async () => {
  const h = harness();
  h.setRespond(async () => {
    throw Object.assign(new Error("not_connected"), { status: 401 });
  });
  h.stream.start();
  await h.flush();
  assert.equal(h.stream.status, "stopped-unauthorized");
  assert.deepEqual(h.pending(), []);
  await h.advance(300_000);
  assert.equal(h.calls.length, 1);
  h.setRespond(async (since) => page([makeEvent({ seq: 3 })], 3, 3));
  h.stream.start();
  await h.flush();
  assert.equal(h.stream.status, "running");
  assert.equal(h.batches[0]!.kind, "initial");
});

test("gap: pages while has_more, then jumps to latest_seq after 5 pages and invalidates all", async () => {
  const h = harness();
  h.stream.start();
  await h.flush();
  h.setRespond(async (since) => page([makeEvent({ seq: since + 1 })], since + 1, 1000, true));
  await h.advance(10_000);
  assert.deepEqual(h.calls.map((call) => call.since), [0, 0, 1, 2, 3, 4]);
  const batch = h.batches[1]!;
  assert.equal(batch.kind, "catchup");
  assert.equal(batch.invalidateAll, true);
  assert.equal(h.stream.since, 1000);
});

test("catch-up that finishes within 5 pages is a catchup batch without invalidateAll", async () => {
  const h = harness();
  h.stream.start();
  await h.flush();
  h.setRespond(async (since) => (since < 2 ? page([makeEvent({ seq: since + 1 })], since + 1, 3, true) : page([makeEvent({ seq: 3 })], 3, 3)));
  await h.advance(10_000);
  const batch = h.batches[1]!;
  assert.equal(batch.kind, "catchup");
  assert.equal(batch.invalidateAll, false);
  assert.equal(batch.events.length, 3);
  assert.equal(h.stream.since, 3);
});

test("reset: since > latest_seq reloads from 0, invalidates all, flagged reset", async () => {
  const h = harness();
  h.setRespond(async () => page([makeEvent({ seq: 50 })], 50, 50));
  h.stream.start();
  await h.flush();
  h.setRespond(async (since) => (since === 0 ? page([makeEvent({ seq: 2 })], 2, 2) : page([], since, 2)));
  await h.advance(10_000);
  assert.deepEqual(h.calls.map((call) => call.since), [0, 50, 0]);
  const batch = h.batches[1]!;
  assert.equal(batch.kind, "reset");
  assert.equal(batch.invalidateAll, true);
  assert.equal(batch.events.length, 1);
  assert.equal(h.stream.since, 2);
});

test("unsubscribe stops delivery", async () => {
  const h = harness();
  const seen: StreamBatch[] = [];
  const off = h.stream.subscribe((batch) => seen.push(batch));
  off();
  h.stream.start();
  await h.flush();
  assert.equal(seen.length, 0);
});

function unauthorized(): Error & { status: number } {
  return Object.assign(new Error("unauthorized"), { status: 401 });
}

test("retry while running or stopped is a no-op", async () => {
  const h = harness();
  h.stream.retry();
  await h.flush();
  assert.equal(h.calls.length, 0);
  h.stream.start();
  await h.flush();
  h.stream.retry();
  await h.flush();
  assert.equal(h.calls.length, 1);
  assert.equal(h.stream.status, "running");
});

test("retry after a 401 makes one request; success resumes polling", async () => {
  const h = harness();
  h.setRespond(async () => {
    throw unauthorized();
  });
  h.stream.start();
  await h.flush();
  assert.equal(h.stream.status, "stopped-unauthorized");
  h.setRespond(async (since) => page([makeEvent({ seq: 4 })], 4, 4));
  h.stream.retry();
  await h.flush();
  assert.equal(h.calls.length, 2);
  assert.equal(h.stream.status, "running");
  assert.equal(h.batches.length, 1);
  await h.advance(10_000);
  assert.equal(h.calls.length, 3);
});

test("a second 401 on retry stays stopped with no further requests", async () => {
  const h = harness();
  h.setRespond(async () => {
    throw unauthorized();
  });
  h.stream.start();
  await h.flush();
  h.stream.retry();
  await h.flush();
  assert.equal(h.stream.status, "stopped-unauthorized");
  assert.equal(h.calls.length, 2);
  await h.advance(10 * 60_000);
  assert.equal(h.calls.length, 2);
  assert.equal(h.pending().length, 0);
});

test("start(since) resumes from the given cursor instead of resetting", async () => {
  const h = harness();
  h.setRespond(async (since) => page([makeEvent({ seq: since + 1 })], since + 1, since + 1));
  h.stream.start(7);
  await h.flush();
  assert.deepEqual(h.calls.map((call) => call.since), [7]);
  assert.equal(h.stream.since, 8);
  assert.equal(h.batches[0]!.kind, "live");
});

test("a feed that a 401 stopped is only kicked when the connection becomes linked", () => {
  assert.equal(shouldKick(undefined, true), true, "the first linked status kicks a feed stopped by a 401");
  assert.equal(shouldKick(false, true), true, "linking after an unlinked session kicks it");
  assert.equal(shouldKick(true, true), false, "an already linked session has nothing to retry");
  assert.equal(shouldKick(undefined, false), false);
  assert.equal(shouldKick(undefined, undefined), false);
});
