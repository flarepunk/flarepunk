import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { exportManifest, runExport, type ExportClient } from "./export.ts";

const TOKEN = "fp_secret_token_value";
const ORIGIN = "https://runtime.example.test";

type P = { id: string; name: string; workers: string[] };
function fakeClient(projects: P[], resources: Record<string, unknown[]>): ExportClient & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    call: async (name, input) => {
      calls.push(name);
      const id = (input as { id?: string }).id;
      if (name === "projects.list") {
        return { projects: projects.map((p) => ({ ...p, createdAt: "x", updatedAt: "x" })) };
      }
      if (name === "projects.get") return { project: projects.find((p) => p.id === id) };
      return { resources: resources[id as string] ?? [] };
    },
  };
}

const res = (kind: string, cloudflareId: string, label: string | null) => ({
  id: `r-${cloudflareId}`,
  projectId: "p1",
  kind,
  cloudflareId,
  label,
  createdAt: "x",
});
const base: P[] = [{ id: "p1", name: "Alpha", workers: ["alpha-web", "alpha-api"] }, { id: "p2", name: "Beta", workers: [] }];
const baseRes = {
  p1: [res("worker", "alpha-web", null), res("d1", "11111111-1111-1111-1111-111111111111", "main"), res("r2", "bucket", null)],
};
const full = (p: P) => ({ ...p, createdAt: "x", updatedAt: "x" });
const now = new Date("2026-01-02T03:04:05.000Z");

test("manifest has exactly the spec keys and drops worker resources", async () => {
  const m = await exportManifest(fakeClient(base, baseRes), "p1", now);
  assert.deepEqual(Object.keys(m), ["format", "version", "exported_at", "project", "workers", "resources"]);
  assert.deepEqual(Object.keys(m.project), ["runtime_id", "name"]);
  assert.equal(m.format, "flarepunk.runtime-project");
  assert.equal(m.version, 1);
  assert.equal(m.exported_at, "2026-01-02T03:04:05.000Z");
  assert.deepEqual(m.workers, ["alpha-web", "alpha-api"]);
  assert.equal(m.resources.length, 2);
  for (const r of m.resources) assert.deepEqual(Object.keys(r), ["kind", "cloudflare_id", "label"]);
  assert.deepEqual(m.resources[1], { kind: "r2", cloudflare_id: "bucket", label: null });
});

test("resolves by id then by exact name; only read operations are called", async () => {
  const c = fakeClient(base, baseRes);
  assert.equal((await exportManifest(c, "p1", now)).project.name, "Alpha");
  assert.equal((await exportManifest(c, "Beta", now)).project.runtime_id, "p2");
  assert.deepEqual([...new Set(c.calls)].sort(), ["projects.get", "projects.list", "resources.list"]);
});

test("id match wins over a project whose name equals that id", async () => {
  const projects: P[] = [{ id: "p1", name: "Alpha", workers: [] }, { id: "p3", name: "p1", workers: [] }];
  assert.equal((await exportManifest(fakeClient(projects, {}), "p1", now)).project.runtime_id, "p1");
});

test("ambiguous names and unknown projects fail", async () => {
  const dup: P[] = [{ id: "a", name: "Same", workers: [] }, { id: "b", name: "Same", workers: [] }];
  await assert.rejects(exportManifest(fakeClient(dup, {}), "Same", now), { message: "ambiguous_project" });
  assert.equal((await exportManifest(fakeClient(dup, {}), "a", now)).project.runtime_id, "a");
  await assert.rejects(exportManifest(fakeClient(base, {}), "nope", now), { message: "not_found" });
  await assert.rejects(exportManifest(fakeClient(base, {}), "alpha", now), { message: "not_found" });
});

test("runExport reports missing_config when the config cannot be read", async () => {
  const flags = new Map([["project", "p1"]]);
  await assert.rejects(runExport(flags, () => { throw new Error("ENOENT"); }), { message: "missing_config" });
  await assert.rejects(runExport(flags, () => { throw new Error("missing_config"); }), { message: "missing_config" });
});

test("--out file is mode 0600 and holds only the manifest", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fp-export-"));
  const file = join(dir, "out.json");
  writeFileSync(file, "old", { mode: 0o644 });
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request) => {
    const path = new URL(String(url instanceof Request ? url.url : url)).pathname;
    const body =
      path === "/v1/projects"
        ? { projects: base.map(full) }
        : path === "/v1/projects/p1"
          ? { project: full(base[0]!) }
          : { resources: baseRes.p1 };
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    await runExport(new Map([["project", "Alpha"], ["out", file]]), () => ({ runtimeOrigin: ORIGIN, token: TOKEN }));
  } finally {
    globalThis.fetch = prevFetch;
  }
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const text = readFileSync(file, "utf8");
  assert.deepEqual(Object.keys(JSON.parse(text)), ["format", "version", "exported_at", "project", "workers", "resources"]);
  assert.equal(text.includes(TOKEN), false);
  assert.equal(text.includes(ORIGIN), false);
});

test("export source never touches refresh tokens or cloud tables", () => {
  const src = readFileSync(new URL("./export.ts", import.meta.url), "utf8");
  assert.equal(/refresh_token|apps\/cloud/.test(src), false);
});
