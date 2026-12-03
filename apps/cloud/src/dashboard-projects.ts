// Dashboard Project writes (create, rename, primary Worker, delete). Same `projects` table, sealing and activity feed as
// the hosted MCP tools, so a Project made in the browser is the one an agent sees, and the other way round.
// The Organization and Connection come from the session (sessionScope), never from the request body.

import type { Env } from "./env.ts";
import { sessionScope, type DashboardSession } from "./mcp/activity-feed.ts";
import { newId } from "./mcp/identity.ts";
import { notifyLive, type Waiter } from "./mcp/live-notify.ts";
import { projectNameTaken, SeqBusyError, sealProjectFields, writeOrgActivity, type ActivityActor } from "./mcp/tools.ts";
import { F, fieldHash, openField, sealField } from "./project-crypto.ts";

export const PROJECT_NAME_MAX = 100;
const SCRIPT_NAME = /^[a-z0-9](?:[a-z0-9_-]{0,62})$/;

type Scope = { orgId: string; cfAccountId: string; ownerAccountId: string; connectionId: string };
type ProjectRow = { id: string; name: string; mode: string; primary_script: string | null; connection_id: string };

function fail(error: string, status: number): Response {
  return Response.json({ error }, { status });
}

/** Routes under /cloud/v1/connect/projects/*. The caller has already checked the session exists. */
export async function dashboardProjectRoute(path: string, env: Env, session: DashboardSession, body: Record<string, unknown>, waiter?: Waiter): Promise<Response> {
  if (!session.cf_connection_id) return fail("reconnect_required", 401);
  const scoped = await sessionScope(env.DB, session);
  if (!scoped) return fail("reconnect_required", 401);
  const scope: Scope = { ...scoped, connectionId: session.cf_connection_id };
  try {
    if (path === "/cloud/v1/connect/projects/create") return await createProject(env, scope, body, waiter);
    if (path === "/cloud/v1/connect/projects/update") return await updateProject(env, scope, body, waiter);
    if (path === "/cloud/v1/connect/projects/delete") return await deleteProject(env, scope, body, waiter);
  } catch (error) {
    if (error instanceof SeqBusyError) return fail("busy", 503);
    throw error;
  }
  return fail("not_found", 404);
}

function actor(scope: Scope): ActivityActor {
  return { kind: "user", orgId: scope.orgId, accountId: scope.ownerAccountId, clientId: null };
}

function readName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim();
  return name && name.length <= PROJECT_NAME_MAX ? name : null;
}

/** `undefined`: not sent. `null`: clear. A string must be a valid Worker name. `false`: invalid. */
function readScript(value: unknown): string | null | undefined | false {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string" || !SCRIPT_NAME.test(value)) return false;
  return value;
}

async function loadProject(env: Env, scope: Scope, id: unknown): Promise<ProjectRow | null> {
  if (typeof id !== "string" || !id) return null;
  const row = await env.DB.prepare("SELECT id, name, mode, primary_script, connection_id FROM projects WHERE id = ? AND org_id = ?")
    .bind(id, scope.orgId)
    .first<ProjectRow>();
  if (!row) return null;
  const key = env.TOKEN_ENCRYPTION_KEY;
  return { ...row, name: await openField(key, F.projectName, row.name), primary_script: await openField(key, F.primaryScript, row.primary_script) };
}

/** A Project of another Cloudflare account cannot be changed from this session: its Workers are not reachable with this grant. */
async function sameAccount(env: Env, scope: Scope, project: ProjectRow): Promise<boolean> {
  const row = await env.DB.prepare("SELECT cf_account_id FROM cf_connections WHERE id = ?").bind(project.connection_id).first<{ cf_account_id: string }>();
  return row?.cf_account_id === scope.cfAccountId;
}

function shape(project: { id: string; name: string; mode: string; primary_script: string | null }) {
  return { id: project.id, name: project.name, mode: project.mode, primary_script: project.primary_script };
}

async function createProject(env: Env, scope: Scope, body: Record<string, unknown>, waiter?: Waiter): Promise<Response> {
  const name = readName(body.name);
  if (!name) return fail("invalid_input", 400);
  const script = readScript(body.primary_script);
  if (script === false) return fail("invalid_input", 400);
  const mode = body.mode === "preview" ? "preview" : "production";
  const key = env.TOKEN_ENCRYPTION_KEY;
  if (await projectNameTaken(env.DB, key, scope.orgId, name)) return fail("name_taken", 409);
  const sealed = await sealProjectFields(key, name, script ?? null);
  const id = newId();
  const now = new Date().toISOString();
  let seq: number;
  try {
    seq = await writeOrgActivity(
      env.DB,
      key,
      actor(scope),
      { projectId: id, event: "ui.project.create", tool: null, summary: `Created project ${name}`, payload: { changes: [{ kind: "project", op: "create", id }] }, actorLabel: null },
      () => [
        env.DB.prepare(
          `INSERT INTO projects (id, org_id, connection_id, name, name_hash, mode, primary_script, primary_script_hash, created_by_account_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(id, scope.orgId, scope.connectionId, sealed.name, sealed.nameHash, mode, sealed.primaryScript, sealed.primaryScriptHash, scope.ownerAccountId, now, now),
      ],
    );
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint failed/i.test(error.message) && error.message.includes("projects.")) return fail("name_taken", 409);
    throw error;
  }
  notifyLive(waiter, env, scope.orgId, { seq });
  return Response.json({ project: shape({ id, name, mode, primary_script: script ?? null }) });
}

async function updateProject(env: Env, scope: Scope, body: Record<string, unknown>, waiter?: Waiter): Promise<Response> {
  const project = await loadProject(env, scope, body.id);
  if (!project) return fail("not_found", 404);
  const name = body.name === undefined ? undefined : readName(body.name);
  if (name === null) return fail("invalid_input", 400);
  const script = readScript(body.primary_script);
  if (script === false) return fail("invalid_input", 400);
  if (name === undefined && script === undefined) return fail("invalid_input", 400);
  if (script !== undefined && !(await sameAccount(env, scope, project))) return fail("other_account", 409);

  const key = env.TOKEN_ENCRYPTION_KEY;
  const nextName = name ?? project.name;
  const nextScript = script === undefined ? project.primary_script : script;
  if (nextName === project.name && nextScript === project.primary_script) return Response.json({ project: shape(project) });
  if (nextName !== project.name && (await projectNameTaken(env.DB, key, scope.orgId, nextName))) return fail("name_taken", 409);

  const sets: string[] = [];
  const binds: unknown[] = [];
  if (nextName !== project.name) {
    sets.push("name = ?", "name_hash = ?");
    binds.push(await sealField(key, F.projectName, nextName), await fieldHash(key, F.projectName, nextName));
  }
  if (nextScript !== project.primary_script) {
    sets.push("primary_script = ?", "primary_script_hash = ?");
    binds.push(await sealField(key, F.primaryScript, nextScript), nextScript === null ? null : await fieldHash(key, F.primaryScript, nextScript));
  }
  sets.push("updated_at = ?");
  binds.push(new Date().toISOString());

  const summary =
    nextName !== project.name && nextScript !== project.primary_script
      ? `Renamed project ${project.name} to ${nextName} and set its Worker to ${nextScript ?? "none"}`
      : nextName !== project.name
        ? `Renamed project ${project.name} to ${nextName}`
        : `Set the Worker of ${nextName} to ${nextScript ?? "none"}`;
  let seq: number;
  try {
    seq = await writeOrgActivity(
      env.DB,
      key,
      actor(scope),
      { projectId: project.id, event: "ui.project.update", tool: null, summary, payload: { changes: [{ kind: "project", op: "update", id: project.id }] }, actorLabel: null },
      () => [env.DB.prepare(`UPDATE projects SET ${sets.join(", ")} WHERE id = ? AND org_id = ?`).bind(...binds, project.id, scope.orgId)],
    );
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint failed/i.test(error.message) && error.message.includes("projects.")) return fail("name_taken", 409);
    throw error;
  }
  notifyLive(waiter, env, scope.orgId, { seq });
  return Response.json({ project: shape({ ...project, name: nextName, primary_script: nextScript }) });
}

/** Removes the Project and its Flarepunk rows (resources, previews, repo link cascade). Nothing in Cloudflare is touched. */
async function deleteProject(env: Env, scope: Scope, body: Record<string, unknown>, waiter?: Waiter): Promise<Response> {
  const project = await loadProject(env, scope, body.id);
  if (!project) return fail("not_found", 404);
  const membership = await env.DB.prepare("SELECT role FROM memberships WHERE org_id = ? AND account_id = ?")
    .bind(scope.orgId, scope.ownerAccountId)
    .first<{ role: string }>();
  if (membership?.role !== "owner") return fail("forbidden", 403);
  const seq = await writeOrgActivity(
    env.DB,
    env.TOKEN_ENCRYPTION_KEY,
    actor(scope),
    // Written with a null project id: the activity row must not point at a deleted Project.
    { projectId: null, event: "ui.project.delete", tool: null, summary: `Removed project ${project.name}`, payload: { changes: [{ kind: "project", op: "delete", id: project.id }] }, actorLabel: null },
    () => [
      env.DB.prepare("DELETE FROM project_resources WHERE project_id = ? AND org_id = ?").bind(project.id, scope.orgId),
      env.DB.prepare("DELETE FROM project_previews WHERE project_id = ? AND org_id = ?").bind(project.id, scope.orgId),
      env.DB.prepare("DELETE FROM project_repos WHERE project_id = ? AND org_id = ?").bind(project.id, scope.orgId),
      env.DB.prepare("UPDATE activity SET project_id = NULL WHERE project_id = ? AND org_id = ?").bind(project.id, scope.orgId),
      env.DB.prepare("DELETE FROM projects WHERE id = ? AND org_id = ?").bind(project.id, scope.orgId),
    ],
  );
  notifyLive(waiter, env, scope.orgId, { seq });
  return Response.json({ ok: true });
}
