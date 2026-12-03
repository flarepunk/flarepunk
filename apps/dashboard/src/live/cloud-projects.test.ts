import assert from "node:assert/strict";
import { test } from "node:test";
import { createCloudProjectsStore } from "./cloud-projects.ts";
import type { CloudProject } from "./types.ts";

const project: CloudProject = { id: "p1", name: "Acme", mode: "preview", primary_script: "acme-web", resources: [{ id: "r1", kind: "d1", label: null, cloudflare_id: "cf-1" }], previews: [] };

test("refresh loads projects, notifies subscribers and keys by id", async () => {
  const store = createCloudProjectsStore(async () => [project]);
  let calls = 0;
  const off = store.subscribe(() => calls++);
  assert.equal(store.get().loaded, false);
  await store.refresh();
  assert.equal(store.get().loaded, true);
  assert.equal(store.byId("p1")?.name, "Acme");
  assert.equal(calls, 1);
  off();
  await store.refresh();
  assert.equal(calls, 1);
});

test("a failed refresh keeps the previous projects and records the error", async () => {
  let fail = false;
  const store = createCloudProjectsStore(async () => {
    if (fail) throw new Error("boom");
    return [project];
  });
  await store.refresh();
  fail = true;
  await store.refresh();
  assert.equal(store.get().projects.length, 1);
  assert.equal(store.get().error, "boom");
});

test("a newer refresh supersedes an older in-flight one", async () => {
  const releases: (() => void)[] = [];
  let n = 0;
  const store = createCloudProjectsStore(
    (signal) =>
      new Promise((resolve) => {
        const mine = ++n;
        releases.push(() => resolve(mine === 1 ? [] : [project]));
        signal.addEventListener("abort", () => undefined);
      }),
  );
  const first = store.refresh();
  const second = store.refresh();
  releases[1]!();
  await second;
  releases[0]!();
  await first;
  assert.equal(store.get().projects.length, 1);
});
