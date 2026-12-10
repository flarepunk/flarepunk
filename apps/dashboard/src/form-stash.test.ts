import assert from "node:assert/strict";
import { test } from "node:test";
import { registerFormStash, resetFormStash, stashRegisteredForms, takeStashedForm } from "./form-stash.ts";

/** The one sessionStorage key the dashboard may use for unsaved form state (scripts/boundary-rules.mjs). */
const STASH_KEY = "fp-form-stash";

/** A sessionStorage double, with the key/value pairs the test can inspect. */
function storage(options: { blocked?: boolean } = {}): Map<string, string> {
  const values = new Map<string, string>();
  const blocked = options.blocked === true;
  (globalThis as unknown as { sessionStorage: Storage }).sessionStorage = {
    getItem: (key: string) => {
      if (blocked) throw new Error("blocked");
      return values.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      if (blocked) throw new Error("blocked");
      values.set(key, value);
    },
    removeItem: (key: string) => {
      if (blocked) throw new Error("blocked");
      values.delete(key);
    },
  } as unknown as Storage;
  resetFormStash();
  return values;
}

function snapshot(values: Map<string, string>): unknown {
  const raw = values.get(STASH_KEY);
  return raw === undefined ? undefined : JSON.parse(raw);
}

test("a registered form's typed values are stashed under the one key", () => {
  const values = storage();
  registerFormStash("settings", () => [{ name: "name", value: "Acme Web" }]);
  stashRegisteredForms();
  assert.deepEqual(snapshot(values), { settings: { name: "Acme Web" } });
});

test("fields named like a credential are never stashed", () => {
  const values = storage();
  registerFormStash("repo", () => [
    { name: "branch", value: "main" },
    { name: "token", value: "abc" },
    { name: "api-secret", value: "abc" },
    { name: "password", value: "abc" },
    { name: "Authorization", value: "Bearer abc" },
    { name: "code_verifier", value: "abc" },
    { name: "passphrase", value: "abc" },
  ]);
  stashRegisteredForms();
  assert.deepEqual(snapshot(values), { repo: { branch: "main" } });
});

test("a form with nothing to keep leaves no key behind", () => {
  const values = storage();
  values.set(STASH_KEY, JSON.stringify({ old: { name: "stale" } }));
  registerFormStash("settings", () => []);
  stashRegisteredForms();
  assert.equal(values.has(STASH_KEY), false);
});

test("an unregistered form is not stashed", () => {
  const values = storage();
  const leave = registerFormStash("settings", () => [{ name: "name", value: "Acme" }]);
  leave();
  stashRegisteredForms();
  assert.equal(values.has(STASH_KEY), false);
});

test("a form's values are restored once and the key is removed", () => {
  const values = storage();
  values.set(STASH_KEY, JSON.stringify({ settings: { name: "Acme Web" }, "record:users": { "1": "Ada" } }));

  assert.deepEqual(takeStashedForm("settings"), { name: "Acme Web" });
  assert.equal(values.has(STASH_KEY), false, "the key is removed on the first restore");
  assert.equal(takeStashedForm("settings"), null, "a second restore of the same form gets nothing");
  // The other form on the page still gets its values from the same snapshot.
  assert.deepEqual(takeStashedForm("record:users"), { "1": "Ada" });
});

test("a snapshot that carries a credential field restores without it", () => {
  const values = storage();
  values.set(STASH_KEY, JSON.stringify({ settings: { name: "Acme", token: "abc" } }));
  assert.deepEqual(takeStashedForm("settings"), { name: "Acme" });
});

test("garbage in the key restores nothing", () => {
  const values = storage();
  values.set(STASH_KEY, "not json");
  assert.equal(takeStashedForm("settings"), null);
});

test("blocked storage does not throw", () => {
  const values = storage({ blocked: true });
  registerFormStash("settings", () => [{ name: "name", value: "Acme" }]);
  assert.doesNotThrow(() => stashRegisteredForms());
  assert.equal(values.size, 0);
  assert.equal(takeStashedForm("settings"), null);
});
