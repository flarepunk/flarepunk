import assert from "node:assert/strict";
import { test } from "node:test";
import { decideProvisioning } from "./provision-flow.ts";
import type { ProvisionPlan, ProvisionResource } from "./provision-api.ts";

const BACKEND = "https://flarepunk-runtime.example.workers.dev";

function plan(input: { installed?: boolean; resources?: ProvisionResource[] } = {}): ProvisionPlan {
  return {
    accountId: "a1",
    runtimeUrl: BACKEND,
    release: { version: "1.0.0", runtimeSha256: "a".repeat(64), mcpSha256: "b".repeat(64) },
    resources: input.resources ?? [
      { kind: "d1", name: "flarepunk-data", state: "missing" },
      { kind: "kv", name: "flarepunk-cache", state: "missing" },
      { kind: "runtime", name: "flarepunk-runtime", state: "missing" },
      { kind: "mcp", name: "flarepunk-mcp", state: "missing" },
    ],
    installed: input.installed ?? false,
  };
}

test("a lookup URL plus an installed plan is a sign-in, not a setup run", () => {
  const decision = decideProvisioning(plan({ installed: true }), `${BACKEND}/`);
  assert.deepEqual(decision, { kind: "existing", runtimeUrl: BACKEND });
});

test("an uninstalled plan is never a sign-in, even when the lookup returned a URL", () => {
  const decision = decideProvisioning(plan({ installed: false }), BACKEND);
  assert.equal(decision.kind, "apply");
});

test("no lookup answer falls back to the setup run", () => {
  assert.equal(decideProvisioning(plan({ installed: true }), null).kind, "apply");
  assert.equal(decideProvisioning(plan({ installed: true }), "").kind, "apply");
  // A lookup answer that is not a backend URL is not one we would store. A local dev backend is: that is what
  // `normalizeRuntimeUrl` accepts, so it is the same rule the paste form and the stored URL use.
  assert.equal(decideProvisioning(plan({ installed: true }), "not a url").kind, "apply");
  assert.deepEqual(decideProvisioning(plan({ installed: true }), "http://localhost:8788"), {
    kind: "existing",
    runtimeUrl: "http://localhost:8788",
  });
});

test("conflicts stop everything, before any adoption confirmation", () => {
  const conflict: ProvisionResource = { kind: "d1", name: "flarepunk-data", state: "conflict", reason: "not ours" };
  const adoptable: ProvisionResource = { kind: "kv", name: "flarepunk-cache", state: "adoptable" };
  const decision = decideProvisioning(plan({ resources: [conflict, adoptable] }), null);
  assert.equal(decision.kind, "conflict");
});

test("an installed backend wins over a conflict on a resource it does not use", () => {
  // Signing in to the backend already installed writes nothing, so it is the safe answer even when a same-named
  // resource in the account belongs to someone else.
  const conflict: ProvisionResource = { kind: "d1", name: "flarepunk-data", state: "conflict" };
  const decision = decideProvisioning(plan({ installed: true, resources: [conflict] }), BACKEND);
  assert.deepEqual(decision, { kind: "existing", runtimeUrl: BACKEND });
});

test("adoptable resources need one confirmation first", () => {
  const resources: ProvisionResource[] = [
    { kind: "d1", name: "flarepunk-data", state: "adoptable" },
    { kind: "runtime", name: "flarepunk-runtime", state: "missing" },
  ];
  assert.equal(decideProvisioning(plan({ resources }), null).kind, "confirm");
});

test("nothing existing means create", () => {
  assert.equal(decideProvisioning(plan(), null).kind, "apply");
});
