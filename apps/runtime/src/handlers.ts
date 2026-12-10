import type { OperationName, OutputOf } from "@flarepunk/core";
import type { Identity } from "./auth.ts";
import { getD1TableColumns, listD1Tables, listWorkerIds, queryD1Rows } from "./cloudflare.ts";
import { F, openField } from "./connect/fields.ts";
import { writeActivity } from "./connect/projects.ts";
import type { Env } from "./env.ts";

type Ctx = { env: Env; identity: Identity };

type ProjectRow = { id: string; name: string; created_at: string; updated_at: string };
type ResourceRow = {
  id: string;
  project_id: string;
  kind: "worker" | "d1" | "r2" | "kv" | "queue" | "dns";
  cloudflare_id: string;
  label: string | null;
  created_at: string;
};
type FeedRow = { id: string; project_id: string; kind: string; summary: string; created_at: string };
type MemberRow = { subject: string; role: "owner" | "operator" | "viewer"; created_at: string };

export async function dispatch(name: OperationName, input: Record<string, unknown>, ctx: Ctx): Promise<unknown> {
  switch (name) {
    case "projects.list":
      return listProjects(ctx);
    case "projects.get":
      return getProject(ctx, String(input.id));
    case "projects.create":
      return createProject(ctx, String(input.name));
    case "projects.update":
      return updateProject(ctx, String(input.id), String(input.name));
    case "projects.delete":
      return deleteProject(ctx, String(input.id));
    case "resources.list":
      return { resources: await resources(ctx, String(input.id)) };
    case "resources.attach":
      return attach(ctx, input);
    case "resources.import":
      return importWorkers(ctx, String(input.id));
    case "resources.detach":
      return detach(ctx, input);
    case "feed.list":
      return listFeed(ctx, String(input.id));
    case "database.tables":
      return tables(ctx, String(input.projectId), String(input.cloudflareId));
    case "database.view":
      return view(ctx, String(input.slug));
    case "members.list":
      return listMembers(ctx);
    case "members.grant":
      return grant(ctx, String(input.subject), input.role as MemberRow["role"]);
    case "settings.get":
      return getSetting(ctx, String(input.key));
    case "settings.put":
      return putSetting(ctx, String(input.key), String(input.value));
    default:
      return assertNever(name);
  }
}

async function listProjects(ctx: Ctx): Promise<OutputOf<"projects.list">> {
  const rows = await ctx.env.DB.prepare(
    "SELECT id, name, created_at, updated_at FROM projects ORDER BY updated_at DESC LIMIT 100",
  ).all<ProjectRow>();
  const workers = await workerIdsByProject(ctx);
  return { projects: (rows.results ?? []).map((row) => project(row, workers.get(row.id) ?? [])) };
}

async function getProject(ctx: Ctx, id: string): Promise<OutputOf<"projects.get">> {
  const row = await projectRow(ctx, id);
  if (!row) throw new Error("not_found");
  const workers = await workerIdsByProject(ctx, id);
  return { project: project(row, workers.get(id) ?? []) };
}

async function createProject(ctx: Ctx, name: string): Promise<OutputOf<"projects.create">> {
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  await ctx.env.DB.prepare("INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)")
    .bind(id, name, now, now)
    .run();
  await feed(ctx, id, "project.created", name);
  return { project: { id, name, createdAt: now, updatedAt: now, workers: [] } };
}

async function updateProject(ctx: Ctx, id: string, name: string): Promise<OutputOf<"projects.update">> {
  const row = await projectRow(ctx, id);
  if (!row) throw new Error("not_found");
  const now = new Date().toISOString();
  await ctx.env.DB.prepare("UPDATE projects SET name = ?, updated_at = ? WHERE id = ?").bind(name, now, id).run();
  await feed(ctx, id, "project.renamed", name);
  const workers = await workerIdsByProject(ctx, id);
  return { project: { id, name, createdAt: row.created_at, updatedAt: now, workers: workers.get(id) ?? [] } };
}

async function deleteProject(ctx: Ctx, id: string): Promise<OutputOf<"projects.delete">> {
  if (!(await projectRow(ctx, id))) throw new Error("not_found");
  // The Project's activity rows stay as history with their project id cleared, the same way `/connect/projects/delete`
  // leaves them: `activity` is the installation's audit trail, not a per-Project cache.
  await ctx.env.DB.prepare("UPDATE activity SET project_id = NULL WHERE project_id = ?").bind(id).run();
  await ctx.env.DB.prepare("DELETE FROM project_resources WHERE project_id = ?").bind(id).run();
  await ctx.env.DB.prepare("DELETE FROM projects WHERE id = ?").bind(id).run();
  return { ok: true };
}

async function attach(ctx: Ctx, input: Record<string, unknown>): Promise<OutputOf<"resources.attach">> {
  const projectId = String(input.id);
  if (!(await projectRow(ctx, projectId))) throw new Error("not_found");
  const now = new Date().toISOString();
  const row: ResourceRow = {
    id: crypto.randomUUID(),
    project_id: projectId,
    kind: input.kind as ResourceRow["kind"],
    cloudflare_id: String(input.cloudflareId),
    label: input.label ? String(input.label) : null,
    created_at: now,
  };
  await ctx.env.DB.prepare(
    "INSERT INTO project_resources (id, project_id, kind, cloudflare_id, label, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(row.id, row.project_id, row.kind, row.cloudflare_id, row.label, row.created_at)
    .run();
  await feed(ctx, projectId, "resource.attached", `${row.kind}:${row.cloudflare_id}`);
  return { resource: resource(row) };
}

async function detach(ctx: Ctx, input: Record<string, unknown>): Promise<OutputOf<"resources.detach">> {
  const projectId = String(input.id);
  if (!(await projectRow(ctx, projectId))) throw new Error("not_found");
  await ctx.env.DB.prepare(
    "DELETE FROM project_resources WHERE project_id = ? AND kind = ? AND cloudflare_id = ?",
  )
    .bind(projectId, String(input.kind), String(input.cloudflareId))
    .run();
  await feed(ctx, projectId, "resource.detached", `${String(input.kind)}:${String(input.cloudflareId)}`);
  return { ok: true as const };
}

async function importWorkers(ctx: Ctx, projectId: string): Promise<OutputOf<"resources.import">> {
  if (!(await projectRow(ctx, projectId))) throw new Error("not_found");
  const ids = await listWorkerIds(ctx.env);
  const now = new Date().toISOString();
  for (const cloudflareId of ids) {
    await ctx.env.DB.prepare(
      "INSERT OR IGNORE INTO project_resources (id, project_id, kind, cloudflare_id, label, created_at) VALUES (?, ?, 'worker', ?, NULL, ?)",
    )
      .bind(crypto.randomUUID(), projectId, cloudflareId, now)
      .run();
  }
  if (ids.length) await feed(ctx, projectId, "resource.imported", `${ids.length} workers`);
  return { resources: await resources(ctx, projectId) };
}

async function listFeed(ctx: Ctx, projectId: string): Promise<OutputOf<"feed.list">> {
  if (!(await projectRow(ctx, projectId))) throw new Error("not_found");
  // `feed.list` is a view of the Project's rows in the installation's activity feed; the summary is sealed at rest.
  // `seq` breaks ties between rows written in the same millisecond, so the order is stable.
  const rows = await ctx.env.DB.prepare(
    "SELECT id, project_id, event AS kind, summary, created_at FROM activity WHERE project_id = ? ORDER BY created_at DESC, seq DESC LIMIT 100",
  )
    .bind(projectId)
    .all<FeedRow>();
  return {
    events: await Promise.all(
      (rows.results ?? []).map(async (row) => ({
        id: row.id,
        projectId: row.project_id,
        kind: row.kind,
        summary: (await openField(ctx.env.FIELD_KEY, F.activitySummary, row.summary)) ?? "(unavailable)",
        createdAt: row.created_at,
      })),
    ),
  };
}

async function tables(ctx: Ctx, projectId: string, cloudflareId: string): Promise<OutputOf<"database.tables">> {
  const row = await ctx.env.DB.prepare(
    "SELECT id FROM project_resources WHERE project_id = ? AND kind = 'd1' AND cloudflare_id = ?",
  )
    .bind(projectId, cloudflareId)
    .first<{ id: string }>();
  if (!row) throw new Error("not_found");
  return { tables: await listD1Tables(ctx.env, cloudflareId) };
}

async function view(ctx: Ctx, slug: string): Promise<OutputOf<"database.view">> {
  const row = await ctx.env.DB.prepare(
    "SELECT id, project_id, cloudflare_id, label FROM project_resources WHERE id = ? AND kind = 'd1'",
  )
    .bind(slug)
    .first<ResourceRow>();
  if (!row) throw new Error("not_found");
  const tables = await listD1Tables(ctx.env, row.cloudflare_id);
  const table = tables[0] ?? null;
  let fields: OutputOf<"database.view">["fields"] = [];
  let rows: OutputOf<"database.view">["rows"] = [];
  if (table) {
    const columns = (await getD1TableColumns(ctx.env, row.cloudflare_id, table)).filter(
      (column) => !isBlobColumn(column.type),
    );
    fields = columns.map((column) => ({ name: column.name, type: mapColumnType(column.type) }));
    const rawRows = await queryD1Rows(ctx.env, row.cloudflare_id, table, columns);
    rows = rawRows.map((raw) => ({
      rowid: Number(raw.rowid),
      cells: columns.map((column) => normalizeCell(raw[column.name])),
    }));
  }
  return {
    resource: {
      id: row.id,
      projectId: row.project_id,
      cloudflareId: row.cloudflare_id,
      label: row.label,
    },
    tables,
    table,
    fields,
    rows,
  };
}

function isBlobColumn(type: string): boolean {
  return /blob/i.test(type);
}

function mapColumnType(type: string): "text" | "number" | "date" {
  const lower = type.toLowerCase();
  if (/date|time/.test(lower)) return "date";
  if (/int|real|numeric|bool/.test(lower)) return "number";
  return "text";
}

function normalizeCell(value: unknown): string | number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number" || typeof value === "string") return value;
  return String(value);
}

async function listMembers(ctx: Ctx): Promise<OutputOf<"members.list">> {
  const rows = await ctx.env.DB.prepare("SELECT subject, role, created_at FROM members ORDER BY created_at").all<MemberRow>();
  return {
    members: (rows.results ?? []).map((row) => ({ subject: row.subject, role: row.role, createdAt: row.created_at })),
  };
}

async function grant(ctx: Ctx, subject: string, role: MemberRow["role"]): Promise<OutputOf<"members.grant">> {
  if (ctx.identity.role !== "owner") throw new Error("forbidden");
  const now = new Date().toISOString();
  await ctx.env.DB.prepare(
    "INSERT INTO members (subject, role, created_at) VALUES (?, ?, ?) ON CONFLICT(subject) DO UPDATE SET role = excluded.role",
  )
    .bind(subject, role, now)
    .run();
  const row = await ctx.env.DB.prepare("SELECT subject, role, created_at FROM members WHERE subject = ?")
    .bind(subject)
    .first<MemberRow>();
  if (!row) throw new Error("not_found");
  return { member: { subject: row.subject, role: row.role, createdAt: row.created_at } };
}

async function getSetting(ctx: Ctx, key: string): Promise<OutputOf<"settings.get">> {
  const typed = key as OutputOf<"settings.get">["key"];
  const row = await ctx.env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(typed).first<{ value: string }>();
  return { key: typed, value: row?.value ?? null };
}

async function putSetting(ctx: Ctx, key: string, value: string): Promise<OutputOf<"settings.put">> {
  const typed = key as OutputOf<"settings.put">["key"];
  if (typed === "user_name" && !/^[A-Za-z0-9]{1,32}$/.test(value)) throw new Error("invalid_input");
  await ctx.env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(typed, value)
    .run();
  return { key: typed, value };
}

async function workerIdsByProject(ctx: Ctx, projectId?: string): Promise<Map<string, string[]>> {
  const query = projectId
    ? ctx.env.DB.prepare(
        "SELECT project_id, cloudflare_id FROM project_resources WHERE kind = 'worker' AND project_id = ? ORDER BY created_at",
      ).bind(projectId)
    : ctx.env.DB.prepare(
        "SELECT project_id, cloudflare_id FROM project_resources WHERE kind = 'worker' ORDER BY created_at",
      );
  const rows = await query.all<{ project_id: string; cloudflare_id: string }>();
  const byProject = new Map<string, string[]>();
  for (const row of rows.results ?? []) {
    const list = byProject.get(row.project_id) ?? [];
    list.push(row.cloudflare_id);
    byProject.set(row.project_id, list);
  }
  return byProject;
}

async function resources(ctx: Ctx, projectId: string): Promise<OutputOf<"resources.list">["resources"]> {
  if (!(await projectRow(ctx, projectId))) throw new Error("not_found");
  const rows = await ctx.env.DB.prepare(
    "SELECT id, project_id, kind, cloudflare_id, label, created_at FROM project_resources WHERE project_id = ? ORDER BY created_at",
  )
    .bind(projectId)
    .all<ResourceRow>();
  return (rows.results ?? []).map(resource);
}

async function projectRow(ctx: Ctx, id: string): Promise<ProjectRow | null> {
  return ctx.env.DB.prepare("SELECT id, name, created_at, updated_at FROM projects WHERE id = ?").bind(id).first<ProjectRow>();
}

/** One activity row per `/v1` change, with a sealed summary: the same feed the dashboard and the MCP tools write to. */
async function feed(ctx: Ctx, projectId: string, kind: string, summary: string): Promise<void> {
  await writeActivity(
    ctx.env.DB,
    ctx.env.FIELD_KEY,
    { kind: "user", accountId: null, clientId: null },
    { projectId, event: kind, tool: null, summary, payload: {}, actorLabel: null },
    () => [],
  );
}

function project(row: ProjectRow, workers: string[]) {
  return { id: row.id, name: row.name, createdAt: row.created_at, updatedAt: row.updated_at, workers };
}

function resource(row: ResourceRow) {
  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.kind,
    cloudflareId: row.cloudflare_id,
    label: row.label,
    createdAt: row.created_at,
  };
}

function assertNever(value: never): never {
  throw new Error(`unhandled operation: ${String(value)}`);
}
