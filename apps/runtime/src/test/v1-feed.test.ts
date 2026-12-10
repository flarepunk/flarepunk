// The `/v1` operations the CLI uses share the installation's activity feed: `feed.list` is a view of a Project's
// activity rows, and every `/v1` write appends one with its summary sealed, the same way the dashboard's routes and the
// MCP tools write theirs. There is no second feed table.
import assert from "node:assert/strict";
import { test } from "node:test";
import { F, openField } from "../connect/fields.ts";
import { base64url, randomToken, sha256 } from "../crypto.ts";
import type { Env } from "../env.ts";
import worker from "../index.ts";
import { createFakeKv, createRuntimeD1 } from "./fake-d1.ts";

const RUNTIME_URL = "https://flarepunk-runtime.example.workers.dev";
const ORIGIN = "https://app.example.com";
const FIELD_KEY = base64url(new Uint8Array(32).fill(9));
const SUBJECT = "cf:user-1";

type Harness = { env: Env; sqlite: ReturnType<typeof createRuntimeD1>["sqlite"]; bearer: string };

async function harness(): Promise<Harness> {
  const { db, sqlite } = createRuntimeD1();
  sqlite.prepare("INSERT INTO members (subject, role, created_at) VALUES (?, 'owner', ?)").run(SUBJECT, new Date().toISOString());
  const bearer = randomToken();
  sqlite
    .prepare("INSERT INTO access_tokens (token_hash, subject, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .run(await sha256(bearer), SUBJECT, new Date(Date.now() + 3_600_000).toISOString(), new Date().toISOString());
  const env = { DB: db, CACHE: createFakeKv().kv, FIELD_KEY, DASHBOARD_ORIGINS: ORIGIN, RUNTIME_VERSION: "1.2.3" } as Env;
  return { env, sqlite, bearer };
}

function call(h: Harness, method: string, path: string, body?: unknown): Promise<Response> {
  const headers = new Headers({ authorization: `Bearer ${h.bearer}` });
  if (body !== undefined) headers.set("content-type", "application/json");
  return worker.fetch(
    new Request(`${RUNTIME_URL}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    h.env,
  );
}

test("a /v1 Project write lands in the activity feed with a sealed summary", async () => {
  const h = await harness();
  const created = await call(h, "POST", "/v1/projects", { name: "Alpha" });
  assert.equal(created.status, 200);
  const { project } = (await created.json()) as { project: { id: string; name: string } };
  assert.equal(project.name, "Alpha");

  const row = h.sqlite
    .prepare("SELECT seq, project_id, actor_kind, event, tool, summary FROM activity")
    .get() as { seq: number; project_id: string; actor_kind: string; event: string; tool: string | null; summary: string };
  assert.deepEqual([row.seq, row.project_id, row.actor_kind, row.event, row.tool], [1, project.id, "user", "project.created", null]);
  assert.ok(!row.summary.includes("Alpha"), "the activity summary is sealed, not plaintext");
  assert.equal(await openField(FIELD_KEY, F.activitySummary, row.summary), "Alpha");
});

test("feed.list returns the Project's activity rows in the /v1 shape", async () => {
  const h = await harness();
  const { project } = (await (await call(h, "POST", "/v1/projects", { name: "Alpha" })).json()) as { project: { id: string } };
  await call(h, "POST", `/v1/projects/${project.id}`, { name: "Beta" });

  const response = await call(h, "GET", `/v1/projects/${project.id}/feed`);
  assert.equal(response.status, 200);
  const { events } = (await response.json()) as {
    events: { id: string; projectId: string; kind: string; summary: string; createdAt: string }[];
  };
  assert.deepEqual(
    events.map((event) => [event.kind, event.projectId, event.summary]),
    [
      ["project.renamed", project.id, "Beta"],
      ["project.created", project.id, "Alpha"],
    ],
    "newest first, with the summaries opened",
  );
  for (const event of events) {
    assert.equal(typeof event.id, "string");
    assert.ok(Date.parse(event.createdAt) > 0);
  }

  const other = (await (await call(h, "POST", "/v1/projects", { name: "Gamma" })).json()) as { project: { id: string } };
  const empty = (await (await call(h, "GET", `/v1/projects/${other.project.id}/feed`)).json()) as { events: unknown[] };
  assert.deepEqual(empty.events.map((event) => (event as { kind: string }).kind), ["project.created"], "scoped to one Project");
});

test("deleting a Project keeps its activity rows as history with the project id cleared", async () => {
  const h = await harness();
  const { project } = (await (await call(h, "POST", "/v1/projects", { name: "Alpha" })).json()) as { project: { id: string } };
  const deleted = await call(h, "DELETE", `/v1/projects/${project.id}`);
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { ok: true });

  const rows = h.sqlite.prepare("SELECT project_id, event FROM activity ORDER BY seq").all() as {
    project_id: string | null;
    event: string;
  }[];
  assert.deepEqual(rows.map((row) => [row.project_id, row.event]), [[null, "project.created"]], "the audit trail survives");
});
