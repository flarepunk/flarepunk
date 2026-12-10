import assert from "node:assert/strict";
import { test } from "node:test";
import { progressFor } from "./connect-progress.ts";

test("first connect walks the seven setup steps", () => {
  const start = progressFor({ flow: "first-connect", stage: "authorize" });
  assert.equal(start.total, 7);
  assert.equal(start.step, 1);
  assert.equal(start.percent, 0);
  assert.deepEqual(
    start.steps.map((step) => step.title),
    ["Authorize", "Choose account", "Create storage", "Install backend", "Prepare database", "Connect agents", "Workers listed"],
  );
  assert.deepEqual(
    start.steps.map((step) => step.state),
    ["active", "wait", "wait", "wait", "wait", "wait", "wait"],
  );
});

test("a reached step keeps its detail and an unreached one stays silent", () => {
  const backend = progressFor({
    flow: "first-connect",
    stage: "backend",
    detail: { backend: "Deploying flarepunk-runtime v1.2.3 (sha256 9f2c…)" },
  });
  assert.equal(backend.step, 4);
  assert.equal(backend.percent, 43);
  assert.deepEqual(
    backend.steps.map((step) => step.state),
    ["done", "done", "done", "active", "wait", "wait", "wait"],
  );
  assert.equal(backend.steps[3].detail, "Deploying flarepunk-runtime v1.2.3 (sha256 9f2c…)");
  assert.equal(backend.steps[4].detail, "");

  const database = progressFor({
    flow: "first-connect",
    stage: "database",
    detail: { database: "Applying 3 migrations." },
  });
  assert.equal(database.steps[4].detail, "Applying 3 migrations.");
});

test("a returning sign-in collapses setup into checking the backend", () => {
  const progress = progressFor({ flow: "returning", stage: "storage" });
  assert.equal(progress.total, 4);
  assert.deepEqual(
    progress.steps.map((step) => step.title),
    ["Authorize", "Choose account", "Checking your backend", "Workers listed"],
  );
  assert.equal(progress.step, 3);
  assert.equal(progress.steps[2].state, "active");
  assert.equal(progress.steps[2].detail, "Checking the backend you already set up.");
});

test("the hosted cloud sign-in has no setup steps", () => {
  const progress = progressFor({ flow: "grant", stage: "workers", detail: { account: "Acme · 1a2b3" } });
  assert.equal(progress.total, 3);
  assert.equal(progress.step, 3);
  assert.equal(progress.percent, 67);
  assert.equal(progress.steps[1].detail, "Acme · 1a2b3");
});

test("a failed step renders as an error and later steps wait", () => {
  const progress = progressFor({
    flow: "first-connect",
    stage: "agents",
    failed: "agents",
    detail: { agents: "flarepunk-mcp upload failed." },
  });
  assert.equal(progress.step, 6);
  assert.equal(progress.percent, 71);
  assert.deepEqual(
    progress.steps.map((step) => step.state),
    ["done", "done", "done", "done", "done", "error", "wait"],
  );
  assert.equal(progress.steps[5].detail, "flarepunk-mcp upload failed.");
});

test("total is always steps.length and percent stays below 100 before the flow ends", () => {
  for (const stage of ["authorize", "account", "storage", "backend", "database", "agents", "workers"] as const) {
    const progress = progressFor({ flow: "first-connect", stage });
    assert.equal(progress.steps.length, progress.total);
    assert.ok(progress.percent < 100, `${stage} stays below 100`);
    assert.ok(progress.step >= 1 && progress.step <= progress.total, `${stage} keeps the step in range`);
  }
});
