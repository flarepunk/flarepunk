import assert from "node:assert/strict";
import test from "node:test";
import { artifactsConfirm, artifactsConfirmStep } from "./artifacts-confirm.ts";

test("artifactsConfirm gives the exact copy", () => {
  const text = artifactsConfirm("my-worker", "me@example.com");
  assert.equal(text.heading, "Or create a new repository");
  assert.equal(text.open, "Create Artifacts repo…");
  assert.equal(text.title, "Create Artifacts repository flarepunk/my-worker in me@example.com?");
  assert.equal(text.note, "This creates a real repository in your Cloudflare account.");
  assert.equal(text.confirm, "Create repository");
  assert.equal(text.cancel, "Cancel");
  assert.equal(text.continueLabel, "Create repo my-worker");
});

test("artifactsConfirm falls back when the account name is unknown", () => {
  assert.equal(artifactsConfirm("w", "  ").title, "Create Artifacts repository flarepunk/w in your Cloudflare account?");
});

test("cancel produces no request; only confirm after ask does", () => {
  const idle = { confirming: false, request: null };
  const asked = artifactsConfirmStep(idle, "ask", "w");
  assert.equal(asked.confirming, true);
  assert.equal(asked.request, null);
  assert.equal(artifactsConfirmStep(asked, "cancel", "w").request, null);
  assert.equal(artifactsConfirmStep(idle, "confirm", "w").request, null);
  assert.deepEqual(artifactsConfirmStep(asked, "confirm", "w").request, { source: "empty", repoName: "w", confirm: true });
});
