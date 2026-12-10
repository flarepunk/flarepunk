import assert from "node:assert/strict";
import { test } from "node:test";
import { progressFor } from "./connect-progress.ts";

test("first connect walks approve, account, provisioning and the project list", () => {
  const start = progressFor({ flow: "first-connect", stage: "authorize" });
  assert.equal(start.total, 4);
  assert.equal(start.step, 1);
  assert.equal(start.percent, 0);
  assert.deepEqual(
    start.steps.map((step) => step.title),
    ["Approve access", "Choose account", "Provisioning resources", "Loading your projects"],
  );
  assert.deepEqual(
    start.steps.map((step) => step.state),
    ["active", "wait", "wait", "wait"],
  );
});

test("a returning sign-in checks the backend instead of provisioning one", () => {
  const progress = progressFor({ flow: "returning", stage: "checking" });
  assert.equal(progress.total, 4);
  assert.equal(progress.step, 3);
  assert.deepEqual(
    progress.steps.map((step) => step.title),
    ["Approve access", "Choose account", "Checking your backend", "Loading your projects"],
  );
  assert.deepEqual(
    progress.steps.map((step) => step.state),
    ["done", "done", "active", "wait"],
  );
  assert.equal(progress.steps[2].detail, "Checking the backend you already set up.");
});

test("a reached step keeps its detail and an unreached one stays silent", () => {
  const account = progressFor({ flow: "first-connect", stage: "account", detail: { account: "Acme · 1a2b3" } });
  assert.equal(account.step, 2);
  assert.equal(account.percent, 25);
  assert.deepEqual(
    account.steps.map((step) => step.state),
    ["done", "active", "wait", "wait"],
  );
  assert.equal(account.steps[1].detail, "Acme · 1a2b3");
  assert.equal(account.steps[2].detail, "");
});

test("every provisioner apply step renders on the one provisioning step", () => {
  const expected: Record<string, string> = {
    storage: "Creating flarepunk-data and flarepunk-cache",
    backend: "flarepunk-runtime v1.2.3 is deployed",
    database: "Applying migrations",
    agents: "Deploying flarepunk-mcp",
  };
  for (const [apply, detail] of Object.entries(expected)) {
    const progress = progressFor({
      flow: "first-connect",
      stage: "provision",
      apply: apply as "storage" | "backend" | "database" | "agents",
      detail: { [apply]: detail },
    });
    assert.equal(progress.step, 3, apply);
    assert.equal(progress.percent, 50, apply);
    assert.equal(progress.steps[2].title, "Provisioning resources");
    assert.equal(progress.steps[2].detail, detail);
    assert.equal(progress.steps[2].state, "active");
  }
});

test("the provisioning step keeps the plan's own detail until the stream sends one", () => {
  const progress = progressFor({
    flow: "first-connect",
    stage: "provision",
    apply: "storage",
    detail: { provision: "Deploying flarepunk-runtime v1.2.3" },
  });
  assert.equal(progress.steps[2].detail, "Deploying flarepunk-runtime v1.2.3");
});

test("a failed apply step renders the provisioning step as an error and later steps wait", () => {
  const progress = progressFor({
    flow: "first-connect",
    stage: "provision",
    apply: "agents",
    failed: "provision",
    detail: { agents: "flarepunk-mcp upload failed." },
  });
  assert.equal(progress.step, 3);
  assert.deepEqual(
    progress.steps.map((step) => step.state),
    ["done", "done", "error", "wait"],
  );
  assert.equal(progress.steps[2].detail, "flarepunk-mcp upload failed.");
});

test("a connected status waits on the project list with everything before it done", () => {
  const progress = progressFor({ flow: "returning", stage: "workers" });
  assert.equal(progress.step, 4);
  assert.equal(progress.percent, 75);
  assert.deepEqual(
    progress.steps.map((step) => step.state),
    ["done", "done", "done", "active"],
  );
  assert.equal(progress.steps[3].title, "Loading your projects");
});

test("total is always steps.length and percent stays below 100 before the flow ends", () => {
  for (const flow of ["first-connect", "returning"] as const) {
    for (const stage of ["authorize", "account", "provision", "checking", "workers"] as const) {
      const progress = progressFor({ flow, stage });
      assert.equal(progress.steps.length, progress.total);
      assert.ok(progress.percent < 100, `${flow}/${stage} stays below 100`);
      assert.ok(progress.step >= 1 && progress.step <= progress.total, `${flow}/${stage} keeps the step in range`);
    }
  }
});
