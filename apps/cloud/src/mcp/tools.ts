import { accountCall } from "../cf-account.ts";
import { cfStatus } from "../cf.ts";
import type { Env } from "../env.ts";
import { provisionGate } from "../free-tier.ts";
import { validateResourceName } from "../services.ts";
import { cfD1BindingNames, CF_MARKER, patchWranglerJson, type ConfigBinding } from "./config-patch.ts";
import { cfTokenFor, dropCachedToken } from "./cf-token.ts";
import { runD1Report } from "./d1-report.ts";
import { newId } from "./identity.ts";
import { notifyLive, startLive, type Waiter } from "./live-notify.ts";
import { checkArtifact } from "./artifact.ts";
import { F, fieldHash, lookupHashes, openField, sealField } from "../project-crypto.ts";
import { assertPreviewPath, claimPreviewRow, findPreviewRow, forgetPreview, listPreviewRows, previewNameProblem, previewUrl, slugHolder, stampPreview, type PreviewRow } from "./preview-store.ts";

/** Everything a tool may know about the caller. It comes only from the bearer token row, never from tool arguments. */
export type McpIdentity = { accountId: string; orgId: string; connectionId: string; clientId: string; clientName?: string | null };

export type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

export const MAX_ACTOR_LABEL = 80;
/** Total attempts (first try included) to claim an activity `seq` before giving up. */
export const SEQ_MAX_ATTEMPTS = 5;

export const toolDefinitions = [
  {
    name: "projects.list",
    description: "List the Projects in your organization, with the Cloudflare account each one lives in.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "projects.repoint",
    description:
      "Move a Project onto the Cloudflare connection this agent signed in with. Use it when the Project's connection was revoked or belongs to a sign-in you no longer use. The Cloudflare account must be the same.",
    inputSchema: {
      type: "object",
      properties: { project: { type: "string", minLength: 1 } },
      required: ["project"],
      additionalProperties: false,
    },
  },
  {
    name: "projects.create",
    description: "Create a Project in your Cloudflare connection. Names are unique within the organization.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", minLength: 1, maxLength: 100 },
        mode: { type: "string", enum: ["production", "preview"] },
        primary_script: { type: "string", maxLength: 100 },
      },
      required: ["name", "mode"],
      additionalProperties: false,
    },
  },
  {
    name: "projects.import",
    description:
      "Create a Project from a runtime project export (`flarepunk export`). One-shot: it attaches the export's D1 databases that exist in this Cloudflare account and skips the rest.",
    inputSchema: {
      type: "object",
      properties: {
        manifest: { type: "string", minLength: 1, maxLength: 65536 },
        name: { type: "string", minLength: 1, maxLength: 100 },
        mode: { type: "string", enum: ["production", "preview"] },
        primary_script: { type: "string", maxLength: 100 },
      },
      required: ["manifest"],
      additionalProperties: false,
    },
  },
  {
    name: "resources.discover",
    description: "List the D1 databases in the Project's Cloudflare account and which Project, if any, each is attached to.",
    inputSchema: {
      type: "object",
      properties: { project: { type: "string", minLength: 1 }, kind: { type: "string", enum: ["d1"] } },
      required: ["project", "kind"],
      additionalProperties: false,
    },
  },
  {
    name: "resources.list",
    description: "List the Resources attached to a Project.",
    inputSchema: {
      type: "object",
      properties: { project: { type: "string", minLength: 1 } },
      required: ["project"],
      additionalProperties: false,
    },
  },
  {
    name: "resources.attach",
    description: "Attach an existing Cloudflare D1 database to a Project. Nothing is created in Cloudflare.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", minLength: 1 },
        kind: { type: "string", enum: ["d1"] },
        cloudflare_id: { type: "string", minLength: 1, maxLength: 64 },
        label: { type: "string", minLength: 1, maxLength: 100 },
      },
      required: ["project", "kind", "cloudflare_id"],
      additionalProperties: false,
    },
  },
  {
    name: "resources.detach",
    description: "Detach a Resource from a Project. The Cloudflare resource itself is never touched.",
    inputSchema: {
      type: "object",
      properties: { project: { type: "string", minLength: 1 }, resource_id: { type: "string", minLength: 1 } },
      required: ["project", "resource_id"],
      additionalProperties: false,
    },
  },
  {
    name: "resources.provision",
    description:
      "Create a Cloudflare D1 database and attach it to a Project. Repeating the call for a database already attached to the Project returns it with created: false. An existing unattached database is never adopted; use resources.attach.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", minLength: 1 },
        kind: { type: "string", enum: ["d1"] },
        name: { type: "string", minLength: 1, maxLength: 63 },
        label: { type: "string", minLength: 1, maxLength: 100 },
      },
      required: ["project", "kind", "name"],
      additionalProperties: false,
    },
  },
  {
    name: "resources.acquire",
    description:
      "Point a local Worker config at the Project's D1 databases. Send the config file's path (a file name such as wrangler.jsonc) and text; the whole patched file comes back for you to write. Nothing is created and bindings are never added or removed.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", minLength: 1 },
        config: {
          type: "object",
          properties: { path: { type: "string", minLength: 1, maxLength: 100 }, text: { type: "string", maxLength: 262144 } },
          required: ["path", "text"],
          additionalProperties: false,
        },
      },
      required: ["project", "config"],
      additionalProperties: false,
    },
  },
  {
    name: "d1.report",
    description: "Read a bounded report from a D1 database attached to the Project: its tables with row counts, or one page of rows.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", minLength: 1 },
        database: { type: "string", minLength: 1 },
        report: { type: "string", enum: ["tables", "rows"] },
        table: { type: "string" },
        page: { type: "integer", minimum: 1 },
        page_size: { type: "integer", enum: [25, 50, 100] },
        sort: { type: "object" },
        filters: { type: "array" },
      },
      required: ["project", "database", "report"],
      additionalProperties: false,
    },
  },
  {
    name: "workers.update_from_artifact",
    description:
      "Deploy a built Worker to a named preview of the Project's Worker (previews only, never production). Send the wrangler.json(c) config text and the bundled modules as base64. The preview name must be lowercase letters, digits and dashes. Repeating a name updates the same preview. The Worker must already exist; this never creates one.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", minLength: 1 },
        preview: { type: "string", minLength: 1 },
        message: { type: "string", maxLength: 200 },
        artifact: {
          type: "object",
          properties: {
            config: {
              type: "object",
              properties: { path: { type: "string", minLength: 1, maxLength: 100 }, text: { type: "string", maxLength: 262144 } },
              required: ["path", "text"],
              additionalProperties: false,
            },
            main_module: { type: "string", minLength: 1 },
            modules: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  name: { type: "string", minLength: 1 },
                  type: { type: "string", enum: ["esm", "cjs", "text", "data", "wasm", "sourcemap"] },
                  content_b64: { type: "string" },
                },
                required: ["name", "type", "content_b64"],
                additionalProperties: false,
              },
            },
          },
          required: ["config", "main_module", "modules"],
          additionalProperties: false,
        },
      },
      required: ["project", "preview", "artifact"],
      additionalProperties: false,
    },
  },
  {
    name: "previews.list",
    description: "List the Worker previews of a Project's Worker, marking which ones Flarepunk manages for this Project.",
    inputSchema: {
      type: "object",
      properties: { project: { type: "string", minLength: 1 } },
      required: ["project"],
      additionalProperties: false,
    },
  },
  {
    name: "previews.delete",
    description:
      "Delete a preview that Flarepunk recorded for this Project. Previews it did not create are refused. The Worker itself, its production deployment and Resources are never touched.",
    inputSchema: {
      type: "object",
      properties: { project: { type: "string", minLength: 1 }, preview: { type: "string", minLength: 1 } },
      required: ["project", "preview"],
      additionalProperties: false,
    },
  },
] as const;

/** Client-supplied display text: strip control characters, trim, cap the length. Never used for identity. */
export function capActorLabel(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, MAX_ACTOR_LABEL);
  return cleaned || null;
}

/** `activity.seq` could not be claimed after SEQ_MAX_ATTEMPTS conflicts; the batch rolled back each time. */
export class SeqBusyError extends Error {}

function text(message: string, isError = false): ToolResult {
  return isError ? { content: [{ type: "text", text: message }], isError: true } : { content: [{ type: "text", text: message }] };
}

function isUniqueViolation(error: unknown, table: string): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed/i.test(message) && message.includes(`${table}.`);
}

type ActivityInput = {
  projectId: string | null;
  event: "tool.end" | "tool.error";
  tool: string;
  summary: string;
  payload: unknown;
  actorLabel: string | null;
};

/**
 * Runs `writes` plus one activity row in a single `db.batch`. The seq is read first (max + 1), then batched;
 * if another writer claimed it, `UNIQUE (org_id, seq)` rolls the whole batch back and we recompute, up to SEQ_MAX_ATTEMPTS.
 */
async function writeWithActivity(
  db: D1Database,
  key: string | undefined,
  identity: McpIdentity,
  activity: ActivityInput,
  buildWrites: () => D1PreparedStatement[],
): Promise<number> {
  return writeOrgActivity(db, key, { kind: "agent", orgId: identity.orgId, accountId: identity.accountId, clientId: identity.clientId }, activity, buildWrites);
}

/** Who wrote an activity row: an MCP agent (with its OAuth client) or a person in the dashboard (no client). */
export type ActivityActor = { kind: "agent" | "user"; orgId: string; accountId: string; clientId: string | null };

/** `writeWithActivity` for any actor. Dashboard writes use `ui.*` events and a null tool. */
export async function writeOrgActivity(
  db: D1Database,
  key: string | undefined,
  actor: ActivityActor,
  activity: Omit<ActivityInput, "event" | "tool"> & { event: string; tool: string | null },
  buildWrites: () => D1PreparedStatement[],
): Promise<number> {
  for (let attempt = 1; ; attempt++) {
    const row = await db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM activity WHERE org_id = ?").bind(actor.orgId).first<{ seq: number }>();
    const seq = Number(row?.seq ?? 0) + 1;
    const insert = db
      .prepare(
        `INSERT INTO activity (id, org_id, seq, project_id, actor_kind, actor_account_id, actor_client_id, actor_label, event, tool, summary, payload, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        newId(),
        actor.orgId,
        seq,
        activity.projectId,
        actor.kind,
        actor.accountId,
        actor.clientId,
        activity.actorLabel,
        activity.event,
        activity.tool,
        await sealField(key, F.activitySummary, activity.summary),
        JSON.stringify(activity.payload),
        new Date().toISOString(),
      );
    try {
      await db.batch([...buildWrites(), insert]);
      return seq;
    } catch (error) {
      if (isUniqueViolation(error, "activity")) {
        if (attempt < SEQ_MAX_ATTEMPTS) continue;
        throw new SeqBusyError("activity seq busy");
      }
      throw error;
    }
  }
}

export async function callTool(
  env: Env,
  identity: McpIdentity,
  name: string,
  args: Record<string, unknown>,
  actorLabel: string | null,
  waiter?: Waiter,
): Promise<ToolResult | null> {
  const db = env.DB;
  try {
    if (name === "projects.list") return await listProjects(env, db, identity, actorLabel, waiter);
    if (name === "projects.create") return await createProject(env, db, identity, args, actorLabel, waiter);
    const ctx: ToolContext = { env, db, identity, actorLabel, waiter, live: null };
    if (name === "projects.repoint") return await repointProject(ctx, args);
    if (name === "projects.import") return await importProject(ctx, args);
    if (name === "resources.discover") return await discoverResources(ctx, args);
    if (name === "resources.list") return await listResources(ctx, args);
    if (name === "resources.attach") return await attachResource(ctx, args);
    if (name === "resources.detach") return await detachResource(ctx, args);
    if (name === "resources.provision") return await provisionResource(ctx, args);
    if (name === "resources.acquire") return await acquireConfig(ctx, args);
    if (name === "d1.report") return await d1Report(ctx, args);
    if (name === "workers.update_from_artifact") return await updateFromArtifact(ctx, args);
    if (name === "previews.list") return await listPreviewsTool(ctx, args);
    if (name === "previews.delete") return await deletePreviewTool(ctx, args);
  } catch (error) {
    if (error instanceof SeqBusyError) return text("Server busy, retry the call", true);
    throw error;
  }
  return null;
}

async function listProjects(env: Env, db: D1Database, identity: McpIdentity, actorLabel: string | null, waiter: Waiter | undefined): Promise<ToolResult> {
  const rows = await db
    .prepare(
      `SELECT p.id, p.name, p.mode, p.primary_script, p.import_source, p.created_at, p.connection_id, c.cf_account_name, c.revoked_at, c.token_client
       FROM projects p JOIN cf_connections c ON c.id = p.connection_id
       WHERE p.org_id = ?`,
    )
    .bind(identity.orgId)
    .all<{ id: string; name: string; mode: string; primary_script: string | null; import_source: string | null; created_at: string; connection_id: string; cf_account_name: string | null; revoked_at: string | null; token_client: string | null }>();
  const key = env.TOKEN_ENCRYPTION_KEY;
  // Names are sealed at rest, so ORDER BY happens here after opening.
  const opened = await Promise.all(
    (rows.results ?? []).map(async (row) => ({
      ...row,
      name: await openField(key, F.projectName, row.name),
      primary_script: await openField(key, F.primaryScript, row.primary_script),
      cf_account_name: await openField(key, F.cfAccountName, row.cf_account_name),
    })),
  );
  opened.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const projects = opened.map((row) => ({
    id: row.id,
    name: row.name,
    mode: row.mode,
    primary_script: row.primary_script,
    imported: row.import_source !== null,
    cf_account_name: row.cf_account_name,
    connection: row.revoked_at !== null || row.token_client === "none" ? "reconnect_required" : row.connection_id === identity.connectionId ? "this" : "other",
    created_at: row.created_at,
  }));
  const seq = await writeWithActivity(
    db,
    env.TOKEN_ENCRYPTION_KEY,
    identity,
    { projectId: null, event: "tool.end", tool: "projects.list", summary: `Listed ${projects.length} project(s)`, payload: { count: projects.length }, actorLabel },
    () => [],
  );
  notifyLive(waiter, env, identity.orgId, { seq });
  return text(JSON.stringify({ projects }));
}

/** Copies the repo link of the sibling Projects (same org, Worker and Cloudflare account) onto a new Project; copies nothing when there is none. */
function copyRepoLink(db: D1Database, identity: McpIdentity, projectId: string, primaryScript: string, primaryScriptHashes: [string, string]): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR IGNORE INTO project_repos (id, org_id, project_id, provider, namespace, repo_name, repo_full_name, production_branch, builds_connected, created_at, updated_at)
       SELECT ?, r.org_id, ?, r.provider, r.namespace, r.repo_name, r.repo_full_name, r.production_branch, r.builds_connected, r.created_at, r.updated_at
         FROM project_repos r
        WHERE r.project_id IN (
          SELECT p.id FROM projects p JOIN cf_connections c ON c.id = p.connection_id
           WHERE p.org_id = ? AND (p.primary_script_hash IN (?, ?) OR (p.primary_script_hash IS NULL AND p.primary_script = ?)) AND p.id <> ?
             AND c.cf_account_id = (SELECT cf_account_id FROM cf_connections WHERE id = ?))
        ORDER BY r.updated_at DESC LIMIT 1`,
    )
    .bind(newId(), projectId, identity.orgId, primaryScriptHashes[0], primaryScriptHashes[1], primaryScript, projectId, identity.connectionId);
}

async function createProject(env: Env, db: D1Database, identity: McpIdentity, args: Record<string, unknown>, actorLabel: string | null, waiter: Waiter | undefined): Promise<ToolResult> {
  const name = typeof args.name === "string" ? args.name.trim() : "";
  if (!name || name.length > 100) return text("name is required and must be 1-100 characters", true);
  if (args.mode !== "production" && args.mode !== "preview") return text("mode must be 'production' or 'preview'", true);
  const mode = args.mode;
  let primaryScript: string | null = null;
  if (args.primary_script !== undefined && args.primary_script !== null) {
    if (typeof args.primary_script !== "string" || !args.primary_script.trim() || args.primary_script.length > 100) {
      return text("primary_script must be a non-empty string of at most 100 characters", true);
    }
    primaryScript = args.primary_script.trim();
  }
  const duplicate = () => text(`A project named "${name}" already exists in this organization`, true);
  const key = env.TOKEN_ENCRYPTION_KEY;
  const sealed = await sealProjectFields(key, name, primaryScript);
  if (await projectNameTaken(db, key, identity.orgId, name)) return duplicate();

  const id = newId();
  const now = new Date().toISOString();
  let seq: number;
  try {
    seq = await writeWithActivity(
      db,
      env.TOKEN_ENCRYPTION_KEY,
      identity,
      {
        projectId: id,
        event: "tool.end",
        tool: "projects.create",
        summary: `Created project ${name} (${mode})`,
        payload: { changes: [{ kind: "project", op: "create", id }] },
        actorLabel,
      },
      () => [
        db
          .prepare(
            `INSERT INTO projects (id, org_id, connection_id, name, name_hash, mode, primary_script, primary_script_hash, created_by_account_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(id, identity.orgId, identity.connectionId, sealed.name, sealed.nameHash, mode, sealed.primaryScript, sealed.primaryScriptHash, identity.accountId, now, now),
        ...(primaryScript === null ? [] : [copyRepoLink(db, identity, id, primaryScript, sealed.primaryScriptLookup!)]),
      ],
    );
  } catch (error) {
    if (isUniqueViolation(error, "projects")) return duplicate();
    throw error;
  }
  notifyLive(waiter, env, identity.orgId, { seq });
  return text(JSON.stringify({ project: { id, name, mode, primary_script: primaryScript } }));
}

/** `live` is set once `prepare` has resolved the Project of a write tool; the first activity write of the call consumes it. */
type ToolContext = {
  env: Env;
  db: D1Database;
  identity: McpIdentity;
  actorLabel: string | null;
  waiter: Waiter | undefined;
  live: { callId: string; started: Promise<void> } | null;
};

const WRITE_TOOLS = new Set(["projects.repoint", "projects.import", "resources.attach", "resources.detach", "resources.provision", "resources.acquire", "workers.update_from_artifact", "previews.delete"]);

/** `writeWithActivity` plus the payload-free live notify; a pending `tool.start` is closed by passing its call id. */
async function commit(ctx: ToolContext, activity: ActivityInput, buildWrites: () => D1PreparedStatement[]): Promise<void> {
  const seq = await writeWithActivity(ctx.db, ctx.env.TOKEN_ENCRYPTION_KEY, ctx.identity, activity, buildWrites);
  const live = ctx.live;
  ctx.live = null;
  notifyLive(ctx.waiter, ctx.env, ctx.identity.orgId, live ? { seq, call_id: live.callId } : { seq }, live?.started);
}
type ResolvedProject = { id: string; org_id: string; connection_id: string; name: string; mode: string; primary_script: string | null };
type ResourceRow = { id: string; project_id: string; kind: string; cloudflare_id: string; label: string | null };

const MAX_DISCOVER = 100;
const CF_UNAVAILABLE = "Cloudflare unavailable, retry";
const CF_DENIED = "Cloudflare denied access to this account's databases";
const CF_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** Logs a `tool.error` activity row (empty payload, the reason as summary) and returns the tool error. `projectId` is null when the Project was never resolved. */
async function refuse(ctx: ToolContext, tool: string, projectId: string | null, reason: string, changes?: { kind: string; id: string; op: string }[]): Promise<ToolResult> {
  await commit(ctx, { projectId, event: "tool.error", tool, summary: reason, payload: changes ? { changes } : {}, actorLabel: ctx.actorLabel }, () => []);
  return text(reason, true);
}

type CfAuth = { token: string; cfAccountId: string };
/** Returned by a `withCfToken` step when Cloudflare answered 401 to the token; `unauthorized` is the refusal used if the retry also gets 401. */
type CfUnauthorized = { unauthorized: string };

/**
 * Runs a tool's Cloudflare work with a token from `cfTokenFor`. A step that returns `{ unauthorized }` (Cloudflare 401) drops the
 * cached token and runs once more from its start with a fresh one; a second 401 refuses with that message. 403 is not a 401:
 * steps refuse on it themselves and are never retried. Steps must be safe to re-run (provision re-checks existence first).
 */
async function withCfToken(ctx: ToolContext, tool: string, project: ResolvedProject, run: (auth: CfAuth) => Promise<ToolResult | CfUnauthorized>): Promise<ToolResult> {
  for (let attempt = 0; ; attempt++) {
    const auth = await cfTokenFor(ctx.env, ctx.identity, project);
    if (!auth.ok) return refuse(ctx, tool, project.id, auth.message);
    const result = await run(auth);
    if (!("unauthorized" in result)) return result;
    if (attempt === 1) return refuse(ctx, tool, project.id, result.unauthorized);
    dropCachedToken(project.connection_id);
  }
}

/** Logs a `tool.end` row with no `changes` (reads) and returns the JSON result. */
async function finishRead(ctx: ToolContext, tool: string, projectId: string, summary: string, result: unknown, payload: unknown = {}): Promise<ToolResult> {
  await commit(ctx, { projectId, event: "tool.end", tool, summary, payload, actorLabel: ctx.actorLabel }, () => []);
  return text(JSON.stringify(result));
}

export type ArgType = "string" | "integer" | "object" | "array";

/**
 * Optional arguments that `checkArgs` type-checks, per tool. Each type must equal the advertised `inputSchema` type
 * (a test walks `toolDefinitions` to keep them in step). `projects.create` validates its own `primary_script`.
 */
export const checkedOptionalArgs = {
  "projects.import": { name: "string", mode: "string", primary_script: "string" },
  "resources.attach": { label: "string" },
  "resources.provision": { label: "string" },
  "workers.update_from_artifact": { message: "string" },
  "d1.report": { table: "string", page: "integer", page_size: "integer", sort: "object", filters: "array" },
} as const satisfies Record<string, Record<string, ArgType>>;

function hasArgType(value: unknown, type: ArgType): boolean {
  if (type === "string") return typeof value === "string";
  if (type === "integer") return typeof value === "number" && Number.isInteger(value);
  if (type === "array") return Array.isArray(value);
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Returns an error message when `args` has a key outside `allowed`, a missing/invalid required string, or an optional value of the wrong type. Value rules stay with each tool. */
function checkArgs(args: Record<string, unknown>, required: string[], optional: Record<string, ArgType> = {}): string | null {
  for (const key of Object.keys(args)) {
    if (!required.includes(key) && !Object.hasOwn(optional, key)) return `Unknown argument: ${key.slice(0, 40)}`;
  }
  for (const key of required) {
    if (typeof args[key] !== "string" || !(args[key] as string).trim()) return `${key} is required and must be a non-empty string`;
  }
  for (const [key, type] of Object.entries(optional)) {
    if (args[key] !== undefined && !hasArgType(args[key], type)) return `${key} must be ${type === "string" ? "a string" : `an ${type}`}`;
  }
  return null;
}

/** Sealed `projects` columns plus their lookup hashes (project-crypto.ts). */
export async function sealProjectFields(key: string | undefined, name: string, primaryScript: string | null) {
  return {
    name: await sealField(key, F.projectName, name),
    nameHash: await fieldHash(key, F.projectName, name),
    primaryScript: await sealField(key, F.primaryScript, primaryScript),
    primaryScriptHash: primaryScript === null ? null : await fieldHash(key, F.primaryScript, primaryScript),
    primaryScriptLookup: primaryScript === null ? null : await lookupHashes(key, F.primaryScript, primaryScript),
  };
}

/** True when the org already has a Project with this exact name (hash, or plaintext on a row the seal job has not reached). */
export async function projectNameTaken(db: D1Database, key: string | undefined, orgId: string, name: string): Promise<boolean> {
  const [hash, unkeyed] = await lookupHashes(key, F.projectName, name);
  return (
    (await db.prepare("SELECT 1 AS hit FROM projects WHERE org_id = ? AND (name_hash IN (?, ?) OR (name_hash IS NULL AND name = ?)) LIMIT 1").bind(orgId, hash, unkeyed, name).first()) !== null
  );
}

/** Opens a project row's sealed name and Worker. */
export async function openProject<T extends { name: string; primary_script?: string | null }>(key: string | undefined, row: T): Promise<T> {
  const opened = { ...row, name: await openField(key, F.projectName, row.name) };
  if (row.primary_script !== undefined) opened.primary_script = await openField(key, F.primaryScript, row.primary_script);
  return opened;
}

/** A Project id or an exact name, only ever within the caller's org (another org's id resolves to nothing). */
async function resolveProject(db: D1Database, key: string | undefined, orgId: string, ref: string): Promise<ResolvedProject | null> {
  const [hash, unkeyed] = await lookupHashes(key, F.projectName, ref);
  const row = await db
    .prepare(
      `SELECT id, org_id, connection_id, name, mode, primary_script FROM projects
        WHERE org_id = ? AND (id = ? OR name_hash IN (?, ?) OR (name_hash IS NULL AND name = ?)) ORDER BY (id = ?) DESC LIMIT 1`,
    )
    .bind(orgId, ref, hash, unkeyed, ref, ref)
    .first<ResolvedProject>();
  return row ? openProject(key, row) : null;
}

type Prepared = { project: ResolvedProject } | { error: ToolResult };

/** Validates the arguments, then resolves the Project; every failure is already logged as `tool.error`. */
async function prepare(ctx: ToolContext, tool: string, args: Record<string, unknown>, required: string[], optional: Record<string, ArgType> = {}): Promise<Prepared> {
  const invalid = checkArgs(args, required, optional);
  if (invalid) return { error: await refuse(ctx, tool, null, invalid) };
  if ("kind" in args && args.kind !== "d1") return { error: await refuse(ctx, tool, null, "kind must be 'd1'") };
  const project = await resolveProject(ctx.db, ctx.env.TOKEN_ENCRYPTION_KEY, ctx.identity.orgId, (args.project as string).trim());
  if (!project) return { error: await refuse(ctx, tool, null, "Project not found") };
  if (WRITE_TOOLS.has(tool)) {
    const callId = crypto.randomUUID();
    const started = startLive(ctx.waiter, ctx.env, ctx.identity.orgId, { call_id: callId, tool, actor_label: ctx.actorLabel, project_id: project.id, at: new Date().toISOString() });
    ctx.live = { callId, started };
  }
  return { project };
}

const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_MANIFEST_RESOURCES = 200;
const MAX_MANIFEST_WORKERS = 50;
const MAX_MANIFEST_LABEL = 80;
const CF_CHECK_BATCH = 10;

type RuntimeExport = {
  runtimeId: string;
  name: string;
  workers: string[];
  resources: { kind: string; cloudflareId: string; label: string | null }[];
};

function hasExactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}
const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Strict check of the untrusted export text. Returns the first offending field name on failure. */
function parseRuntimeExport(raw: string): { ok: RuntimeExport } | { field: string } {
  if (new TextEncoder().encode(raw).length > MAX_MANIFEST_BYTES) return { field: "manifest" };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { field: "manifest" };
  }
  if (!isPlainObject(value)) return { field: "manifest" };
  for (const key of Object.keys(value)) {
    if (!["format", "version", "exported_at", "project", "workers", "resources"].includes(key)) return { field: key.slice(0, 40) };
  }
  if (value.format !== "flarepunk.runtime-project") return { field: "format" };
  if (value.version !== 1) return { field: "version" };
  if (typeof value.exported_at !== "string" || value.exported_at.length > 64) return { field: "exported_at" };
  const project = value.project;
  if (!isPlainObject(project) || !hasExactKeys(project, ["runtime_id", "name"])) return { field: "project" };
  if (typeof project.runtime_id !== "string" || !CF_ID_PATTERN.test(project.runtime_id)) return { field: "project.runtime_id" };
  const name = typeof project.name === "string" ? project.name.trim() : "";
  if (!name || name.length > 100) return { field: "project.name" };
  if (!Array.isArray(value.workers) || value.workers.length > MAX_MANIFEST_WORKERS) return { field: "workers" };
  const workers: string[] = [];
  for (const worker of value.workers) {
    if (typeof worker !== "string" || !worker.trim() || worker.length > 100 || workers.includes(worker)) return { field: "workers" };
    workers.push(worker);
  }
  if (!Array.isArray(value.resources) || value.resources.length > MAX_MANIFEST_RESOURCES) return { field: "resources" };
  const resources: RuntimeExport["resources"] = [];
  const seen = new Set<string>();
  for (const entry of value.resources) {
    if (!isPlainObject(entry) || !hasExactKeys(entry, ["kind", "cloudflare_id", "label"])) return { field: "resources" };
    if (typeof entry.kind !== "string" || !/^[a-z0-9_-]{1,32}$/.test(entry.kind)) return { field: "resources.kind" };
    if (typeof entry.cloudflare_id !== "string" || !CF_ID_PATTERN.test(entry.cloudflare_id)) return { field: "resources.cloudflare_id" };
    if (entry.label !== null && (typeof entry.label !== "string" || entry.label.length > MAX_MANIFEST_LABEL)) return { field: "resources.label" };
    const key = `${entry.kind}:${entry.cloudflare_id}`;
    if (seen.has(key)) return { field: "resources" };
    seen.add(key);
    resources.push({ kind: entry.kind, cloudflareId: entry.cloudflare_id, label: entry.label === "" ? null : entry.label });
  }
  return { ok: { runtimeId: project.runtime_id, name, workers, resources } };
}

type CfProbe = "found" | "missing" | "unauthorized" | "denied" | "unavailable";
async function probeCf(token: string, path: string): Promise<CfProbe> {
  let status: number;
  try {
    status = (await cfStatus(token, "GET", path)).status;
  } catch {
    return "unavailable";
  }
  if (status === 404) return "missing";
  if (status === 401) return "unauthorized";
  if (status === 403) return "denied";
  return status >= 200 && status < 300 ? "found" : "unavailable";
}

type ImportSkip = { kind: string; cloudflare_id: string; reason: string };

/**
 * One-shot copy of a runtime-project export into a new Project on the token's Connection. The manifest is untrusted:
 * every attached id is checked against the token's Cloudflare account first, then one batch writes everything.
 */
async function importProject(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = "projects.import";
  const invalid = checkArgs(args, ["manifest"], checkedOptionalArgs[tool]);
  if (invalid) return refuse(ctx, tool, null, invalid);
  if (args.mode !== undefined && args.mode !== "production" && args.mode !== "preview") return refuse(ctx, tool, null, "mode must be 'production' or 'preview'");
  const mode = (args.mode ?? "production") as "production" | "preview";
  const asked = typeof args.name === "string" ? args.name.trim() : null;
  if (asked !== null && (!asked || asked.length > 100)) return refuse(ctx, tool, null, "name must be 1-100 characters");
  const parsed = parseRuntimeExport(args.manifest as string);
  if ("field" in parsed) return refuse(ctx, tool, null, `This is not a valid Flarepunk export: ${parsed.field}`);
  const exported = parsed.ok;

  const projectId = newId();
  const callId = crypto.randomUUID();
  const started = startLive(ctx.waiter, ctx.env, ctx.identity.orgId, { call_id: callId, tool, actor_label: ctx.actorLabel, project_id: projectId, at: new Date().toISOString() });
  ctx.live = { callId, started };

  const name = asked ?? exported.name;
  const importSource = `runtime:${exported.runtimeId}`;
  const key = ctx.env.TOKEN_ENCRYPTION_KEY;
  const importedRow = await ctx.db.prepare("SELECT name FROM projects WHERE org_id = ? AND import_source = ?").bind(ctx.identity.orgId, importSource).first<{ name: string }>();
  const imported = importedRow ? await openProject(key, importedRow) : null;
  if (imported) return refuse(ctx, tool, null, `Runtime project ${exported.name} was already imported as ${imported.name}`);
  if (await projectNameTaken(ctx.db, key, ctx.identity.orgId, name)) return refuse(ctx, tool, null, `A project named ${name} already exists. Pass \`name\` to import under another name.`);

  let primaryScript: string | null = null;
  if (typeof args.primary_script === "string") {
    if (!exported.workers.includes(args.primary_script)) return refuse(ctx, tool, null, `primary_script is not one of this export's Workers: ${exported.workers.join(", ") || "none"}`);
    primaryScript = args.primary_script;
  } else if (exported.workers.length === 1) {
    primaryScript = exported.workers[0]!;
  } else if (exported.workers.length > 1) {
    return refuse(ctx, tool, null, `This export has several Workers: ${exported.workers.join(", ")}. Pass \`primary_script\`.`);
  }

  const skipped: ImportSkip[] = [];
  const candidates: RuntimeExport["resources"] = [];
  for (const resource of exported.resources) {
    if (resource.kind !== "d1") {
      skipped.push({ kind: resource.kind, cloudflare_id: resource.cloudflareId, reason: "kind not supported yet" });
      continue;
    }
    const held = await findHeldResource(ctx.db, key, ctx.identity.connectionId, resource.cloudflareId);
    if (held) skipped.push({ kind: "d1", cloudflare_id: resource.cloudflareId, reason: `already attached to ${held.project_name}` });
    else candidates.push(resource);
  }

  const warnings: string[] = [];
  let attached: RuntimeExport["resources"] = [];
  let missing: RuntimeExport["resources"] = [];
  const planned = { id: projectId, org_id: ctx.identity.orgId, connection_id: ctx.identity.connectionId, name, mode, primary_script: primaryScript };
  const checked = await withCfToken(ctx, tool, planned, async (auth) => {
    const failure = async (probe: CfProbe): Promise<ToolResult | CfUnauthorized | null> => {
      if (probe === "unauthorized") return { unauthorized: CF_DENIED };
      if (probe === "denied") return refuse(ctx, tool, null, CF_DENIED);
      if (probe === "unavailable") return refuse(ctx, tool, null, CF_UNAVAILABLE);
      return null;
    };
    warnings.length = 0;
    attached = [];
    missing = [];
    primaryScript = planned.primary_script;
    if (primaryScript !== null) {
      let probe = await probeCf(auth.token, `/accounts/${auth.cfAccountId}/workers/scripts/${encodeURIComponent(primaryScript)}`);
      // A Worker that has only previews (no deployed script) 404s on /scripts but exists as a service.
      if (probe === "missing") probe = await probeCf(auth.token, `/accounts/${auth.cfAccountId}/workers/services/${encodeURIComponent(primaryScript)}`);
      const failed = await failure(probe);
      if (failed) return failed;
      if (probe === "missing") {
        warnings.push(`Worker ${primaryScript} was not found in this Cloudflare account; primary_script is empty`);
        primaryScript = null;
      }
    }
    for (let i = 0; i < candidates.length; i += CF_CHECK_BATCH) {
      const chunk = candidates.slice(i, i + CF_CHECK_BATCH);
      const probes = await Promise.all(chunk.map((resource) => probeCf(auth.token, `/accounts/${auth.cfAccountId}/d1/database/${resource.cloudflareId}`)));
      for (const probe of probes) {
        const failed = await failure(probe);
        if (failed) return failed;
      }
      chunk.forEach((resource, index) => (probes[index] === "found" ? attached : missing).push(resource));
    }
    return text("");
  });
  if (checked.isError) return checked;
  for (const resource of missing) skipped.push({ kind: "d1", cloudflare_id: resource.cloudflareId, reason: "not in this Cloudflare account" });

  const now = new Date().toISOString();
  const rows = await Promise.all(attached.map(async (resource) => ({ id: newId(), resource, label: await sealField(key, F.resourceLabel, resource.label) })));
  const sealedProject = await sealProjectFields(key, name, primaryScript);
  const changes = [{ kind: "project", op: "create", id: projectId }, ...rows.map((row) => ({ kind: "resource", op: "attach", id: row.id }))];
  try {
    await commit(
      ctx,
      {
        projectId,
        event: "tool.end",
        tool,
        summary: `Imported runtime project ${exported.name} as ${name}: ${rows.length} attached, ${skipped.length} skipped`,
        payload: { changes },
        actorLabel: ctx.actorLabel,
      },
      () => [
        ctx.db
          .prepare(
            `INSERT INTO projects (id, org_id, connection_id, name, name_hash, mode, primary_script, primary_script_hash, import_source, created_by_account_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(projectId, ctx.identity.orgId, ctx.identity.connectionId, sealedProject.name, sealedProject.nameHash, mode, sealedProject.primaryScript, sealedProject.primaryScriptHash, importSource, ctx.identity.accountId, now, now),
        ...rows.map((row) =>
          ctx.db
            .prepare("INSERT INTO project_resources (id, org_id, project_id, connection_id, kind, cloudflare_id, label, created_at) VALUES (?, ?, ?, ?, 'd1', ?, ?, ?)")
            .bind(row.id, ctx.identity.orgId, projectId, ctx.identity.connectionId, row.resource.cloudflareId, row.label, now),
        ),
        ...(primaryScript === null ? [] : [copyRepoLink(ctx.db, ctx.identity, projectId, primaryScript, sealedProject.primaryScriptLookup!)]),
      ],
    );
  } catch (error) {
    if (isUniqueViolation(error, "projects") || isUniqueViolation(error, "project_resources")) return refuse(ctx, tool, null, "Another change touched these resources; retry");
    throw error;
  }
  return text(
    JSON.stringify({
      project: { id: projectId, name, mode, primary_script: primaryScript },
      attached: attached.map((resource) => ({ cloudflare_id: resource.cloudflareId, label: resource.label })),
      skipped,
      warnings,
    }),
  );
}

const REPOINT_RECONNECT = "Reconnect required: sign in with Cloudflare again";
const MAX_CONFLICT_LABELS = 5;

/**
 * Moves a Project to the Connection the caller's token is bound to. No Cloudflare call: same account only, owner only,
 * and any resource or preview already held by another Project on the target refuses the whole move.
 */
async function repointProject(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = "projects.repoint";
  const prepared = await prepare(ctx, tool, args, ["project"]);
  if ("error" in prepared) return prepared.error;
  const { project } = prepared;
  const { db, identity } = ctx;
  const membership = await db.prepare("SELECT role FROM memberships WHERE org_id = ? AND account_id = ?").bind(identity.orgId, identity.accountId).first<{ role: string }>();
  if (membership?.role !== "owner") return refuse(ctx, tool, project.id, "Only an organization owner can move a Project to another connection");
  const target = await db
    .prepare("SELECT id, cf_account_id, cf_account_name FROM cf_connections WHERE id = ? AND owner_account_id = ? AND revoked_at IS NULL AND token_client = 'mcp'")
    .bind(identity.connectionId, identity.accountId)
    .first<{ id: string; cf_account_id: string; cf_account_name: string | null }>();
  if (!target) return refuse(ctx, tool, project.id, REPOINT_RECONNECT);
  const key = ctx.env.TOKEN_ENCRYPTION_KEY;
  target.cf_account_name = await openField(key, F.cfAccountName, target.cf_account_name);
  if (project.connection_id === target.id) {
    await commit(ctx, { projectId: project.id, event: "tool.end", tool, summary: `Project ${project.name} already uses this connection`, payload: {}, actorLabel: ctx.actorLabel }, () => []);
    return text(JSON.stringify({ repointed: false, project: { id: project.id, name: project.name }, cf_account_name: target.cf_account_name }));
  }
  const current = await db.prepare("SELECT cf_account_id, cf_account_name FROM cf_connections WHERE id = ?").bind(project.connection_id).first<{ cf_account_id: string; cf_account_name: string | null }>();
  if (!current || current.cf_account_id !== target.cf_account_id) {
    const name = (current && (await openField(key, F.cfAccountName, current.cf_account_name))) ?? "another account";
    return refuse(ctx, tool, project.id, `This Project lives in Cloudflare account ${name}. Sign in to that account from this agent to move it.`);
  }
  const resourceHits = await db
    .prepare(
      `SELECT kind, cloudflare_id, label FROM project_resources WHERE connection_id = ? AND project_id != ?
       AND (kind, cloudflare_id) IN (SELECT kind, cloudflare_id FROM project_resources WHERE project_id = ?)`,
    )
    .bind(target.id, project.id, project.id)
    .all<{ kind: string; cloudflare_id: string; label: string | null }>();
  const previewHits = await db
    .prepare(
      `SELECT worker, name FROM project_previews WHERE connection_id = ? AND project_id != ?
       AND (COALESCE(worker_hash, worker), COALESCE(name_hash, name)) IN (SELECT COALESCE(worker_hash, worker), COALESCE(name_hash, name) FROM project_previews WHERE project_id = ?)`,
    )
    .bind(target.id, project.id, project.id)
    .all<{ worker: string; name: string }>();
  const hits = [
    ...(await Promise.all((resourceHits.results ?? []).map(async (row) => (await openField(key, F.resourceLabel, row.label)) ?? `${row.kind} ${row.cloudflare_id}`))),
    ...(await Promise.all((previewHits.results ?? []).map(async (row) => `${await openField(key, F.previewWorker, row.worker)}/${await openField(key, F.previewName, row.name)}`))),
  ];
  if (hits.length > 0) {
    return refuse(ctx, tool, project.id, `${hits.length} item(s) are already attached to another Project on this connection: ${hits.slice(0, MAX_CONFLICT_LABELS).join(", ")}`);
  }
  const now = new Date().toISOString();
  try {
    await commit(
      ctx,
      {
        projectId: project.id,
        event: "tool.end",
        tool,
        summary: `Moved project ${project.name} to this connection (${target.cf_account_name ?? "unnamed account"})`,
        payload: { changes: [{ kind: "project", op: "repoint", id: project.id }] },
        actorLabel: ctx.actorLabel,
      },
      () => [
        db.prepare("UPDATE projects SET connection_id = ?, updated_at = ? WHERE id = ? AND org_id = ? AND connection_id = ?").bind(target.id, now, project.id, project.org_id, project.connection_id),
        db.prepare("UPDATE project_resources SET connection_id = ? WHERE project_id = ? AND connection_id = ?").bind(target.id, project.id, project.connection_id),
        db.prepare("UPDATE project_previews SET connection_id = ? WHERE project_id = ? AND connection_id = ?").bind(target.id, project.id, project.connection_id),
      ],
    );
  } catch (error) {
    if (isUniqueViolation(error, "project_resources") || isUniqueViolation(error, "project_previews")) return refuse(ctx, tool, project.id, "Another change touched this Project; retry");
    throw error;
  }
  return text(JSON.stringify({ repointed: true, project: { id: project.id, name: project.name }, cf_account_name: target.cf_account_name }));
}

async function discoverResources(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult> {
  const prepared = await prepare(ctx, "resources.discover", args, ["project", "kind"]);
  if ("error" in prepared) return prepared.error;
  const { project } = prepared;
  let databases: { uuid?: unknown; name?: unknown }[] = [];
  let more = false;
  const fetched = await withCfToken(ctx, "resources.discover", project, async (auth) => {
    try {
      const { status, body: response } = await cfStatus<{ result?: { uuid?: unknown; name?: unknown }[]; result_info?: { total_count?: number } }>(
        auth.token,
        "GET",
        `/accounts/${auth.cfAccountId}/d1/database?per_page=${MAX_DISCOVER}`,
      );
      if (status === 401) return { unauthorized: CF_DENIED };
      if (status === 403) return refuse(ctx, "resources.discover", project.id, CF_DENIED);
      if (status < 200 || status >= 300 || !response) return refuse(ctx, "resources.discover", project.id, CF_UNAVAILABLE);
      databases = Array.isArray(response.result) ? response.result : [];
      more = Number(response.result_info?.total_count ?? 0) > MAX_DISCOVER;
    } catch {
      return refuse(ctx, "resources.discover", project.id, CF_UNAVAILABLE);
    }
    return text("");
  });
  if (fetched.isError) return fetched;
  const held = await ctx.db
    .prepare(
      `SELECT r.cloudflare_id, p.name FROM project_resources r JOIN projects p ON p.id = r.project_id
       WHERE r.connection_id = ? AND r.kind = 'd1'`,
    )
    .bind(project.connection_id)
    .all<{ cloudflare_id: string; name: string }>();
  const attachedTo = new Map(
    await Promise.all((held.results ?? []).map(async (row) => [row.cloudflare_id, await openField(ctx.env.TOKEN_ENCRYPTION_KEY, F.projectName, row.name)] as const)),
  );
  const truncated = more || databases.length > MAX_DISCOVER;
  const listed = databases
    .slice(0, MAX_DISCOVER)
    .filter((database) => typeof database.uuid === "string")
    .map((database) => ({ id: database.uuid as string, name: String(database.name ?? ""), attached_to: attachedTo.get(database.uuid as string) ?? null }));
  return finishRead(ctx, "resources.discover", project.id, `Discovered ${listed.length} D1 database(s)`, { databases: listed, truncated });
}

async function listResources(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult> {
  const prepared = await prepare(ctx, "resources.list", args, ["project"]);
  if ("error" in prepared) return prepared.error;
  const { project } = prepared;
  const rows = await ctx.db
    .prepare("SELECT id, kind, cloudflare_id, label FROM project_resources WHERE project_id = ? AND org_id = ? ORDER BY created_at, id")
    .bind(project.id, project.org_id)
    .all<{ id: string; kind: string; cloudflare_id: string; label: string | null }>();
  const resources = await Promise.all(
    (rows.results ?? []).map(async (row) => ({ id: row.id, kind: row.kind, cloudflare_id: row.cloudflare_id, label: await openField(ctx.env.TOKEN_ENCRYPTION_KEY, F.resourceLabel, row.label) })),
  );
  return finishRead(ctx, "resources.list", project.id, `Listed ${resources.length} resource(s)`, { resources });
}

async function findHeldResource(db: D1Database, key: string | undefined, connectionId: string, cloudflareId: string): Promise<(ResourceRow & { project_name: string }) | null> {
  const row = await db
    .prepare(
      `SELECT r.id, r.project_id, r.kind, r.cloudflare_id, r.label, p.name AS project_name
       FROM project_resources r JOIN projects p ON p.id = r.project_id
       WHERE r.connection_id = ? AND r.kind = 'd1' AND r.cloudflare_id = ?`,
    )
    .bind(connectionId, cloudflareId)
    .first<ResourceRow & { project_name: string }>();
  if (!row) return null;
  return { ...row, label: await openField(key, F.resourceLabel, row.label), project_name: await openField(key, F.projectName, row.project_name) };
}

/**
 * Duplicate behaviour: re-attaching a database to the Project that already holds it is idempotent (the existing
 * Resource is returned, nothing is written except a `tool.end` row without `changes`); a database held by another
 * Project in the same Connection is refused, naming that Project.
 */
async function attachResource(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = "resources.attach";
  const prepared = await prepare(ctx, tool, args, ["project", "kind", "cloudflare_id"], checkedOptionalArgs["resources.attach"]);
  if ("error" in prepared) return prepared.error;
  const { project } = prepared;
  const cloudflareId = (args.cloudflare_id as string).trim();
  if (!CF_ID_PATTERN.test(cloudflareId)) return refuse(ctx, tool, project.id, "cloudflare_id is not a valid database id");
  let label: string | null = null;
  if (args.label !== undefined) {
    label = (args.label as string).trim();
    if (!label || label.length > 100) return refuse(ctx, tool, project.id, "label must be 1-100 characters");
  }
  const checked = await withCfToken(ctx, tool, project, async (auth) => {
    let status: number;
    try {
      status = (await cfStatus(auth.token, "GET", `/accounts/${auth.cfAccountId}/d1/database/${cloudflareId}`)).status;
    } catch {
      return refuse(ctx, tool, project.id, CF_UNAVAILABLE);
    }
    if (status === 404) return refuse(ctx, tool, project.id, "database not found in this Cloudflare account");
    if (status === 401) return { unauthorized: CF_DENIED };
    if (status === 403) return refuse(ctx, tool, project.id, CF_DENIED);
    if (status < 200 || status >= 300) return refuse(ctx, tool, project.id, CF_UNAVAILABLE);
    return text("");
  });
  if (checked.isError) return checked;

  const outcome = async (held: ResourceRow & { project_name: string }): Promise<ToolResult> => {
    if (held.project_id !== project.id) {
      return refuse(ctx, tool, project.id, `This database is already attached to project "${held.project_name}"; detach it there first`);
    }
    await commit(
      ctx,
      { projectId: project.id, event: "tool.end", tool, summary: `Resource ${held.id} was already attached`, payload: {}, actorLabel: ctx.actorLabel },
      () => [],
    );
    return text(JSON.stringify({ resource: { id: held.id, kind: held.kind, cloudflare_id: held.cloudflare_id, label: held.label } }));
  };

  const existing = await findHeldResource(ctx.db, ctx.env.TOKEN_ENCRYPTION_KEY, project.connection_id, cloudflareId);
  if (existing) return outcome(existing);

  const id = newId();
  const sealedLabel = await sealField(ctx.env.TOKEN_ENCRYPTION_KEY, F.resourceLabel, label);
  try {
    await commit(
      ctx,
      {
        projectId: project.id,
        event: "tool.end",
        tool,
        summary: `Attached d1 ${label ?? cloudflareId} to ${project.name}`,
        payload: { changes: [{ kind: "resource", id, op: "attach" }] },
        actorLabel: ctx.actorLabel,
      },
      () => [
        ctx.db
          .prepare("INSERT INTO project_resources (id, org_id, project_id, connection_id, kind, cloudflare_id, label, created_at) VALUES (?, ?, ?, ?, 'd1', ?, ?, ?)")
          .bind(id, project.org_id, project.id, project.connection_id, cloudflareId, sealedLabel, new Date().toISOString()),
      ],
    );
  } catch (error) {
    if (!isUniqueViolation(error, "project_resources")) throw error;
    const raced = await findHeldResource(ctx.db, ctx.env.TOKEN_ENCRYPTION_KEY, project.connection_id, cloudflareId);
    if (raced) return outcome(raced);
    throw error;
  }
  return text(JSON.stringify({ resource: { id, kind: "d1", cloudflare_id: cloudflareId, label } }));
}

async function detachResource(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = "resources.detach";
  const prepared = await prepare(ctx, tool, args, ["project", "resource_id"]);
  if ("error" in prepared) return prepared.error;
  const { project } = prepared;
  const resourceId = (args.resource_id as string).trim();
  const row = await ctx.db
    .prepare("SELECT id, project_id, kind, cloudflare_id, label FROM project_resources WHERE id = ? AND project_id = ? AND org_id = ?")
    .bind(resourceId, project.id, project.org_id)
    .first<ResourceRow>();
  if (!row) return refuse(ctx, tool, project.id, "Resource not found");
  row.label = await openField(ctx.env.TOKEN_ENCRYPTION_KEY, F.resourceLabel, row.label);
  await commit(
    ctx,
    {
      projectId: project.id,
      event: "tool.end",
      tool,
      summary: `Detached ${row.kind} ${row.label ?? row.cloudflare_id} from ${project.name}`,
      payload: { changes: [{ kind: "resource", id: row.id, op: "detach" }] },
      actorLabel: ctx.actorLabel,
    },
    () => [ctx.db.prepare("DELETE FROM project_resources WHERE id = ? AND project_id = ? AND org_id = ?").bind(row.id, project.id, project.org_id)],
  );
  return text(JSON.stringify({ ok: true }));
}

async function d1Report(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = "d1.report";
  const invalid = checkArgs(args, ["project", "database", "report"], checkedOptionalArgs["d1.report"]);
  if (invalid) return refuse(ctx, tool, null, invalid);
  const project = await resolveProject(ctx.db, ctx.env.TOKEN_ENCRYPTION_KEY, ctx.identity.orgId, (args.project as string).trim());
  if (!project) return refuse(ctx, tool, null, "Project not found");
  const notAttached = "Database is not attached to this Project";
  const database = (args.database as string).trim();
  let resource = await ctx.db
    .prepare("SELECT id, project_id, kind, cloudflare_id, label FROM project_resources WHERE project_id = ? AND org_id = ? AND kind = 'd1' AND cloudflare_id = ?")
    .bind(project.id, project.org_id, database)
    .first<ResourceRow>();
  if (resource) resource.label = await openField(ctx.env.TOKEN_ENCRYPTION_KEY, F.resourceLabel, resource.label);
  return withCfToken(ctx, tool, project, async (auth) => {
    let displayName = resource ? (resource.label ?? resource.cloudflare_id) : "";
    if (!resource) {
      let matches: { uuid: string; name: string }[];
      try {
        const { status, body } = await cfStatus<{ result?: { uuid?: unknown; name?: unknown }[] }>(
          auth.token,
          "GET",
          `/accounts/${auth.cfAccountId}/d1/database?name=${encodeURIComponent(database)}`,
        );
        if (status === 401) return { unauthorized: CF_DENIED };
        if (status === 403) return refuse(ctx, tool, project.id, CF_DENIED);
        if (status < 200 || status >= 300 || !body || !Array.isArray(body.result)) return refuse(ctx, tool, project.id, CF_UNAVAILABLE);
        matches = body.result.flatMap((entry) => (entry.name === database && typeof entry.uuid === "string" ? [{ uuid: entry.uuid, name: entry.name }] : []));
      } catch {
        return refuse(ctx, tool, project.id, CF_UNAVAILABLE);
      }
      if (matches.length > 1) return refuse(ctx, tool, project.id, `More than one Cloudflare database is named "${database}"; use its id`);
      if (matches.length === 0) return refuse(ctx, tool, project.id, notAttached);
      resource =
        (await ctx.db
          .prepare("SELECT id, project_id, kind, cloudflare_id, label FROM project_resources WHERE project_id = ? AND org_id = ? AND kind = 'd1' AND cloudflare_id = ?")
          .bind(project.id, project.org_id, matches[0]!.uuid)
          .first<ResourceRow>()) ?? null;
      if (!resource) return refuse(ctx, tool, project.id, notAttached);
      displayName = matches[0]!.name;
    }
    let report: Awaited<ReturnType<typeof runD1Report>>;
    try {
      report = await runD1Report({
        token: auth.token,
        cfAccountId: auth.cfAccountId,
        database: { id: resource.cloudflare_id, name: displayName },
        args,
      });
    } catch {
      return refuse(ctx, tool, project.id, CF_UNAVAILABLE);
    }
    if (!report.ok) return report.unauthorized ? { unauthorized: report.message } : refuse(ctx, tool, project.id, report.message);
    return finishRead(ctx, tool, project.id, `Reported on ${displayName}`, report.result);
  });
}

// ---- resources.provision and resources.acquire ----

const D1_PAGE_SIZE = 100;
/** Pages followed per listing; a listing that is still not complete after this many pages is treated as a failure, never as "name free". */
const D1_MAX_PAGES = 50;
const MAX_CONFIG_BYTES = 256 * 1024;
const NO_D1_WRITE = "This Cloudflare connection cannot create databases; reconnect and approve D1 write";

type D1Entry = { uuid: string; name: string; fileSize: number };
type D1Listing = { ok: true; entries: D1Entry[] } | { ok: false; message: string; unauthorized?: true };

/** Lists the account's D1 databases (optionally filtered by `name`, which Cloudflare matches as a substring), following every page. */
async function listD1Databases(token: string, cfAccountId: string, name?: string): Promise<D1Listing> {
  const entries: D1Entry[] = [];
  for (let page = 1; page <= D1_MAX_PAGES; page++) {
    const query = new URLSearchParams();
    if (name !== undefined) query.set("name", name);
    query.set("per_page", String(D1_PAGE_SIZE));
    query.set("page", String(page));
    let status: number;
    let body: { result?: { uuid?: unknown; name?: unknown; file_size?: unknown }[]; result_info?: { total_count?: number } } | null;
    try {
      ({ status, body } = await cfStatus<NonNullable<typeof body>>(token, "GET", `/accounts/${cfAccountId}/d1/database?${query}`));
    } catch {
      return { ok: false, message: CF_UNAVAILABLE };
    }
    if (status === 401) return { ok: false, message: CF_DENIED, unauthorized: true };
    if (status === 403) return { ok: false, message: CF_DENIED };
    if (status < 200 || status >= 300 || !body || !Array.isArray(body.result)) return { ok: false, message: CF_UNAVAILABLE };
    for (const entry of body.result) {
      if (typeof entry.uuid === "string" && typeof entry.name === "string") {
        entries.push({ uuid: entry.uuid, name: entry.name, fileSize: typeof entry.file_size === "number" ? entry.file_size : 0 });
      }
    }
    const total = body.result_info?.total_count;
    if (body.result.length < D1_PAGE_SIZE || (typeof total === "number" && page * D1_PAGE_SIZE >= total)) return { ok: true, entries };
  }
  return { ok: false, message: CF_UNAVAILABLE };
}

/**
 * Whether a failed create means the name is taken. UNCONFIRMED against live Cloudflare: HTTP 409, or an error message saying
 * "already exists". Kept in one place so the gate can replace it with the real shape.
 */
function isNameTaken(status: number, body: { errors?: { message?: unknown }[] } | null): boolean {
  if (status === 409) return true;
  return (body?.errors ?? []).some((error) => typeof error.message === "string" && /already exists/i.test(error.message));
}

/**
 * Whether a failed create is Cloudflare refusing a Free-plan limit (database count or storage). UNCONFIRMED against live
 * Cloudflare: the real status and body shape are captured at the gate. Matches loosely: a 4xx whose error message
 * mentions a plan or a limit/quota/maximum being reached or exceeded.
 */
function isFreeLimit(status: number, body: { errors?: { message?: unknown }[] } | null): boolean {
  if (status < 400 || status >= 500) return false;
  return (body?.errors ?? []).some(
    (error) => typeof error.message === "string" && /(free plan|plan limit|quota|limit.*(reached|exceeded)|(reached|exceeded|maximum).*(limit|databases))/i.test(error.message),
  );
}

async function hasD1Write(db: D1Database, connectionId: string): Promise<boolean> {
  const row = await db.prepare("SELECT scopes FROM cf_connections WHERE id = ?").bind(connectionId).first<{ scopes: string }>();
  return (row?.scopes ?? "").split(/[\s,]+/).includes("d1.write");
}

async function provisionResource(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = "resources.provision";
  const prepared = await prepare(ctx, tool, args, ["project", "kind", "name"], checkedOptionalArgs[tool]);
  if ("error" in prepared) return prepared.error;
  const { project } = prepared;
  const name = (args.name as string).trim();
  const invalidName = validateResourceName("d1", name);
  if (invalidName) return refuse(ctx, tool, project.id, invalidName);
  let label: string | null = null;
  if (args.label !== undefined) {
    label = (args.label as string).trim();
    if (!label || label.length > 100) return refuse(ctx, tool, project.id, "label must be 1-100 characters");
  }
  if (!(await hasD1Write(ctx.db, project.connection_id))) return refuse(ctx, tool, project.id, NO_D1_WRITE);
  const existingOutcome = async (match: D1Entry): Promise<ToolResult> => {
    const held = await findHeldResource(ctx.db, ctx.env.TOKEN_ENCRYPTION_KEY, project.connection_id, match.uuid);
    if (!held) return refuse(ctx, tool, project.id, `A D1 database named ${name} already exists (id ${match.uuid}); attach it with resources.attach`);
    if (held.project_id !== project.id) {
      return refuse(ctx, tool, project.id, `This database is already attached to project "${held.project_name}"; detach it there first`);
    }
    return finishRead(
      ctx,
      tool,
      project.id,
      `Resource ${held.id} was already attached`,
      { resource: { id: held.id, kind: held.kind, cloudflare_id: held.cloudflare_id, name: match.name, label: held.label }, created: false },
    );
  };

  // A 401 anywhere in this step re-runs it from the existence check, so a retry never POSTs a create blindly.
  let createdId: string | undefined;
  const created = await withCfToken(ctx, tool, project, async (auth) => {
    const findExact = async (): Promise<{ ok: true; match: D1Entry | null } | { ok: false; message: string; unauthorized?: true }> => {
      const listing = await listD1Databases(auth.token, auth.cfAccountId, name);
      return listing.ok ? { ok: true, match: listing.entries.find((entry) => entry.name === name) ?? null } : listing;
    };
    const first = await findExact();
    if (!first.ok) return first.unauthorized ? { unauthorized: first.message } : refuse(ctx, tool, project.id, first.message);
    if (first.match) return existingOutcome(first.match);

    const gate = provisionGate({ bindingType: "d1" });
    if (!gate.allowed) return refuse(ctx, tool, project.id, gate.reason);

    try {
      const response = await accountCall(auth.token, "POST", `/accounts/${auth.cfAccountId}/d1/database`, JSON.stringify({ name }), "application/json");
      const body = (await response.json().catch(() => null)) as { success?: boolean; errors?: { message?: unknown }[]; result?: { uuid?: unknown } } | null;
      if (isFreeLimit(response.status, body)) return refuse(ctx, tool, project.id, "Free plan limit reached");
      if (response.status === 401) return { unauthorized: NO_D1_WRITE };
      if (response.status === 403) return refuse(ctx, tool, project.id, NO_D1_WRITE);
      if (isNameTaken(response.status, body)) {
        const raced = await findExact();
        if (!raced.ok) return raced.unauthorized ? { unauthorized: raced.message } : refuse(ctx, tool, project.id, raced.message);
        if (!raced.match) return refuse(ctx, tool, project.id, CF_UNAVAILABLE);
        return existingOutcome(raced.match);
      }
      if (!response.ok || body?.success === false || typeof body?.result?.uuid !== "string") return refuse(ctx, tool, project.id, CF_UNAVAILABLE);
      createdId = body.result.uuid;
    } catch {
      return refuse(ctx, tool, project.id, CF_UNAVAILABLE);
    }
    return text("");
  });
  if (createdId === undefined) return created;
  const newDatabaseId = createdId;

  const id = newId();
  const sealedLabel = await sealField(ctx.env.TOKEN_ENCRYPTION_KEY, F.resourceLabel, label);
  try {
    await commit(
      ctx,
      {
        projectId: project.id,
        event: "tool.end",
        tool,
        summary: `Created d1 ${name} in ${project.name}`,
        payload: { changes: [{ kind: "resource", id, op: "create" }] },
        actorLabel: ctx.actorLabel,
      },
      () => [
        ctx.db
          .prepare("INSERT INTO project_resources (id, org_id, project_id, connection_id, kind, cloudflare_id, label, created_at) VALUES (?, ?, ?, ?, 'd1', ?, ?, ?)")
          .bind(id, project.org_id, project.id, project.connection_id, newDatabaseId, sealedLabel, new Date().toISOString()),
      ],
    );
  } catch (error) {
    if (isUniqueViolation(error, "project_resources")) {
      const winner = await findHeldResource(ctx.db, ctx.env.TOKEN_ENCRYPTION_KEY, project.connection_id, newDatabaseId);
      if (winner) return existingOutcome({ uuid: newDatabaseId, name, fileSize: 0 });
    }
    // The database exists in Cloudflare and is never deleted here.
    console.error("provision_attach_failed", newDatabaseId, error instanceof Error ? error.message : String(error));
    const reason = `Created database ${name} (id ${newDatabaseId}) but could not attach it; run resources.attach`;
    try {
      return await refuse(ctx, tool, project.id, reason);
    } catch {
      return text(reason, true);
    }
  }
  return text(JSON.stringify({ resource: { id, kind: "d1", cloudflare_id: newDatabaseId, name, label }, created: true }));
}

type ConfigFormat = "wrangler.jsonc" | "wrangler.json" | "wrangler.toml" | "cf";

function detectFormat(path: string, configText: string): ConfigFormat | null {
  if (path === "wrangler.jsonc" || path === "wrangler.json" || path === "wrangler.toml") return path;
  return configText.includes(CF_MARKER) ? "cf" : null;
}

/** Cloudflare names of the Project's attached D1 databases, by name. A database Cloudflare no longer has (404) is skipped with a warning. */
async function attachedD1Names(
  ctx: ToolContext,
  project: ResolvedProject,
  auth: { token: string; cfAccountId: string },
): Promise<{ ok: true; idsByName: Map<string, string>; warnings: string[] } | { ok: false; message: string; unauthorized?: true }> {
  const rows = await ctx.db
    .prepare("SELECT cloudflare_id FROM project_resources WHERE project_id = ? AND org_id = ? AND kind = 'd1' ORDER BY created_at, id")
    .bind(project.id, project.org_id)
    .all<{ cloudflare_id: string }>();
  const idsByName = new Map<string, string>();
  const warnings: string[] = [];
  for (const row of rows.results ?? []) {
    let status: number;
    let body: { result?: { name?: unknown } } | null;
    try {
      ({ status, body } = await cfStatus<{ result?: { name?: unknown } }>(auth.token, "GET", `/accounts/${auth.cfAccountId}/d1/database/${encodeURIComponent(row.cloudflare_id)}`));
    } catch {
      return { ok: false, message: CF_UNAVAILABLE };
    }
    if (status === 404) {
      warnings.push(`Attached database ${row.cloudflare_id} no longer exists in Cloudflare and was skipped`);
      continue;
    }
    if (status === 401) return { ok: false, message: CF_DENIED, unauthorized: true };
    if (status === 403) return { ok: false, message: CF_DENIED };
    if (status < 200 || status >= 300 || typeof body?.result?.name !== "string") return { ok: false, message: CF_UNAVAILABLE };
    if (!idsByName.has(body.result.name)) idsByName.set(body.result.name, row.cloudflare_id);
  }
  return { ok: true, idsByName, warnings };
}

async function acquireConfig(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = "resources.acquire";
  const invalid = checkArgs(args, ["project"], { config: "object" });
  if (invalid) return refuse(ctx, tool, null, invalid);
  const config = args.config;
  if (config === undefined) return refuse(ctx, tool, null, "config is required and must be an object");
  const { path, text: configText, ...extra } = config as Record<string, unknown>;
  const extraKey = Object.keys(extra)[0];
  if (extraKey) return refuse(ctx, tool, null, `Unknown argument: config.${extraKey.slice(0, 40)}`);
  if (typeof path !== "string" || !path.trim()) return refuse(ctx, tool, null, "config.path is required and must be a non-empty string");
  if (typeof configText !== "string") return refuse(ctx, tool, null, "config.text is required and must be a string");
  const project = await resolveProject(ctx.db, ctx.env.TOKEN_ENCRYPTION_KEY, ctx.identity.orgId, (args.project as string).trim());
  if (!project) return refuse(ctx, tool, null, "Project not found");
  if (path.length > 100 || /[\\/\u0000-\u001f]/.test(path)) return refuse(ctx, tool, project.id, "config.path must be a file name only, such as wrangler.jsonc");
  if (new TextEncoder().encode(configText).length > MAX_CONFIG_BYTES) return refuse(ctx, tool, project.id, "config.text is larger than 256 KB");
  const format = detectFormat(path, configText);
  if (!format) return refuse(ctx, tool, project.id, "Unrecognized config: expected wrangler.jsonc, wrangler.json or wrangler.toml");

  const finish = (result: { text: string | null; bindings: ConfigBinding[]; warnings: string[] }) => {
    const patched = result.bindings.filter((binding) => binding.action === "patched").length;
    const missing = result.bindings.filter((binding) => binding.action === "missing").length;
    return finishRead(
      ctx,
      tool,
      project.id,
      `Acquired ${format} config (${patched} patched, ${missing} missing)`,
      { format, path, text: result.text, bindings: result.bindings, warnings: result.warnings },
      { format, patched, missing },
    );
  };
  if (format === "wrangler.toml") return finish({ text: null, bindings: [], warnings: ["wrangler.toml patching is not supported yet"] });

  const cfNames = format === "cf" ? cfD1BindingNames(configText) : [];
  if (format === "cf" && cfNames.length === 0) return finish({ text: null, bindings: [], warnings: [] });
  let names: Extract<Awaited<ReturnType<typeof attachedD1Names>>, { ok: true }> | undefined;
  const looked = await withCfToken(ctx, tool, project, async (auth) => {
    const found = await attachedD1Names(ctx, project, auth);
    if (!found.ok) return found.unauthorized ? { unauthorized: found.message } : refuse(ctx, tool, project.id, found.message);
    names = found;
    return text("");
  });
  if (!names) return looked;
  const attached = names;

  if (format === "cf") {
    const warnings = [...attached.warnings];
    const bindings = cfNames.map((name): ConfigBinding => ({ binding: name, name, cloudflare_id: attached.idsByName.get(name) ?? null, action: "by_name" }));
    for (const binding of bindings) if (!binding.cloudflare_id) warnings.push(`No attached D1 database named "${binding.name}"; run resources.provision`);
    return finish({ text: null, bindings, warnings });
  }
  const patched = patchWranglerJson(configText, project.mode === "preview", attached.idsByName);
  if (!patched.ok) return refuse(ctx, tool, project.id, patched.error);
  return finish({ text: patched.text, bindings: patched.bindings, warnings: [...attached.warnings, ...patched.warnings] });
}

// ---- previews.list and previews.delete ----

const NO_WORKER = "This Project has no Worker; recreate it with primary_script";
const NO_WORKERS_EDIT = "This Cloudflare connection cannot deploy Workers; reconnect and approve Workers Edit";
/** Pages followed per preview listing; more than this is a failure, never a silently short list. */
const PREVIEW_MAX_PAGES = 20;
const PREVIEW_PAGE_SIZE = 100;

/** The Project's Worker is always `primary_script`; a Project without one is refused and no Worker is ever created. */
async function workerOf(ctx: ToolContext, tool: string, project: ResolvedProject): Promise<string | ToolResult> {
  return project.primary_script ? project.primary_script : refuse(ctx, tool, project.id, NO_WORKER);
}

async function hasWorkersEdit(db: D1Database, connectionId: string): Promise<boolean> {
  const row = await db.prepare("SELECT scopes FROM cf_connections WHERE id = ?").bind(connectionId).first<{ scopes: string }>();
  return (row?.scopes ?? "").split(/[\s,]+/).includes("workers-scripts.edit");
}

type CfPreview = { id: string; name: string; slug: string | null; url: string | null; created_on: string | null };
type PreviewPage = { result?: unknown; result_info?: { page?: unknown; total_pages?: unknown; total_count?: unknown; cursor?: unknown } };

/**
 * Reads `result_info` defensively because the paging shape is UNCONFIRMED against live Cloudflare: a non-empty string `cursor`
 * wins, then `total_pages` above the current page, then `total_count` above the previews seen so far. Replace at the gate.
 */
function nextPreviewPage(info: PreviewPage["result_info"], page: number, seen: number, pageLength: number): string | null {
  if (!info || typeof info !== "object") return null;
  if (typeof info.cursor === "string" && info.cursor) return `cursor=${encodeURIComponent(info.cursor)}`;
  if (typeof info.total_pages === "number" && info.total_pages > page) return `page=${page + 1}&per_page=${PREVIEW_PAGE_SIZE}`;
  if (typeof info.total_count === "number" && info.total_count > seen && pageLength > 0) return `page=${page + 1}&per_page=${PREVIEW_PAGE_SIZE}`;
  return null;
}

async function listPreviewsTool(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = "previews.list";
  const prepared = await prepare(ctx, tool, args, ["project"]);
  if ("error" in prepared) return prepared.error;
  const { project } = prepared;
  const worker = await workerOf(ctx, tool, project);
  if (typeof worker !== "string") return worker;
  if (!(await hasWorkersEdit(ctx.db, project.connection_id))) return refuse(ctx, tool, project.id, NO_WORKERS_EDIT);

  let found: CfPreview[] = [];
  const fetched = await withCfToken(ctx, tool, project, async (auth) => {
    const previews: CfPreview[] = [];
    const base = `/accounts/${auth.cfAccountId}/workers/workers/${encodeURIComponent(worker)}/previews`;
    let query: string | null = null;
    for (let page = 1; ; page++) {
      if (page > PREVIEW_MAX_PAGES) return refuse(ctx, tool, project.id, CF_UNAVAILABLE);
      const path = query ? `${base}?${query}` : base;
      let response: Response;
      let body: PreviewPage | null;
      try {
        assertPreviewPath("GET", path);
        response = await accountCall(auth.token, "GET", path);
        body = response.ok ? ((await response.json().catch(() => null)) as PreviewPage | null) : null;
      } catch (error) {
        if (error instanceof Error && error.message === "invalid_path") throw error;
        return refuse(ctx, tool, project.id, CF_UNAVAILABLE);
      }
      if (response.status === 401) return { unauthorized: NO_WORKERS_EDIT };
      if (response.status === 403) return refuse(ctx, tool, project.id, NO_WORKERS_EDIT);
      if (!response.ok || !body || !Array.isArray(body.result)) return refuse(ctx, tool, project.id, CF_UNAVAILABLE);
      for (const entry of body.result as Record<string, unknown>[]) {
        if (!entry || typeof entry !== "object" || typeof entry.id !== "string" || typeof entry.name !== "string") continue;
        previews.push({
          id: entry.id,
          name: entry.name,
          slug: typeof entry.slug === "string" ? entry.slug : null,
          url: previewUrl(entry.urls),
          created_on: typeof entry.created_on === "string" ? entry.created_on : null,
        });
      }
      query = nextPreviewPage(body.result_info, page, previews.length, body.result.length);
      if (!query) break;
    }
    found = previews;
    return text("");
  });
  if (fetched.isError) return fetched;

  const managedNames = new Set((await listPreviewRows(ctx.db, ctx.env.TOKEN_ENCRYPTION_KEY, project.connection_id, worker)).filter((row) => row.project_id === project.id).map((row) => row.name));
  const previews = found.map((preview) => ({ ...preview, managed: managedNames.has(preview.name) }));
  return finishRead(ctx, tool, project.id, `Listed ${previews.length} preview(s) of ${worker}`, { previews });
}

async function deletePreviewTool(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = "previews.delete";
  const prepared = await prepare(ctx, tool, args, ["project", "preview"]);
  if ("error" in prepared) return prepared.error;
  const { project } = prepared;
  const worker = await workerOf(ctx, tool, project);
  if (typeof worker !== "string") return worker;
  const name = (args.preview as string).trim();
  const row = await findPreviewRow(ctx.db, ctx.env.TOKEN_ENCRYPTION_KEY, project.connection_id, worker, name);
  if (!row || row.project_id !== project.id || row.org_id !== project.org_id) {
    return refuse(ctx, tool, project.id, `Preview ${name.slice(0, 100)} exists and is not managed by this Project`);
  }

  let existed = false;
  const recordOnly = !row.cloudflare_id;
  if (row.cloudflare_id) {
    const cloudflareId = row.cloudflare_id;
    if (!(await hasWorkersEdit(ctx.db, project.connection_id))) return refuse(ctx, tool, project.id, NO_WORKERS_EDIT);
    const deleted = await withCfToken(ctx, tool, project, async (auth) => {
      const path = `/accounts/${auth.cfAccountId}/workers/workers/${encodeURIComponent(worker)}/previews/${cloudflareId}`;
      let status: number;
      try {
        assertPreviewPath("DELETE", path);
        status = (await accountCall(auth.token, "DELETE", path)).status;
      } catch (error) {
        if (error instanceof Error && error.message === "invalid_path") throw error;
        return refuse(ctx, tool, project.id, CF_UNAVAILABLE);
      }
      if (status === 401) return { unauthorized: NO_WORKERS_EDIT };
      if (status === 403) return refuse(ctx, tool, project.id, NO_WORKERS_EDIT);
      if (status === 404) existed = false;
      else if (status >= 200 && status < 300) existed = true;
      else return refuse(ctx, tool, project.id, CF_UNAVAILABLE);
      return text("");
    });
    if (deleted.isError) return deleted;
  }

  await commit(
    ctx,
    {
      projectId: project.id,
      event: "tool.end",
      tool,
      summary: recordOnly ? `Removed record for preview ${name}; nothing was deployed` : `Deleted preview ${name} of ${worker}`,
      payload: { changes: [{ kind: "preview", id: row.id, op: "delete" }] },
      actorLabel: ctx.actorLabel,
    },
    () => [ctx.db.prepare("DELETE FROM project_previews WHERE id = ?").bind(row.id)],
  );
  return text(JSON.stringify(recordOnly ? { deleted: true, existed: false, record_only: true } : { deleted: true, existed }));
}

// ---- workers.update_from_artifact ----

const MAX_MESSAGE = 200;
/** Cloudflare's code for "preview not found" (the 404 status is accepted too). */
const PREVIEW_NOT_FOUND_CODE = 10025;
/** Guess: content types for the `files` parts; the module `type` the agent sends is what wrangler derives these from. */
const MODULE_CONTENT_TYPE: Record<string, string> = {
  esm: "application/javascript+module",
  cjs: "application/javascript",
  text: "text/plain",
  data: "application/octet-stream",
  wasm: "application/wasm",
  sourcemap: "application/source-map",
};

type CfEnvelope = { success?: boolean; errors?: { code?: unknown; message?: unknown }[]; result?: Record<string, unknown> | unknown[] } | null;

/** First Cloudflare error message as one short line with 32-hex and UUID ids elided; never raw Cloudflare text beyond that. */
function uploadRejectionReason(body: CfEnvelope): string {
  const first = (body?.errors ?? [])[0]?.message;
  const message = typeof first === "string" ? first : "";
  const line = message
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "…")
    .replace(/\b[0-9a-f]{32}\b/gi, "…")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
  return line || "no reason given";
}

function decodeBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function updateFromArtifact(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = "workers.update_from_artifact";
  const { artifact, ...rest } = args;
  const prepared = await prepare(ctx, tool, rest, ["project", "preview"], checkedOptionalArgs[tool]);
  if ("error" in prepared) return prepared.error;
  const { project } = prepared;
  const worker = await workerOf(ctx, tool, project);
  if (typeof worker !== "string") return worker;
  // The name is never trimmed or rewritten.
  const name = args.preview as string;
  const nameProblem = previewNameProblem(worker, name);
  if (nameProblem) return refuse(ctx, tool, project.id, nameProblem);
  const message = args.message as string | undefined;
  if (message !== undefined && message.length > MAX_MESSAGE) return refuse(ctx, tool, project.id, `message must be at most ${MAX_MESSAGE} characters`);
  if (artifact === undefined) return refuse(ctx, tool, project.id, "artifact is required and must be an object");

  const rows = await ctx.db
    .prepare("SELECT cloudflare_id, label FROM project_resources WHERE project_id = ? AND org_id = ? AND kind = 'd1' ORDER BY created_at, id")
    .bind(project.id, project.org_id)
    .all<{ cloudflare_id: string; label: string | null }>();
  const attached = await Promise.all(
    (rows.results ?? []).map(async (row) => {
      const label = await openField(ctx.env.TOKEN_ENCRYPTION_KEY, F.resourceLabel, row.label);
      return { binding: label ?? row.cloudflare_id, name: label ?? row.cloudflare_id, cloudflare_id: row.cloudflare_id };
    }),
  );
  const verdict = checkArtifact(artifact, { worker, attached });
  if (!verdict.ok) return refuse(ctx, tool, project.id, `Artifact refused: ${verdict.problems.join("; ")}`);

  if (!(await hasWorkersEdit(ctx.db, project.connection_id))) return refuse(ctx, tool, project.id, NO_WORKERS_EDIT);

  const claim = await claimPreviewRow(ctx.db, ctx.env.TOKEN_ENCRYPTION_KEY, project, worker, name);
  if ("heldBy" in claim) {
    const otherRow = await ctx.db.prepare("SELECT name FROM projects WHERE id = ?").bind(claim.heldBy.project_id).first<{ name: string }>();
    const other = otherRow ? await openProject(ctx.env.TOKEN_ENCRYPTION_KEY, otherRow) : null;
    return refuse(ctx, tool, project.id, `Preview ${name} is managed by Project ${other?.name ?? "another Project"}`);
  }
  const row = claim.row;

  const outcome = await deployPreview(ctx, tool, project, worker, name, message, verdict, row);
  // A refusal before anything was deployed must not leave the claim row it inserted; a row that owns a Cloudflare preview stays.
  if (outcome.isError && claim.inserted) {
    try {
      const current = await ctx.db.prepare("SELECT cloudflare_id FROM project_previews WHERE id = ?").bind(row.id).first<{ cloudflare_id: string | null }>();
      if (current && !current.cloudflare_id) await forgetPreview(ctx.db, row.id);
    } catch (error) {
      console.error("preview_claim_cleanup_failed", row.id, error instanceof Error ? error.message : String(error));
    }
  }
  return outcome;
}

async function deployPreview(
  ctx: ToolContext,
  tool: string,
  project: ResolvedProject,
  worker: string,
  name: string,
  message: string | undefined,
  verdict: Extract<ReturnType<typeof checkArtifact>, { ok: true }>,
  row: PreviewRow,
): Promise<ToolResult> {
  // `created` outlives a 401 retry: if the create POST landed, the retry sees the preview as present but it was still created by this call.
  let created = false;
  let deployed: { id: string; slug: string | null; url: string | null; deploymentId: string } | null = null;
  const outcome = await withCfToken(ctx, tool, project, async (auth) => {
    const workerPath = `/accounts/${auth.cfAccountId}/workers/workers/${encodeURIComponent(worker)}`;
    const previewsPath = `${workerPath}/previews`;
    const send = async (method: string, path: string, body?: BodyInit, contentType?: string): Promise<{ status: number; body: CfEnvelope } | ToolResult> => {
      try {
        assertPreviewPath(method, path);
        const response = await accountCall(auth.token, method, path, body, contentType);
        return { status: response.status, body: (await response.json().catch(() => null)) as CfEnvelope };
      } catch (error) {
        if (error instanceof Error && error.message === "invalid_path") throw error;
        return refuse(ctx, tool, project.id, CF_UNAVAILABLE);
      }
    };
    const isReply = (value: { status: number; body: CfEnvelope } | ToolResult): value is { status: number; body: CfEnvelope } => "status" in value;
    const guard = (status: number): ToolResult | CfUnauthorized | null => {
      if (status === 401) return { unauthorized: NO_WORKERS_EDIT };
      if (status === 403) return null;
      return null;
    };
    const failure = async (status: number): Promise<ToolResult | CfUnauthorized | null> => {
      const unauthorized = guard(status);
      if (unauthorized) return unauthorized;
      if (status === 403) return refuse(ctx, tool, project.id, NO_WORKERS_EDIT);
      return null;
    };

    // The parent Worker must exist; this tool never creates one.
    const parent = await send("GET", workerPath);
    if (!isReply(parent)) return parent;
    const parentFailure = await failure(parent.status);
    if (parentFailure) return parentFailure;
    if (parent.status === 404) return refuse(ctx, tool, project.id, `Worker ${worker} not found; deploy it once with wrangler first`);
    if (parent.status < 200 || parent.status >= 300) return refuse(ctx, tool, project.id, CF_UNAVAILABLE);

    const existing = await send("GET", `${previewsPath}/${encodeURIComponent(name)}`);
    if (!isReply(existing)) return existing;
    const existingFailure = await failure(existing.status);
    if (existingFailure) return existingFailure;
    const missing = existing.status === 404 || (existing.body?.errors ?? []).some((error) => error.code === PREVIEW_NOT_FOUND_CODE);
    let preview: Record<string, unknown> | null = null;
    if (!missing) {
      if (existing.status < 200 || existing.status >= 300 || !existing.body?.result || Array.isArray(existing.body.result)) return refuse(ctx, tool, project.id, CF_UNAVAILABLE);
      preview = existing.body.result;
      // Only a preview this Project deployed (row id matches) or this very call created is ours; anything else is never adopted.
      if (!created && (!row.cloudflare_id || preview.id !== row.cloudflare_id)) return refuse(ctx, tool, project.id, `Preview ${name} exists and is not managed by this Project`);
    } else {
      // One page of the list is enough to spot a slug held by another preview name.
      const listing = await send("GET", previewsPath);
      if (!isReply(listing)) return listing;
      const listFailure = await failure(listing.status);
      if (listFailure) return listFailure;
      if (listing.status < 200 || listing.status >= 300 || !Array.isArray(listing.body?.result)) return refuse(ctx, tool, project.id, CF_UNAVAILABLE);
      const entries = (listing.body.result as unknown[]).filter((entry): entry is { name: string } => !!entry && typeof (entry as { name?: unknown }).name === "string");
      const holder = slugHolder(entries, worker, name);
      if (holder) return refuse(ctx, tool, project.id, `Preview slug ${name} is held by preview ${holder}`);
      // Guess: create takes `{ name }` and answers with the preview in `result`.
      // Set before the POST: a 401 reply may still follow a create that landed, and the retry must not read that preview as unmanaged.
      created = true;
      const made = await send("POST", previewsPath, JSON.stringify({ name }), "application/json");
      if (!isReply(made)) return made;
      const madeFailure = await failure(made.status);
      if (madeFailure) return madeFailure;
      if (made.status < 200 || made.status >= 300 || !made.body?.result || Array.isArray(made.body.result)) return refuse(ctx, tool, project.id, CF_UNAVAILABLE);
      preview = made.body.result;
      // Stamp before the upload: a failed upload then leaves a managed preview that a retry or previews.delete can find.
      if (typeof preview.id === "string" && preview.id) {
        try {
          await stampPreview(ctx.db, ctx.env.TOKEN_ENCRYPTION_KEY, row, { cloudflareId: preview.id, url: previewUrl(preview.urls) });
          row.cloudflare_id = preview.id;
        } catch (stampError) {
          // D1 outage: carry on; the final record/stamp below handles it as before.
          console.error("preview_stamp_failed", row.id, stampError instanceof Error ? stampError.message : String(stampError));
        }
      }
    }
    const previewId = preview.id;
    if (typeof previewId !== "string" || !previewId) return refuse(ctx, tool, project.id, CF_UNAVAILABLE);

    // Guess: metadata field names follow wrangler's assemblePreviewDeploymentSettings; `d1_databases` carries the previews-block entries as written.
    const metadata: Record<string, unknown> = { ...verdict.previews.metadata, d1_databases: verdict.previews.d1_databases };
    if (message !== undefined) metadata.annotations = { "workers/message": message }; // guess: annotation key
    const form = new FormData();
    form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }), "metadata");
    for (const module of verdict.artifact.modules) {
      // Guess: one multipart part named "files" per module, the filename being the module name.
      form.append("files", new Blob([decodeBase64(module.content_b64)], { type: MODULE_CONTENT_TYPE[module.type] }), module.name);
    }
    // Guess: no contentType, so fetch sets the multipart boundary.
    const deployment = await send("POST", `${previewsPath}/${encodeURIComponent(previewId)}/deployments`, form);
    if (!isReply(deployment)) return deployment;
    const deployFailure = await failure(deployment.status);
    if (deployFailure) return deployFailure;
    const createdChanges = created ? [{ kind: "preview", id: row.id, op: "create" }] : undefined;
    if (deployment.status >= 400 && deployment.status < 500 && deployment.status !== 429) {
      const codes = (deployment.body?.errors ?? []).map((error) => error.code).filter((code): code is number => typeof code === "number");
      console.error("preview_upload_rejected", deployment.status, JSON.stringify(codes));
      return refuse(ctx, tool, project.id, `Cloudflare rejected the bundle: ${uploadRejectionReason(deployment.body)}`, createdChanges);
    }
    const deploymentResult = deployment.body?.result;
    if (deployment.status < 200 || deployment.status >= 300 || !deploymentResult || Array.isArray(deploymentResult) || typeof deploymentResult.id !== "string") {
      return refuse(ctx, tool, project.id, CF_UNAVAILABLE, createdChanges);
    }
    deployed = {
      id: previewId,
      slug: typeof preview.slug === "string" ? preview.slug : null,
      // Guess: `urls` lives on the preview; the deployment's own `urls` is the fallback.
      url: previewUrl(preview.urls) ?? previewUrl(deploymentResult.urls),
      deploymentId: deploymentResult.id,
    };
    return text("");
  });
  if (outcome.isError || !deployed) return outcome;
  const done: { id: string; slug: string | null; url: string | null; deploymentId: string } = deployed;
  const sealedUrl = await sealField(ctx.env.TOKEN_ENCRYPTION_KEY, F.previewUrl, done.url);

  try {
    await commit(
      ctx,
      {
        projectId: project.id,
        event: "tool.end",
        tool,
        summary: `${created ? "Created" : "Updated"} preview ${name} of ${worker}`,
        payload: { changes: [{ kind: "preview", id: row.id, op: created ? "create" : "update" }], deployment_id: done.deploymentId },
        actorLabel: ctx.actorLabel,
      },
      () => [
        ctx.db
          .prepare("UPDATE project_previews SET cloudflare_id = ?, url = ?, last_deployment_id = ?, updated_at = ? WHERE id = ?")
          .bind(done.id, sealedUrl, done.deploymentId, new Date().toISOString(), row.id),
      ],
    );
  } catch (error) {
    console.error("preview_record_failed", row.id, error instanceof Error ? error.message : String(error));
    // Stamp the id on its own so the retry finds a row that owns this preview and updates it. If this also throws (a D1 outage), the retry may read as not-managed.
    try {
      await ctx.db
        .prepare("UPDATE project_previews SET cloudflare_id = ?, url = ?, last_deployment_id = ?, updated_at = ? WHERE id = ?")
        .bind(done.id, sealedUrl, done.deploymentId, new Date().toISOString(), row.id)
        .run();
    } catch (stampError) {
      console.error("preview_stamp_failed", row.id, stampError instanceof Error ? stampError.message : String(stampError));
    }
    const reason = `Deployed preview ${name} (${done.url ?? "no url"}) but could not record it; retry the call`;
    try {
      return await refuse(ctx, tool, project.id, reason);
    } catch {
      return text(reason, true);
    }
  }
  return text(JSON.stringify({ preview: { id: done.id, name, slug: done.slug, url: done.url }, deployment_id: done.deploymentId, created, warnings: verdict.warnings }));
}
