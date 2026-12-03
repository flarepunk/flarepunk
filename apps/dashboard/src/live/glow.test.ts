import assert from "node:assert/strict";
import { test } from "node:test";
import { glowClass, glowTargets, motionClasses, touchesWorker } from "./glow.ts";
import type { CloudProject } from "./types.ts";

const projects: CloudProject[] = [
  {
    id: "p1",
    name: "Acme",
    mode: "preview",
    primary_script: "acme-web",
    resources: [{ id: "r1", kind: "d1", label: null, cloudflare_id: "cf-db-1" }],
    previews: [{ id: "pv-1", name: "fp-x", url: null }],
  },
  { id: "p2", name: "Other", mode: "preview", primary_script: "other", resources: [], previews: [] },
];

test("a resource change id maps to the graph resourceId and a preview id to its name", () => {
  const targets = glowTargets(
    [
      { kind: "resource", op: "attach", id: "r1" },
      { kind: "preview", op: "create", id: "pv-1" },
      { kind: "resource", op: "attach", id: "unknown" },
      { kind: "project", op: "create", id: "p1" },
    ],
    projects,
  );
  assert.deepEqual(targets, { resourceIds: ["cf-db-1"], previewNames: ["fp-x"] });
});

test("a tool.start touches the Worker only for a Project whose primary_script is selected", () => {
  const call = { call_id: "c", tool: "t", actor_label: null, project_id: "p1", at: "2026-11-27T10:00:00Z" };
  assert.equal(touchesWorker([call], projects, "acme-web"), true);
  assert.equal(touchesWorker([call], projects, "other"), false);
  assert.equal(touchesWorker([call], projects, null), false);
  assert.equal(touchesWorker([], projects, "acme-web"), false);
});

test("reduced motion has no animated class names", () => {
  const still = motionClasses(true);
  assert.deepEqual(still, { glowIn: "fp-glow fp-glow-static", glowOut: "", sweep: null, dot: "fp-presence-dot", chipIn: "", chipOut: "" });
  assert.doesNotMatch(Object.values(still).join(" "), /pulse|-in\b|-out\b|sweep/);
});

test("motion enabled has every animated class", () => {
  const moving = motionClasses(false);
  assert.equal(moving.glowIn, "fp-glow fp-glow-in");
  assert.equal(moving.glowOut, "fp-glow fp-glow-out");
  assert.equal(moving.sweep, "fp-sweep");
  assert.match(moving.dot, /pulse/);
  assert.equal(moving.chipIn, "fp-chip-in");
  assert.equal(moving.chipOut, "fp-chip-out");
});

test("glowClass picks the class for a phase", () => {
  const moving = motionClasses(false);
  assert.equal(glowClass("in", moving), moving.glowIn);
  assert.equal(glowClass("out", moving), moving.glowOut);
  assert.equal(glowClass(null, moving), "");
  assert.equal(glowClass("out", motionClasses(true)), "");
});
