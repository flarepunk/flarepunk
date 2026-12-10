import assert from "node:assert/strict";
import { test } from "node:test";
import { UPDATE_POLL_INTERVAL_MS, UPDATE_POLL_TIMEOUT_MS, updateAndReload } from "./runtime-update.ts";
import type { RuntimeHealth } from "./update-state.ts";

function harness(options: {
  before: string;
  postUpdate?: () => Promise<{ updated: boolean; version: string }>;
  health?: RuntimeHealth[];
}) {
  const events: string[] = [];
  let clock = 0;
  const sleeps: number[] = [];
  let reads = 0;
  const health = options.health ?? [];
  return {
    events,
    sleeps,
    reads: () => reads,
    deps: {
      before: options.before,
      postUpdate: options.postUpdate ?? (async () => ({ updated: true, version: "0.2.0" })),
      fetchHealth: async () => {
        const next = health[Math.min(reads, health.length - 1)] ?? null;
        reads += 1;
        return next;
      },
      now: () => clock,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        clock += ms;
      },
      stash: () => void events.push("stash"),
      reload: () => void events.push("reload"),
    },
  };
}

test("waits for /health to report the new version, then stashes and reloads", async () => {
  const t = harness({
    before: "0.1.0",
    health: [
      { version: "0.1.0", schema: 1 },
      { version: "0.1.0", schema: 1 },
      { version: "0.2.0", schema: 1 },
    ],
  });

  assert.deepEqual(await updateAndReload(t.deps), { status: "reloaded" });
  assert.equal(t.reads(), 3);
  assert.deepEqual(t.sleeps, [UPDATE_POLL_INTERVAL_MS, UPDATE_POLL_INTERVAL_MS, UPDATE_POLL_INTERVAL_MS]);
  assert.deepEqual(t.events, ["stash", "reload"], "unsaved form state is stashed before the reload");
});

test("gives up after 60 seconds and reloads nothing", async () => {
  const t = harness({ before: "0.1.0", health: [{ version: "0.1.0", schema: 1 }] });

  assert.deepEqual(await updateAndReload(t.deps), { status: "failed", code: "update_timeout" });
  assert.equal(t.sleeps.length * UPDATE_POLL_INTERVAL_MS >= UPDATE_POLL_TIMEOUT_MS, true);
  assert.deepEqual(t.events, [], "a failed update keeps the page and the user's input");
});

test("a runtime that already has the release reloads without polling", async () => {
  const t = harness({ before: "0.2.0", postUpdate: async () => ({ updated: false, version: "0.2.0" }) });

  assert.deepEqual(await updateAndReload(t.deps), { status: "reloaded" });
  assert.equal(t.reads(), 0);
  assert.deepEqual(t.events, ["stash", "reload"]);
});

test("a refused update is a failure with the runtime's code", async () => {
  const t = harness({
    before: "0.1.0",
    postUpdate: async () => {
      throw new Error("release_signature_invalid");
    },
  });

  assert.deepEqual(await updateAndReload(t.deps), { status: "failed", code: "release_signature_invalid" });
  assert.deepEqual(t.events, []);
});

test("a health read that keeps failing times out instead of reloading", async () => {
  const t = harness({ before: "0.1.0", health: [] });

  assert.deepEqual(await updateAndReload(t.deps), { status: "failed", code: "update_timeout" });
  assert.deepEqual(t.events, []);
});
