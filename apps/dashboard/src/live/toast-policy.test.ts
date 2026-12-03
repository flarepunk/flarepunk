import assert from "node:assert/strict";
import { test } from "node:test";
import { isMerge, MERGE_WINDOW_MS, planReturn, updateToast, planToasts, toastAddOrder, TOAST_MS, type Toast, type ToastInput } from "./toast-policy.ts";
import { makeEvent } from "./test-helpers.ts";

function input(overrides: Partial<ToastInput>): ToastInput {
  return { kind: "live", events: [], hidden: false, awayCount: 0, recent: [], now: 1_000_000, ...overrides };
}

test("an agent tool.end with changes toasts the summary with the actor", () => {
  const plan = planToasts(input({ events: [makeEvent()] }));
  assert.equal(plan.visible.length, 1);
  assert.equal(plan.visible[0]!.text, "Claude: Created preview fp-x of acme-web");
  assert.equal(plan.visible[0]!.variant, "info");
});

test("an agent tool.error toasts in the error variant", () => {
  const plan = planToasts(input({ events: [makeEvent({ event: "tool.error", changes: [], summary: "Refused: not managed" })] }));
  assert.equal(plan.visible[0]!.variant, "error");
  assert.equal(plan.visible[0]!.text, "Claude: Refused: not managed");
});

test("reads, tool.start, non-agent rows never toast", () => {
  const events = [
    makeEvent({ tool: "projects.list", changes: [] }),
    makeEvent({ event: "tool.start" }),
    makeEvent({ actor_kind: "user" }),
  ];
  assert.equal(planToasts(input({ events })).visible.length, 0);
});

test("initial, catchup and reset batches never toast", () => {
  for (const kind of ["initial", "catchup", "reset"] as const) {
    assert.equal(planToasts(input({ kind, events: [makeEvent()] })).visible.length, 0, kind);
  }
});

test("hidden batches are counted, not shown", () => {
  const plan = planToasts(input({ hidden: true, awayCount: 1, events: [makeEvent(), makeEvent({ tool: "projects.list", changes: [] }), makeEvent({ event: "tool.error", changes: [] })] }));
  assert.equal(plan.visible.length, 0);
  assert.equal(plan.awayCount, 3);
});

test("hidden catchup and initial batches are not counted", () => {
  assert.equal(planToasts(input({ kind: "catchup", hidden: true, events: [makeEvent()] })).awayCount, 0);
});

test("on return one 'N agent changes while you were away' toast", () => {
  const plan = planReturn({ awayCount: 4, recent: [], now: 5 });
  assert.equal(plan.visible.length, 1);
  assert.equal(plan.visible[0]!.text, "4 agent changes while you were away");
  assert.equal(plan.awayCount, 0);
  assert.equal(planReturn({ awayCount: 0, recent: [], now: 5 }).visible.length, 0);
});

test("a visible live batch after being away also flushes the away toast", () => {
  const plan = planToasts(input({ awayCount: 2, events: [makeEvent()] }));
  assert.equal(plan.visible.length, 2);
  assert.equal(plan.awayCount, 0);
  assert.ok(plan.visible.some((toast) => toast.text === "2 agent changes while you were away"));
});

test("same actor+tool+project within 10 s merge into 'Actor: N changes'", () => {
  const first = planToasts(input({ events: [makeEvent()], now: 1000 }));
  const second = planToasts(input({ events: [makeEvent()], recent: first.visible, now: 1000 + 9_000 }));
  assert.equal(second.visible.length, 1);
  assert.equal(second.visible[0]!.text, "Claude: 2 changes");
  assert.equal(second.visible[0]!.id, first.visible[0]!.id);
});

test("merging also works inside one batch", () => {
  const plan = planToasts(input({ events: [makeEvent(), makeEvent(), makeEvent()] }));
  assert.equal(plan.visible.length, 1);
  assert.equal(plan.visible[0]!.text, "Claude: 3 changes");
});

test("no merge after 10 s, or for a different tool or project", () => {
  const first = planToasts(input({ events: [makeEvent()], now: 1000 })).visible;
  assert.equal(planToasts(input({ events: [makeEvent()], recent: first, now: 1000 + 10_001 })).visible.length, 2);
  assert.equal(planToasts(input({ events: [makeEvent({ tool: "previews.delete" })], recent: first, now: 2000 })).visible.length, 2);
  assert.equal(planToasts(input({ events: [makeEvent({ project: { id: "p9", name: "N", primary_script: null } })], recent: first, now: 2000 })).visible.length, 2);
});

test("a batch of more than 3 becomes one toast", () => {
  const events = [1, 2, 3, 4].map((n) => makeEvent({ tool: `t${n}` }));
  const plan = planToasts(input({ events }));
  assert.equal(plan.visible.length, 1);
  assert.equal(plan.visible[0]!.text, "4 agent changes");
});

test("a batch of exactly 3 distinct events shows 3 toasts, newest first", () => {
  const events = [1, 2, 3].map((n) => makeEvent({ tool: `t${n}`, summary: `s${n}` }));
  const plan = planToasts(input({ events }));
  assert.deepEqual(plan.visible.map((toast) => toast.text), ["Claude: s3", "Claude: s2", "Claude: s1"]);
});

test("at most 3 stay visible, newest first, oldest dropped", () => {
  let recent: Toast[] = [];
  for (let n = 1; n <= 4; n++) {
    recent = planToasts(input({ events: [makeEvent({ tool: `t${n}`, summary: `s${n}` })], recent, now: 1000 * n * 20 })).visible;
  }
  assert.deepEqual(recent.map((toast) => toast.text), ["Claude: s4", "Claude: s3", "Claude: s2"]);
});

test("text stays plain: markup in summaries is passed through untouched as a string", () => {
  const plan = planToasts(input({ events: [makeEvent({ summary: "<b>x</b>" })] }));
  assert.equal(plan.visible[0]!.text, "Claude: <b>x</b>");
});

test("planToasts returns the newest toast first", () => {
  const events = [
    makeEvent({ tool: "previews.create", summary: "first" }),
    makeEvent({ tool: "previews.delete", summary: "second" }),
    makeEvent({ tool: "resources.attach", summary: "third" }),
  ];
  const plan = planToasts(input({ events }));
  assert.deepEqual(plan.visible.map((toast) => toast.text), ["Claude: third", "Claude: second", "Claude: first"]);
});

test("the provider adds toasts oldest first, so the newest ends up frontmost", () => {
  const events = [makeEvent({ tool: "previews.create", summary: "first" }), makeEvent({ tool: "previews.delete", summary: "second" })];
  const plan = planToasts(input({ events }));
  assert.deepEqual(toastAddOrder(plan.visible).map((toast) => toast.text), ["Claude: first", "Claude: second"]);
});

test("seqs: a single toast covers its event, a merge concatenates, a batch takes every qualifying seq, away has none", () => {
  const a = makeEvent();
  const single = planToasts(input({ events: [a], now: 1000 }));
  assert.deepEqual(single.visible[0]!.seqs, [a.seq]);
  const b = makeEvent();
  const merged = planToasts(input({ events: [b], recent: single.visible, now: 2000 }));
  assert.deepEqual(merged.visible[0]!.seqs, [a.seq, b.seq]);
  const read = makeEvent({ changes: [] });
  const many = [makeEvent({ tool: "t1" }), makeEvent({ tool: "t2" }), makeEvent({ tool: "t3" }), makeEvent({ tool: "t4" })];
  const batch = planToasts(input({ events: [many[0]!, read, ...many.slice(1)] }));
  assert.deepEqual(batch.visible[0]!.seqs, many.map((event) => event.seq));
  const away = planReturn({ awayCount: 2, recent: [], now: 1 });
  assert.deepEqual(away.visible[0]!.seqs, []);
  const inLive = planToasts(input({ awayCount: 2, events: [makeEvent()] }));
  assert.deepEqual(inLive.visible.find((toast) => toast.id === "away")!.seqs, []);
});

test("a toast lasts 15 s and the merge window stays 10 s", () => {
  assert.equal(TOAST_MS, 15_000);
  assert.equal(MERGE_WINDOW_MS, 10_000);
});

const baseToast: Toast = { id: "t", variant: "info", text: "Claude: 2 changes", actor: "Claude", tool: "x", projectId: null, count: 2, at: 1, seqs: [1, 2] };

test("isMerge is true only when the count grew", () => {
  assert.equal(isMerge(baseToast, { ...baseToast, count: 3 }), true);
  assert.equal(isMerge(baseToast, baseToast), false);
});

test("a merged toast update restarts the timer with TOAST_MS", () => {
  const calls: { id: string; options: Record<string, unknown> }[] = [];
  const manager = { update: (id: string, options: Record<string, unknown>) => void calls.push({ id, options }) };
  updateToast(manager, baseToast, { ...baseToast, count: 3, text: "Claude: 3 changes" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.id, "t");
  assert.equal(calls[0]!.options.timeout, TOAST_MS);
  assert.equal(calls[0]!.options.title, "Claude: 3 changes");
});

test("an update that is not a merge does not reset the timer", () => {
  const calls: Record<string, unknown>[] = [];
  const manager = { update: (_id: string, options: Record<string, unknown>) => void calls.push(options) };
  updateToast(manager, baseToast, { ...baseToast });
  assert.equal(calls.length, 1);
  assert.equal("timeout" in calls[0]!, false);
});
