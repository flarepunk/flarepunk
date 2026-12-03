import assert from "node:assert/strict";
import { test } from "node:test";
import { createInvalidator, createRequestIdFilter, foldBatch, storeKeysFor } from "./dispatch.ts";
import { makeEvent } from "./test-helpers.ts";
import type { StoreKey } from "./types.ts";

const selected = { selectedScript: "acme-web", selectedPreviewOnly: true };
const notPreviewOnly = { selectedScript: "acme-web", selectedPreviewOnly: false };
const keys = (set: Set<StoreKey>) => [...set].sort();

test("project create refetches cloudProjects only", () => {
  const event = makeEvent({ tool: "projects.create", changes: [{ kind: "project", op: "create", id: "p" }] });
  assert.deepEqual(keys(storeKeysFor(event, selected)), ["cloudProjects"]);
});

test("project repoint refetches cloudProjects only", () => {
  const event = makeEvent({ tool: "projects.repoint", changes: [{ kind: "project", op: "repoint", id: "p" }] });
  assert.deepEqual(keys(storeKeysFor(event, selected)), ["cloudProjects"]);
});

for (const op of ["create", "attach", "detach"]) {
  test(`resource ${op} refetches cloudProjects only`, () => {
    const event = makeEvent({ changes: [{ kind: "resource", op, id: "r" }] });
    assert.deepEqual(keys(storeKeysFor(event, selected)), ["cloudProjects"]);
  });
}

for (const op of ["create", "update", "delete"]) {
  test(`preview ${op} on the selected Worker refetches projects, previews and graph`, () => {
    const event = makeEvent({ changes: [{ kind: "preview", op, id: "pv" }] });
    assert.deepEqual(keys(storeKeysFor(event, selected)), ["cloudProjects", "graph", "previewList"]);
  });
}

test("preview on the selected, non-preview-only Worker refetches projects and previews but not the graph", () => {
  for (const op of ["create", "update", "delete"]) {
    const event = makeEvent({ changes: [{ kind: "preview", op, id: "pv" }] });
    assert.deepEqual(keys(storeKeysFor(event, notPreviewOnly)), ["cloudProjects", "previewList"]);
  }
});

test("preview on a non-selected Worker does not touch the graph or preview list", () => {
  const event = makeEvent({ project: { id: "p2", name: "Other", primary_script: "other-api" } });
  assert.deepEqual(keys(storeKeysFor(event, selected)), ["cloudProjects"]);
});

test("preview with no selected Worker or no primary_script only refetches cloudProjects", () => {
  assert.deepEqual(keys(storeKeysFor(makeEvent(), { selectedScript: null, selectedPreviewOnly: false })), ["cloudProjects"]);
  assert.deepEqual(keys(storeKeysFor(makeEvent({ project: null }), selected)), ["cloudProjects"]);
});

test("reads and tool.error without changes refetch nothing", () => {
  assert.equal(storeKeysFor(makeEvent({ tool: "projects.list", changes: [] }), selected).size, 0);
  assert.equal(storeKeysFor(makeEvent({ event: "tool.error", changes: [] }), selected).size, 0);
});

test("tool.error carrying a preview create change still invalidates (failed upload leaves a preview)", () => {
  const event = makeEvent({ event: "tool.error" });
  assert.deepEqual(keys(storeKeysFor(event, selected)), ["cloudProjects", "graph", "previewList"]);
});

test("foldBatch gives one entry per store for many events", () => {
  const events = [makeEvent(), makeEvent(), makeEvent({ changes: [{ kind: "resource", op: "attach", id: "r" }] }), makeEvent({ changes: [] })];
  assert.deepEqual(keys(foldBatch(events, selected)), ["cloudProjects", "graph", "previewList"]);
  assert.equal(foldBatch([], selected).size, 0);
});

test("request-id suppression skips non-agent events with a remembered id", () => {
  const filter = createRequestIdFilter();
  filter.remember("req-1");
  const own = makeEvent({ actor_kind: "user", event: "ui.update", request_id: "req-1" });
  const foreign = makeEvent({ actor_kind: "user", request_id: "req-2" });
  assert.equal(filter.suppresses(own), true);
  assert.equal(filter.suppresses(foreign), false);
  assert.equal(foldBatch([own], selected, filter).size, 0);
  assert.equal(foldBatch([foreign], selected, filter).size, 3);
});

test("agent events are never suppressed even with a remembered id", () => {
  const filter = createRequestIdFilter();
  filter.remember("req-1");
  const agent = makeEvent({ actor_kind: "agent", request_id: "req-1" });
  assert.equal(filter.suppresses(agent), false);
  assert.equal(foldBatch([agent], selected, filter).size, 3);
});

test("request-id memory keeps only the last 50 ids", () => {
  const filter = createRequestIdFilter();
  for (let i = 0; i < 51; i++) filter.remember(`id-${i}`);
  const probe = (id: string) => filter.suppresses(makeEvent({ actor_kind: "user", request_id: id }));
  assert.equal(probe("id-0"), false);
  assert.equal(probe("id-1"), true);
  assert.equal(probe("id-50"), true);
});

test("invalidator debounces 500 ms and runs once with the union", () => {
  const timers: { cb: () => void; ms: number; live: boolean }[] = [];
  const runs: StoreKey[][] = [];
  const invalidator = createInvalidator({
    run: (set) => runs.push(keys(set)),
    setTimeout: (cb, ms) => {
      timers.push({ cb, ms, live: true });
      return timers.length - 1;
    },
    clearTimeout: (handle) => {
      timers[handle as number]!.live = false;
    },
  });
  invalidator.request(["cloudProjects"]);
  invalidator.request(["graph", "cloudProjects"]);
  assert.equal(timers.length, 1);
  assert.equal(timers[0]!.ms, 500);
  timers[0]!.cb();
  assert.deepEqual(runs, [["cloudProjects", "graph"]]);
  invalidator.request([]);
  assert.equal(timers.length, 1);
  invalidator.request(["previewList"]);
  assert.equal(timers.length, 2);
  invalidator.cancel();
  assert.equal(timers[1]!.live, false);
});
