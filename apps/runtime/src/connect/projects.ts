// Project writes shared by the dashboard routes and (later) the MCP handler: the sealed `projects` columns, the name
// uniqueness lookup and the activity row, written in the same batch as the change it records. One installation is one
// org, so none of this is scoped by org_id — the owner is the only member.
import { fieldHash, F, lookupHashes, openField, sealField } from "./fields.ts";
import { newId } from "./ids.ts";

/** Total attempts (first try included) to claim an activity `seq` before giving up. */
export const SEQ_MAX_ATTEMPTS = 5;

/** `activity.seq` could not be claimed after SEQ_MAX_ATTEMPTS conflicts; the batch rolled back each time. */
export class SeqBusyError extends Error {}

/** Who wrote an activity row: an agent over MCP (with its OAuth client) or a person in the dashboard (no client). */
export type ActivityActor = { kind: "agent" | "user"; accountId: string | null; clientId: string | null };

type ActivityInput = {
  projectId: string | null;
  event: string;
  tool: string | null;
  summary: string;
  payload: unknown;
  actorLabel: string | null;
};

/** Sealed `projects` columns plus their lookup hashes. */
export async function sealProjectFields(key: string | undefined, name: string, primaryScript: string | null) {
  return {
    name: await sealField(key, F.projectName, name),
    nameHash: await fieldHash(key, F.projectName, name),
    primaryScript: await sealField(key, F.primaryScript, primaryScript),
    primaryScriptHash: primaryScript === null ? null : await fieldHash(key, F.primaryScript, primaryScript),
    primaryScriptLookup: primaryScript === null ? null : await lookupHashes(key, F.primaryScript, primaryScript),
  };
}

/** True when a Project with this exact name exists (hash, or plaintext on a row written without a key). */
export async function projectNameTaken(db: D1Database, key: string | undefined, name: string): Promise<boolean> {
  const [hash, unkeyed] = await lookupHashes(key, F.projectName, name);
  return (
    (await db
      .prepare("SELECT 1 AS hit FROM projects WHERE name_hash IN (?, ?) OR (name_hash IS NULL AND name = ?) LIMIT 1")
      .bind(hash, unkeyed, name)
      .first()) !== null
  );
}

/** Opens a project row's sealed name and Worker. */
export async function openProject<T extends { name: string; primary_script?: string | null }>(key: string | undefined, row: T): Promise<T> {
  const opened = { ...row, name: (await openField(key, F.projectName, row.name)) ?? row.name };
  if (row.primary_script !== undefined) opened.primary_script = await openField(key, F.primaryScript, row.primary_script);
  return opened;
}

function isUniqueViolation(error: unknown, table: string): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed/i.test(message) && message.includes(`${table}.`);
}

/**
 * Runs `writes` plus one activity row in a single `db.batch`. The seq is read first (max + 1), then batched; if another
 * writer claimed it, the `seq` primary key rolls the whole batch back and we recompute, up to SEQ_MAX_ATTEMPTS.
 */
export async function writeActivity(
  db: D1Database,
  key: string | undefined,
  actor: ActivityActor,
  activity: ActivityInput,
  buildWrites: () => D1PreparedStatement[],
): Promise<number> {
  for (let attempt = 1; ; attempt++) {
    const row = await db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM activity").first<{ seq: number }>();
    const seq = Number(row?.seq ?? 0) + 1;
    const insert = db
      .prepare(
        `INSERT INTO activity (id, seq, project_id, actor_kind, actor_account_id, actor_client_id, actor_label, event, tool, summary, payload, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        newId(),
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
