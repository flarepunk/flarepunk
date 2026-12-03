import assert from "node:assert/strict";
import { test } from "node:test";
import type { ActivityFeed } from "./activity-stream.ts";
import { bindRetryTriggers, RETRY_THROTTLE_MS } from "./retry-triggers.ts";

function harness(status: ActivityFeed["status"] = "stopped-unauthorized") {
  let time = 1_000_000;
  const visibility = new Set<() => void>();
  const focus = new Set<() => void>();
  const message = new Set<(event: { origin: string; data: unknown }) => void>();
  const doc = {
    visibilityState: "visible",
    addEventListener: (_: "visibilitychange", listener: () => void) => visibility.add(listener),
    removeEventListener: (_: "visibilitychange", listener: () => void) => visibility.delete(listener),
  };
  const win = {
    addEventListener(type: "focus" | "message", listener: (() => void) | ((event: { origin: string; data: unknown }) => void)) {
      if (type === "focus") focus.add(listener as () => void);
      else message.add(listener as (event: { origin: string; data: unknown }) => void);
    },
    removeEventListener(type: "focus" | "message", listener: (() => void) | ((event: { origin: string; data: unknown }) => void)) {
      if (type === "focus") focus.delete(listener as () => void);
      else message.delete(listener as (event: { origin: string; data: unknown }) => void);
    },
  };
  const feed = { status, requests: 0, kicks: 0, retry() { this.requests += 1; }, kick() { this.kicks += 1; } };
  const unbind = bindRetryTriggers({
    feed,
    document: doc,
    window: win,
    now: () => time,
    isOAuthSuccess: (event) => event.origin === "https://app" && (event.data as { ok?: boolean }).ok === true,
  });
  return {
    feed,
    unbind,
    counts: () => [visibility.size, focus.size, message.size],
    focus: () => focus.forEach((listener) => listener()),
    show: () => visibility.forEach((listener) => listener()),
    post: (data: unknown, origin = "https://app") => message.forEach((listener) => listener({ origin, data })),
    advance: (ms: number) => void (time += ms),
    hide: () => void (doc.visibilityState = "hidden"),
  };
}

test("a stopped stream retries once on focus", () => {
  const h = harness();
  h.focus();
  assert.equal(h.feed.requests, 1);
});

test("two focus events within 60 s make one request; one after 60 s makes another", () => {
  const h = harness();
  h.focus();
  h.advance(RETRY_THROTTLE_MS - 1);
  h.focus();
  h.show();
  assert.equal(h.feed.requests, 1);
  h.advance(1);
  h.focus();
  assert.equal(h.feed.requests, 2);
});

test("becoming hidden does not retry", () => {
  const h = harness();
  h.hide();
  h.show();
  assert.equal(h.feed.requests, 0);
});

test("the OAuth popup message kicks the feed, even inside the throttle and while running", () => {
  const h = harness();
  h.focus();
  h.post({ ok: true });
  assert.equal(h.feed.requests, 1);
  assert.equal(h.feed.kicks, 1);
  const running = harness("running");
  running.post({ ok: true });
  assert.equal(running.feed.kicks, 1);
  assert.equal(running.feed.requests, 0);
});

test("messages that are not an OAuth success are ignored", () => {
  const h = harness();
  h.post({ ok: false });
  h.post({ ok: true }, "https://evil");
  assert.equal(h.feed.requests, 0);
  assert.equal(h.feed.kicks, 0);
});

test("focus and visibility never retry while the feed is running, and unbinding removes every listener", () => {
  const h = harness("running");
  h.focus();
  h.show();
  assert.equal(h.feed.requests, 0);
  assert.deepEqual(h.counts(), [1, 1, 1]);
  h.unbind();
  assert.deepEqual(h.counts(), [0, 0, 0]);
});
