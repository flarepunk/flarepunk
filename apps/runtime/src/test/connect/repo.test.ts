// Repo linking against the runtime schema: a Worker with no Project gets one (sealed), its activity row and the link in
// one batch; linking again reuses the Project. Adapted from apps/cloud/src/repo.test.ts, which drove the cloud session
// cookie, cf_connections and the ProjectLive Durable Object — none of which exist here.
import assert from "node:assert/strict";
import { test } from "node:test";
import { base64url, randomToken, sha256 } from "../../crypto.ts";
import type { Env } from "../../env.ts";
import { F, openField } from "../../connect/fields.ts";
import { attachRepoWorkers } from "../../connect/repo.ts";
import { sealGrantTokens } from "../../grant.ts";
import worker from "../../index.ts";
import { createFakeKv, createRuntimeD1 } from "../fake-d1.ts";

const RUNTIME_URL = "https://flarepunk-runtime.example.workers.dev";
const FIELD_KEY = base64url(new Uint8Array(32).fill(5));
const SUBJECT = "cf:user-1";
const LINK = { provider: "github", repoFullName: "acme/web", repoName: "web", namespace: "acme" };

const github = { provider: "github" as const, namespace: "acme", repoName: "web", repoFullName: "acme/web", productionBranch: "main" };
const artifacts = { provider: "artifacts" as const, namespace: "flarepunk", repoName: "api", repoFullName: "flarepunk/api", productionBranch: "main" };

test("repo occupancy merges Artifacts candidates with Workers Builds bindings", () => {
  const merged = attachRepoWorkers(
    [github, artifacts],
    [
      { scriptName: "web-prod", repo: github },
      {
        scriptName: "marketing",
        repo: { provider: "github", namespace: "acme", repoName: "site", repoFullName: "acme/site", productionBranch: "main" },
      },
    ],
  );
  assert.equal(merged.find((row) => row.repoFullName === "acme/web")?.worker, "web-prod", "a Builds binding picks the Worker");
  assert.equal(merged.find((row) => row.repoFullName === "flarepunk/api")?.worker, null, "unbound artifacts stay free");
  assert.equal(merged.find((row) => row.repoFullName === "acme/site")?.worker, "marketing", "git-only repo is listed as occupied");
  assert.equal(merged.length, 3, "union of candidates and bindings");
});

type World = {
  env: Env;
  sqlite: ReturnType<typeof createRuntimeD1>["sqlite"];
  batches: string[][];
  call(method: "GET" | "POST", path: string, body?: Record<string, unknown>): Promise<{ status: number; json: Record<string, unknown> }>;
};

async function world(options: { scriptName?: string } = {}): Promise<World> {
  const { db, sqlite } = createRuntimeD1();
  const sealed = await sealGrantTokens(FIELD_KEY, {
    refreshToken: "refresh-1",
    accessToken: "access-1",
    accessExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  sqlite
    .prepare(
      "INSERT INTO grant (id, cf_user_id, account_id, scopes, refresh_token_enc, access_token_enc, access_expires_at, updated_at) VALUES (1, 'user-1', 'account-1', 'd1.read', ?, ?, ?, ?)",
    )
    .run(sealed.refreshTokenEnc, sealed.accessTokenEnc, new Date(Date.now() + 3_600_000).toISOString(), new Date().toISOString());
  sqlite.prepare("INSERT INTO members (subject, role, created_at) VALUES (?, 'owner', ?)").run(SUBJECT, new Date().toISOString());
  sqlite.prepare("INSERT INTO settings (key, value) VALUES ('installation_id', 'installation-1')").run();
  if (options.scriptName !== null) {
    sqlite.prepare("INSERT INTO settings (key, value) VALUES ('selected_script', ?)").run(options.scriptName ?? "web");
  }
  const bearer = randomToken();
  sqlite
    .prepare("INSERT INTO access_tokens (token_hash, subject, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .run(await sha256(bearer), SUBJECT, new Date(Date.now() + 3_600_000).toISOString(), new Date().toISOString());

  const batches: string[][] = [];
  const realBatch = db.batch.bind(db);
  (db as unknown as { batch: unknown }).batch = async (statements: { __sql: string }[]) => {
    batches.push(statements.map((statement) => statement.__sql));
    return realBatch(statements as never);
  };
  const env = { DB: db, CACHE: createFakeKv().kv, FIELD_KEY, INSTALLATION_ID: "installation-1", DASHBOARD_ORIGINS: "https://app.example.com" } as Env;
  return {
    env,
    sqlite,
    batches,
    async call(method, path, body = {}) {
      const real = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === "PUT" && url.includes("/builds/repos/connections")) return Response.json({ result: {} });
        return new Response("{}", { status: 404 });
      }) as typeof fetch;
      try {
        const response = await worker.fetch(
          new Request(`${RUNTIME_URL}/connect${path}`, {
            method,
            headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
            body: method === "POST" ? JSON.stringify(body) : undefined,
          }),
          env,
        );
        return { status: response.status, json: (await response.json()) as Record<string, unknown> };
      } finally {
        globalThis.fetch = real;
      }
    },
  };
}

const count = (w: World, sql: string) => Number((w.sqlite.prepare(sql).get() as { n: number }).n);

test("linking a Worker with no Project creates one Project, its activity row and the link in one batch", async () => {
  const w = await world();
  const response = await w.call("POST", "/repo/link", LINK);
  assert.equal(response.status, 200);
  const repo = response.json.repo as Record<string, unknown>;
  assert.equal(repo.scriptName, "web");
  assert.deepEqual(Object.keys(repo).sort(), [
    "buildsConnected",
    "createdAt",
    "id",
    "namespace",
    "origin",
    "productionBranch",
    "provider",
    "repoFullName",
    "repoName",
    "scriptName",
    "updatedAt",
  ]);

  const projects = w.sqlite.prepare("SELECT id, name, mode, primary_script, name_hash FROM projects").all() as {
    id: string;
    name: string;
    mode: string;
    primary_script: string;
    name_hash: string;
  }[];
  assert.equal(projects.length, 1);
  assert.deepEqual([projects[0]!.mode], ["production"]);
  assert.equal(await openField(FIELD_KEY, F.projectName, projects[0]!.name), "web", "the Project name is sealed");
  assert.equal(await openField(FIELD_KEY, F.primaryScript, projects[0]!.primary_script), "web", "the Worker name is sealed");
  assert.match(projects[0]!.name_hash, /^[0-9a-f]{64}$/);

  const links = w.sqlite.prepare("SELECT namespace, repo_name, repo_full_name, production_branch FROM project_repos").all() as Record<string, string>[];
  assert.equal(links.length, 1);
  assert.equal(await openField(FIELD_KEY, F.repoFullName, links[0]!.repo_full_name), "acme/web", "the repo identity is sealed");
  assert.equal(await openField(FIELD_KEY, F.repoName, links[0]!.repo_name), "web");

  const activity = w.sqlite.prepare("SELECT actor_kind, actor_label, event, seq, summary, payload FROM activity").all() as Record<string, string>[];
  assert.equal(activity.length, 1);
  assert.deepEqual(
    [activity[0]!.actor_kind, activity[0]!.actor_label, activity[0]!.event, Number(activity[0]!.seq)],
    ["user", "Dashboard", "ui.project.create", 1],
  );
  assert.equal(await openField(FIELD_KEY, F.activitySummary, activity[0]!.summary), "Created project web for repo link");
  assert.deepEqual(JSON.parse(activity[0]!.payload!), { changes: [{ kind: "project", op: "create", id: projects[0]!.id }] });

  const create = w.batches.filter((batch) => batch.some((sql) => sql.includes("INSERT INTO projects")));
  assert.equal(create.length, 1, "one batch");
  assert.deepEqual(
    create[0]!.map((sql) => /INTO (\w+)/.exec(sql)![1]),
    ["projects", "activity", "project_repos"],
    "project, activity and link share the batch",
  );
});

test("linking again on the same Worker reuses the Project and its single activity row", async () => {
  const w = await world();
  await w.call("POST", "/repo/link", LINK);
  const again = await w.call("POST", "/repo/link", { ...LINK, repoFullName: "acme/other", repoName: "other" });
  assert.equal(again.status, 200);
  assert.equal(count(w, "SELECT count(*) AS n FROM projects"), 1);
  assert.equal(count(w, "SELECT count(*) AS n FROM activity"), 1);
  const links = w.sqlite.prepare("SELECT repo_full_name FROM project_repos").all() as { repo_full_name: string }[];
  assert.equal(links.length, 1);
  assert.equal(await openField(FIELD_KEY, F.repoFullName, links[0]!.repo_full_name), "acme/other", "the link is updated in place");
});

test("unlinking removes the link but keeps the Project", async () => {
  const w = await world();
  await w.call("POST", "/repo/link", LINK);
  const response = await w.call("POST", "/repo/unlink");
  assert.equal(response.status, 200);
  assert.equal(count(w, "SELECT count(*) AS n FROM project_repos"), 0);
  assert.equal(count(w, "SELECT count(*) AS n FROM projects"), 1);
});

test("repo routes need a selected Worker", async () => {
  const w = await world({ scriptName: null });
  const response = await w.call("POST", "/repo/link", LINK);
  assert.equal(response.status, 409);
  assert.deepEqual(response.json, { error: "worker_not_selected" });
});
