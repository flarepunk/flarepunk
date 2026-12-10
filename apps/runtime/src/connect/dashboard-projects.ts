// Dashboard Project writes (create, rename, primary Worker, delete). Same `projects` table, sealing and activity feed as
// the agent path, so a Project made in the browser is the one an agent sees, and the other way round.
import type { Env } from "../env.ts";
import { F, fieldHash, openField, sealField } from "./fields.ts";
import { newId } from "./ids.ts";
import { projectNameTaken, sealProjectFields, SeqBusyError, writeActivity, type ActivityActor } from "./projects.ts";

export const PROJECT_NAME_MAX = 100;
const SCRIPT_NAME = /^[a-z0-9](?:[a-z0-9_-]{0,62})$/;

type ProjectRow = { id: string; name: string; mode: string; primary_script: string | null };

function fail(error: string, status: number): Response {
  return Response.json({ error }, { status });
}

/** Routes under /connect/projects/*. The caller has already authenticated the bearer token. */
export async function dashboardProjectRoute(path: string, env: Env, body: Record<string, unknown>): Promise<Response> {
  try {
    if (path === "/connect/projects/create") return await createProject(env, body);
    if (path === "/connect/projects/update") return await updateProject(env, body);
    if (path === "/connect/projects/delete") return await deleteProject(env, body);
  } catch (error) {
    if (error instanceof SeqBusyError) return fail("busy", 503);
    throw error;
  }
  return fail("not_found", 404);
}

function actor(accountId: string | null): ActivityActor {
  return { kind: "user", accountId, clientId: null };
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

async function loadProject(env: Env, id: unknown): Promise<ProjectRow | null> {
  if (typeof id !== "string" || !id) return null;
  const row = await env.DB.prepare("SELECT id, name, mode, primary_script FROM projects WHERE id = ?").bind(id).first<ProjectRow>();
  if (!row) return null;
  const key = env.FIELD_KEY;
  return { ...row, name: (await openField(key, F.projectName, row.name)) ?? row.name, primary_script: await openField(key, F.primaryScript, row.primary_script) };
}

function shape(project: { id: string; name: string; mode: string; primary_script: string | null }) {
  return { id: project.id, name: project.name, mode: project.mode, primary_script: project.primary_script };
}

async function createProject(env: Env, body: Record<string, unknown>): Promise<Response> {
  const name = readName(body.name);
  if (!name) return fail("invalid_input", 400);
  const script = readScript(body.primary_script);
  if (script === false) return fail("invalid_input", 400);
  const mode = body.mode === "preview" ? "preview" : "production";
  const key = env.FIELD_KEY;
  if (await projectNameTaken(env.DB, key, name)) return fail("name_taken", 409);
  const sealed = await sealProjectFields(key, name, script ?? null);
  const id = newId();
  const now = new Date().toISOString();
  try {
    await writeActivity(
      env.DB,
      key,
      actor(null),
      {
        projectId: id,
        event: "ui.project.create",
        tool: null,
        summary: `Created project ${name}`,
        payload: { changes: [{ kind: "project", op: "create", id }] },
        actorLabel: null,
      },
      () => [
        env.DB.prepare(
          `INSERT INTO projects (id, name, name_hash, mode, primary_script, primary_script_hash, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(id, sealed.name, sealed.nameHash, mode, sealed.primaryScript, sealed.primaryScriptHash, now, now),
      ],
    );
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint failed/i.test(error.message) && error.message.includes("projects.")) return fail("name_taken", 409);
    throw error;
  }
  return Response.json({ project: shape({ id, name, mode, primary_script: script ?? null }) });
}

async function updateProject(env: Env, body: Record<string, unknown>): Promise<Response> {
  const project = await loadProject(env, body.id);
  if (!project) return fail("not_found", 404);
  const name = body.name === undefined ? undefined : readName(body.name);
  if (name === null) return fail("invalid_input", 400);
  const script = readScript(body.primary_script);
  if (script === false) return fail("invalid_input", 400);
  if (name === undefined && script === undefined) return fail("invalid_input", 400);

  const key = env.FIELD_KEY;
  const nextName = name ?? project.name;
  const nextScript = script === undefined ? project.primary_script : script;
  if (nextName === project.name && nextScript === project.primary_script) return Response.json({ project: shape(project) });
  if (nextName !== project.name && (await projectNameTaken(env.DB, key, nextName))) return fail("name_taken", 409);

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
  try {
    await writeActivity(
      env.DB,
      key,
      actor(null),
      {
        projectId: project.id,
        event: "ui.project.update",
        tool: null,
        summary,
        payload: { changes: [{ kind: "project", op: "update", id: project.id }] },
        actorLabel: null,
      },
      () => [env.DB.prepare(`UPDATE projects SET ${sets.join(", ")} WHERE id = ?`).bind(...binds, project.id)],
    );
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint failed/i.test(error.message) && error.message.includes("projects.")) return fail("name_taken", 409);
    throw error;
  }
  return Response.json({ project: shape({ ...project, name: nextName, primary_script: nextScript }) });
}

/** Removes the Project and its Flarepunk rows (resources, previews, repo link). Nothing in Cloudflare is touched. */
async function deleteProject(env: Env, body: Record<string, unknown>): Promise<Response> {
  const project = await loadProject(env, body.id);
  if (!project) return fail("not_found", 404);
  await writeActivity(
    env.DB,
    env.FIELD_KEY,
    actor(null),
    // Written with a null project id: the activity row must not point at a deleted Project.
    {
      projectId: null,
      event: "ui.project.delete",
      tool: null,
      summary: `Removed project ${project.name}`,
      payload: { changes: [{ kind: "project", op: "delete", id: project.id }] },
      actorLabel: null,
    },
    () => [
      env.DB.prepare("DELETE FROM project_resources WHERE project_id = ?").bind(project.id),
      env.DB.prepare("DELETE FROM project_previews WHERE project_id = ?").bind(project.id),
      env.DB.prepare("DELETE FROM project_repos WHERE project_id = ?").bind(project.id),
      env.DB.prepare("UPDATE activity SET project_id = NULL WHERE project_id = ?").bind(project.id),
      env.DB.prepare("DELETE FROM projects WHERE id = ?").bind(project.id),
    ],
  );
  return Response.json({ ok: true });
}
