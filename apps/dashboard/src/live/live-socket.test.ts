import assert from "node:assert/strict";
import { test } from "node:test";
import { ActivityStream, type StreamBatch } from "./activity-stream.ts";
import { foldBatch } from "./dispatch.ts";
import { LiveFeed, shouldKick, SOCKET_RETRY_MS, type SocketHandlers } from "./live-socket.ts";
import type { PresenceCall } from "./presence.ts";
import { makeEvent } from "./test-helpers.ts";
import type { ActivityPage } from "./types.ts";

function page(events: ReturnType<typeof makeEvent>[], nextSince: number, latest: number): ActivityPage {
  return { events, next_since: nextSince, latest_seq: latest, has_more: false };
}

function harness() {
  let time = 1_000_000;
  let nextHandle = 1;
  const timers = new Map<number, { at: number; cb: () => void }>();
  const visibility = new Set<() => void>();
  const doc = {
    visibilityState: "visible",
    addEventListener: (_: "visibilitychange", listener: () => void) => visibility.add(listener),
    removeEventListener: (_: "visibilitychange", listener: () => void) => visibility.delete(listener),
  };
  const sockets: { url: string; handlers: SocketHandlers; closed: number[] }[] = [];
  const polls: number[] = [];
  let respond: (since: number) => Promise<ActivityPage> = async (since) => page([], since, since);
  const setTimeoutFn = (cb: () => void, ms: number) => {
    const handle = nextHandle++;
    timers.set(handle, { at: time + ms, cb });
    return handle;
  };
  const clearTimeoutFn = (handle: unknown) => {
    timers.delete(handle as number);
  };
  const poller = new ActivityStream({
    fetchPage: async (since) => {
      polls.push(since);
      return respond(since);
    },
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
    now: () => time,
    random: () => 0.5,
    document: doc,
  });
  const feed = new LiveFeed({
    poller,
    socketUrl: (since) => `wss://x/live?since=${since}`,
    createSocket: (url, handlers) => {
      const record = { url, handlers, closed: [] as number[] };
      sockets.push(record);
      return { close: (code) => record.closed.push(code ?? 1000) };
    },
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
    now: () => time,
    document: doc,
  });
  const batches: StreamBatch[] = [];
  feed.subscribe((batch) => batches.push(batch));
  const presence: PresenceCall[][] = [];
  feed.subscribePresence((calls) => presence.push(calls));
  const flush = async () => {
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  const advance = async (ms: number) => {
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
  };
  const last = () => sockets[sockets.length - 1]!;
  const send = (frame: unknown) => last().handlers.message(JSON.stringify(frame));
  return {
    feed,
    doc,
    sockets,
    polls,
    batches,
    presence,
    flush,
    advance,
    last,
    send,
    visibility: (state: string) => {
      doc.visibilityState = state;
      for (const listener of [...visibility]) listener();
    },
    setRespond: (fn: typeof respond) => (respond = fn),
    now: () => time,
    pendingTimers: () => timers.size,
  };
}

test("socket events fold the same way as poll batches", async () => {
  const eventA = makeEvent({ seq: 1, changes: [{ kind: "preview", op: "create", id: "pv-1" }] });
  const eventB = makeEvent({ seq: 2, changes: [{ kind: "preview", op: "create", id: "pv-1" }] });
  const context = { selectedScript: "acme-web", selectedPreviewOnly: false };

  const s = harness();
  s.feed.start();
  s.last().handlers.open();
  s.send({ type: "events", events: [eventA], latest_seq: 1 });
  s.send({ type: "events", events: [eventB], latest_seq: 2 });
  assert.deepEqual(s.batches.map((batch) => batch.kind), ["initial", "live"]);
  assert.equal(s.last().url, "wss://x/live?since=0");

  const p = harness();
  p.setRespond(async (since) => (since === 0 ? page([eventA], 1, 1) : page([eventB], 2, 2)));
  p.feed.start();
  await p.advance(5_000);
  await p.advance(10_000);
  const polled = p.batches.map((batch) => batch.kind);
  assert.deepEqual(polled, ["initial", "live"]);
  assert.deepEqual([...foldBatch(s.batches[1]!.events, context)], [...foldBatch(p.batches[1]!.events, context)]);
  assert.equal(s.feed.since, 2);
});

test("fallback to polling after the open timeout keeps since", async () => {
  const h = harness();
  h.feed.start();
  h.last().handlers.open();
  h.send({ type: "events", events: [makeEvent({ seq: 4 })], latest_seq: 4 });
  h.last().handlers.close(1006);
  await h.flush();
  assert.deepEqual(h.polls, [4]);
  assert.equal(h.feed.since, 4);
  assert.equal(h.feed.status, "running");
});

test("no open within 5 s falls back to polling", async () => {
  const h = harness();
  h.feed.start();
  await h.advance(4_999);
  assert.equal(h.polls.length, 0);
  await h.advance(1);
  assert.deepEqual(h.polls, [0]);
  assert.deepEqual(h.last().closed, [1000]);
  assert.equal(h.batches[0]!.kind, "initial");
});

test("socket retry schedule is 1, 2, 5, 10, 10 min and only while visible", async () => {
  const h = harness();
  h.feed.start();
  h.last().handlers.close(1006);
  await h.flush();
  assert.equal(h.sockets.length, 1);
  assert.deepEqual(SOCKET_RETRY_MS, [60_000, 120_000, 300_000, 600_000]);
  const expected = [60_000, 120_000, 300_000, 600_000, 600_000];
  for (const [index, delay] of expected.entries()) {
    await h.advance(delay - 1);
    assert.equal(h.sockets.length, index + 1, `before retry ${index}`);
    await h.advance(1);
    assert.equal(h.sockets.length, index + 2, `retry ${index}`);
    h.last().handlers.close(1006);
    await h.flush();
  }
  // Hidden: the due retry waits for the tab to become visible.
  h.visibility("hidden");
  await h.advance(600_000);
  const hiddenCount = h.sockets.length;
  await h.advance(600_000);
  assert.equal(h.sockets.length, hiddenCount);
  h.visibility("visible");
  assert.equal(h.sockets.length, hiddenCount + 1);
});

test("polling hands back to the socket with no duplicate or lost seq", async () => {
  const h = harness();
  h.feed.start();
  h.last().handlers.open();
  h.send({ type: "events", events: [makeEvent({ seq: 1 })], latest_seq: 1 });
  h.last().handlers.close(1006);
  h.setRespond(async (since) => (since < 3 ? page([makeEvent({ seq: 2 }), makeEvent({ seq: 3 })], 3, 3) : page([], since, since)));
  await h.flush();
  assert.deepEqual(h.polls, [1]);
  await h.advance(60_000);
  assert.equal(h.sockets.length, 2);
  assert.equal(h.last().url, "wss://x/live?since=3");
  const pollsBefore = h.polls.length;
  h.last().handlers.open();
  await h.advance(60_000);
  assert.equal(h.polls.length, pollsBefore, "poller stopped");
  // The server replays seq 3 (overlap) and then 4.
  h.send({ type: "events", events: [makeEvent({ seq: 3 }), makeEvent({ seq: 4 })], latest_seq: 4 });
  const seqs = h.batches.flatMap((batch) => batch.events.map((event) => event.seq));
  assert.deepEqual(seqs, [1, 2, 3, 4]);
  assert.equal(h.feed.since, 4);
});

test("4401 close stops the feed as unauthorized and retry reconnects", async () => {
  const h = harness();
  h.feed.start();
  h.last().handlers.open();
  h.last().handlers.close(4401);
  await h.flush();
  assert.equal(h.feed.status, "stopped-unauthorized");
  assert.deepEqual(h.polls, []);
  assert.equal(h.pendingTimers(), 0);
  h.feed.retry();
  assert.equal(h.sockets.length, 2);
  assert.equal(h.feed.status, "running");
});

test("4429 falls back to polling", async () => {
  const h = harness();
  h.feed.start();
  h.last().handlers.open();
  h.last().handlers.close(4429);
  await h.flush();
  assert.deepEqual(h.polls, [0]);
  assert.equal(h.feed.status, "running");
});

test("a 401 from polling stops the feed as unauthorized", async () => {
  const h = harness();
  h.setRespond(async () => {
    throw Object.assign(new Error("no"), { status: 401 });
  });
  h.feed.start();
  h.last().handlers.close(1006);
  await h.flush();
  assert.equal(h.feed.status, "stopped-unauthorized");
});

test("gap jumps since and invalidates everything", () => {
  const h = harness();
  h.feed.start();
  h.last().handlers.open();
  h.send({ type: "events", events: [makeEvent({ seq: 1 })], latest_seq: 1 });
  h.send({ type: "gap", latest_seq: 90 });
  const batch = h.batches[h.batches.length - 1]!;
  assert.equal(batch.invalidateAll, true);
  assert.equal(h.feed.since, 90);
});

test("reset reconnects from since=0 and replaces the feed", () => {
  const h = harness();
  h.feed.start();
  h.last().handlers.open();
  h.send({ type: "events", events: [makeEvent({ seq: 50 })], latest_seq: 50 });
  h.send({ type: "reset" });
  assert.equal(h.sockets.length, 2);
  assert.equal(h.last().url, "wss://x/live?since=0");
  h.last().handlers.open();
  h.send({ type: "events", events: [makeEvent({ seq: 1 })], latest_seq: 1 });
  const batch = h.batches[h.batches.length - 1]!;
  assert.equal(batch.kind, "reset");
  assert.equal(batch.invalidateAll, true);
  assert.deepEqual(batch.events.map((event) => event.seq), [1]);
});

test("presence frames reach subscribers and stop clears them; disconnect closes the socket at once", () => {
  const h = harness();
  h.feed.start();
  h.last().handlers.open();
  const call = { call_id: "c1", tool: "workers.update_from_artifact", actor_label: "Claude", project_id: "p1", at: new Date(h.now()).toISOString() };
  h.send({ type: "presence", calls: [] });
  h.send({ type: "tool.start", ...call });
  assert.equal(h.feed.presence.length, 1);
  h.send({ type: "tool.done", call_id: "c1" });
  assert.equal(h.feed.presence.length, 0);
  h.send({ type: "tool.start", ...call });
  h.feed.stop();
  assert.deepEqual(h.last().closed, [1000]);
  assert.equal(h.feed.presence.length, 0);
});

test("a presence call expires 120 s after its start", async () => {
  const h = harness();
  h.feed.start();
  h.last().handlers.open();
  h.send({ type: "tool.start", call_id: "c1", tool: "t", actor_label: null, project_id: "p1", at: new Date(h.now()).toISOString() });
  await h.advance(119_000);
  assert.equal(h.feed.presence.length, 1);
  await h.advance(1_000);
  assert.equal(h.feed.presence.length, 0);
});

test("a socket closing 1006 falls back to polling; kick() opens a new socket with no timer advance", async () => {
  const h = harness();
  h.feed.start();
  h.last().handlers.open();
  h.last().handlers.close(1006);
  await h.flush();
  assert.equal(h.sockets.length, 1);
  assert.ok(h.polls.length > 0);
  h.feed.kick();
  assert.equal(h.sockets.length, 2);
  h.last().handlers.open();
  assert.equal(h.feed.status, "running");
});

test("kick() resets the retry backoff", async () => {
  const h = harness();
  h.feed.start();
  await h.advance(5_000);
  await h.advance(SOCKET_RETRY_MS[0]!);
  h.last().handlers.close(1006);
  h.feed.kick();
  const count = h.sockets.length;
  h.last().handlers.close(1006);
  await h.advance(SOCKET_RETRY_MS[0]! - 1);
  assert.equal(h.sockets.length, count);
  await h.advance(1);
  assert.equal(h.sockets.length, count + 1);
});

test("kick() with an open or connecting socket creates nothing", () => {
  const h = harness();
  h.feed.start();
  h.feed.kick();
  assert.equal(h.sockets.length, 1);
  h.last().handlers.open();
  h.feed.kick();
  assert.equal(h.sockets.length, 1);
});

test("kick() after a 4401 behaves like retry()", async () => {
  const h = harness();
  h.feed.start();
  h.last().handlers.open();
  h.last().handlers.close(4401);
  await h.flush();
  assert.equal(h.feed.status, "stopped-unauthorized");
  h.feed.kick();
  assert.equal(h.sockets.length, 2);
  assert.equal(h.feed.status, "running");
});

test("kick() after stop() does nothing", async () => {
  const h = harness();
  h.feed.start();
  h.feed.stop();
  h.feed.kick();
  assert.equal(h.sockets.length, 1);
  assert.equal(h.feed.status, "stopped");
});

test("kick() before start() does nothing", () => {
  const h = harness();
  h.feed.kick();
  assert.equal(h.sockets.length, 0);
});

test("shouldKick is true only when linked turns true", () => {
  assert.equal(shouldKick(undefined, true), true);
  assert.equal(shouldKick(false, true), true);
  assert.equal(shouldKick(true, true), false);
  assert.equal(shouldKick(true, false), false);
  assert.equal(shouldKick(false, false), false);
  assert.equal(shouldKick(undefined, false), false);
  assert.equal(shouldKick(undefined, undefined), false);
  assert.equal(shouldKick(true, undefined), false);
});
