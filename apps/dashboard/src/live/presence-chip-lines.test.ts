import assert from "node:assert/strict";
import { test } from "node:test";
import { presenceLines, presenceSummary } from "./presence-chip-lines.ts";

const call = { call_id: "c1", tool: "workers.update_from_artifact", actor_label: "Claude", project_id: "p1", at: "2026-01-01T00:00:00Z" };

test("presenceLines joins actor, tool and project", () => {
  assert.deepEqual(presenceLines([call], [{ id: "p1", name: "api-worker" }]), ["Claude · workers.update_from_artifact · api-worker"]);
});

test("presenceLines omits an unknown project and falls back for a missing actor", () => {
  assert.deepEqual(presenceLines([{ ...call, actor_label: null }], []), ["Agent · workers.update_from_artifact"]);
});

test("presenceSummary counts calls", () => {
  assert.equal(presenceSummary(1), "Agent working");
  assert.equal(presenceSummary(3), "3 agents working");
});

test("the done summary reads Agent done or N agents done", async () => {
  const { presenceDoneSummary } = await import("./presence-chip-lines.ts");
  assert.equal(presenceDoneSummary(1), "Agent done");
  assert.equal(presenceDoneSummary(3), "3 agents done");
});
