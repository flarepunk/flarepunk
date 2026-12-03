import assert from "node:assert/strict";
import { test } from "node:test";
import { closeGlow, dropFaded, GLOW_FADE_OUT_MS, GLOW_MAX_MS, glowForToasts, glowPhase, nextGlowDrop, openGlow, type GlowEntry } from "./glow-lifecycle.ts";
import { TOAST_MS, planToasts, type Toast } from "./toast-policy.ts";
import { makeEvent } from "./test-helpers.ts";
import type { CloudProject } from "./types.ts";

const none = { resourceIds: [], previewNames: [] };

test("GLOW_MAX_MS is the toast time plus 5 s", () => {
  assert.equal(GLOW_MAX_MS, TOAST_MS + 5_000);
  assert.equal(GLOW_FADE_OUT_MS, 400);
});

test("open adds an entry; opening the same key merges targets and returns it to in", () => {
  let entries = openGlow([], "t1", { resourceIds: ["a"], previewNames: [] }, 100);
  assert.deepEqual(entries, [{ key: "t1", resourceIds: ["a"], previewNames: [], phase: "in", since: 100 }]);
  entries = closeGlow(entries, "t1", 200);
  entries = openGlow(entries, "t1", { resourceIds: ["a", "b"], previewNames: ["p"] }, 300);
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0], { key: "t1", resourceIds: ["a", "b"], previewNames: ["p"], phase: "in", since: 300 });
});

test("close sets out and stamps the time; it ignores unknown keys and entries already fading", () => {
  const open = openGlow([], "t1", { resourceIds: ["a"], previewNames: [] }, 100);
  const closed = closeGlow(open, "t1", 500);
  assert.equal(closed[0]!.phase, "out");
  assert.equal(closed[0]!.since, 500);
  assert.deepEqual(closeGlow(open, "nope", 500), open);
  assert.equal(closeGlow(closed, "t1", 900)[0]!.since, 500);
});

test("an out entry is dropped at 400 ms, an in entry only at the safety limit", () => {
  const entries: GlowEntry[] = closeGlow(openGlow(openGlow([], "a", { resourceIds: ["x"], previewNames: [] }, 0), "b", { resourceIds: ["y"], previewNames: [] }, 0), "a", 1_000);
  assert.equal(dropFaded(entries, 1_000 + GLOW_FADE_OUT_MS - 1).length, 2);
  assert.deepEqual(dropFaded(entries, 1_000 + GLOW_FADE_OUT_MS).map((entry) => entry.key), ["b"]);
  assert.deepEqual(dropFaded(entries, GLOW_MAX_MS - 1).map((entry) => entry.key), ["b"]);
  assert.deepEqual(dropFaded(entries, GLOW_MAX_MS), []);
});

test("nextGlowDrop gives the earliest due time", () => {
  assert.equal(nextGlowDrop([]), null);
  const entries = closeGlow(openGlow(openGlow([], "a", { resourceIds: ["x"], previewNames: [] }, 0), "b", { resourceIds: ["y"], previewNames: [] }, 0), "a", 1_000);
  assert.equal(nextGlowDrop(entries), 1_400);
});

test("in beats out for the same target; unknown targets are null", () => {
  let entries = openGlow([], "a", { resourceIds: ["x"], previewNames: ["p"] }, 0);
  entries = closeGlow(entries, "a", 10);
  assert.equal(glowPhase(entries, { resourceId: "x" }), "out");
  entries = openGlow(entries, "b", { resourceIds: ["x"], previewNames: [] }, 20);
  assert.equal(glowPhase(entries, { resourceId: "x" }), "in");
  assert.equal(glowPhase(entries, { previewName: "p" }), "out");
  assert.equal(glowPhase(entries, { resourceId: "z" }), null);
  assert.equal(glowPhase([], { previewName: "p" }), null);
  assert.deepEqual(openGlow([], "e", none, 0).length, 1);
});

const projects: CloudProject[] = [
  {
    id: "proj-1",
    name: "Acme",
    mode: "preview",
    primary_script: "acme-web",
    resources: [{ id: "r1", kind: "d1", label: null, cloudflare_id: "cf-db-1" }],
    previews: [{ id: "pv-1", name: "fp-x", url: null }],
  },
];

test("glowForToasts: the glow stays while its toast is open and fades only after the close", () => {
  const event = makeEvent({ changes: [{ kind: "resource", op: "attach", id: "r1" }] });
  const plan = planToasts({ kind: "live", events: [event], hidden: false, awayCount: 0, recent: [], now: 1_000 });
  const toast = plan.visible[0]!;
  let entries = glowForToasts([], { shown: plan.visible, closedIds: [], events: [event], projects, now: 1_000 });
  assert.equal(glowPhase(entries, { resourceId: "cf-db-1" }), "in");
  // The whole toast time passes with no close: the entry is still there and still `in`.
  entries = dropFaded(entries, 1_000 + TOAST_MS);
  assert.equal(glowPhase(entries, { resourceId: "cf-db-1" }), "in");
  entries = glowForToasts(entries, { shown: [], closedIds: [toast.id], events: [], projects, now: 1_000 + TOAST_MS });
  assert.equal(glowPhase(entries, { resourceId: "cf-db-1" }), "out");
  entries = dropFaded(entries, 1_000 + TOAST_MS + GLOW_FADE_OUT_MS);
  assert.equal(glowPhase(entries, { resourceId: "cf-db-1" }), null);
});

test("glowForToasts: a merged toast adds its new targets, a toast with no targets or no events opens nothing", () => {
  const first = makeEvent({ changes: [{ kind: "resource", op: "attach", id: "r1" }] });
  const second = makeEvent({ changes: [{ kind: "preview", op: "create", id: "pv-1" }] });
  const one = planToasts({ kind: "live", events: [first], hidden: false, awayCount: 0, recent: [], now: 1_000 });
  let entries = glowForToasts([], { shown: one.visible, closedIds: [], events: [first], projects, now: 1_000 });
  const two = planToasts({ kind: "live", events: [second], hidden: false, awayCount: 0, recent: one.visible, now: 2_000 });
  assert.equal(two.visible[0]!.id, one.visible[0]!.id);
  entries = glowForToasts(entries, { shown: two.visible, closedIds: [], events: [second], projects, now: 2_000 });
  assert.equal(entries.length, 1);
  assert.equal(glowPhase(entries, { resourceId: "cf-db-1" }), "in");
  assert.equal(glowPhase(entries, { previewName: "fp-x" }), "in");

  const away: Toast = { ...one.visible[0]!, id: "away", seqs: [] };
  assert.deepEqual(glowForToasts([], { shown: [away], closedIds: [], events: [first], projects, now: 1 }), []);
  assert.deepEqual(glowForToasts([], { shown: one.visible, closedIds: [], events: [], projects, now: 1 }), []);
});
