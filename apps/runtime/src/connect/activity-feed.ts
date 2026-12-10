// Read-only views of the installation's activity and Projects for the dashboard. No Cloudflare calls, no token refresh.
// The cloud version derived an Organization from a session row; here the installation is the org, so nothing is scoped.
import type { Env } from "../env.ts";
import { F, openField } from "./fields.ts";

export type FeedChange = { kind: string; op: string; id: string };

export type FeedEvent = {
  seq: number;
  created_at: string;
  project: { id: string; name: string; primary_script: string | null } | null;
  actor_kind: string;
  actor_label: string | null;
  event: string;
  tool: string | null;
  summary: string;
  changes: FeedChange[];
};

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_CHANGES = 20;
const MAX_LABEL = 60;
const MAX_FIELD = 100;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

function parseCount(value: string | null, fallback: number, min: number): number | null {
  if (value === null) return fallback;
  if (!/^\d{1,15}$/.test(value)) return null;
  const parsed = Number(value);
  return parsed >= min ? parsed : null;
}

function cleanLabel(value: string | null): string | null {
  if (value === null) return null;
  const cleaned = value.replace(CONTROL_CHARS, "").trim().slice(0, MAX_LABEL).trim();
  return cleaned || null;
}

function field(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  return value.slice(0, MAX_FIELD);
}

/** Rebuilds changes from a stored payload: only kind, op and id survive, at most 20, legacy project.create normalised. */
export function redactChanges(payload: string | null): FeedChange[] {
  if (!payload) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return [];
  }
  const raw = parsed && typeof parsed === "object" ? (parsed as { changes?: unknown }).changes : null;
  if (!Array.isArray(raw)) return [];
  const changes: FeedChange[] = [];
  for (const entry of raw) {
    if (changes.length >= MAX_CHANGES) break;
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const id = field(item.id);
    if (!id) continue;
    if (item.kind === "project.create") {
      changes.push({ kind: "project", op: "create", id });
      continue;
    }
    const kind = field(item.kind);
    const op = field(item.op);
    if (kind && op) changes.push({ kind, op, id });
  }
  return changes;
}

type ActivityRow = {
  seq: number;
  created_at: string;
  project_id: string | null;
  project_name: string | null;
  project_primary_script: string | null;
  actor_kind: string;
  actor_label: string | null;
  client_name: string | null;
  event: string;
  tool: string | null;
  summary: string;
  payload: string | null;
};

/** Opens the sealed summary and project fields; a value that will not open is shown as unavailable, never thrown. */
async function toEvent(key: string | undefined, row: ActivityRow): Promise<FeedEvent> {
  const [summary, projectName, primaryScript] = await Promise.all([
    openField(key, F.activitySummary, row.summary),
    openField(key, F.projectName, row.project_name),
    openField(key, F.primaryScript, row.project_primary_script),
  ]);
  return {
    seq: row.seq,
    created_at: row.created_at,
    project: row.project_id && projectName !== null ? { id: row.project_id, name: projectName, primary_script: primaryScript } : null,
    actor_kind: row.actor_kind,
    actor_label: cleanLabel(row.actor_label) ?? cleanLabel(row.client_name),
    event: row.event,
    tool: row.tool,
    summary: summary ?? "(unavailable)",
    changes: redactChanges(row.payload),
  };
}

const SELECT_EVENTS = `SELECT a.seq, a.created_at, a.project_id, p.name AS project_name, p.primary_script AS project_primary_script,
         a.actor_kind, a.actor_label, c.name AS client_name, a.event, a.tool, a.summary, a.payload
    FROM activity a
    LEFT JOIN projects p ON p.id = a.project_id
    LEFT JOIN oauth_clients c ON c.id = a.actor_client_id`;

/**
 * GET /connect/activity. `since=0` returns the newest page ascending and never reports has_more; `since>0` pages
 * forward from seq. The dashboard polls this every 5 s while visible; there is no live socket.
 */
export async function activityFeedResponse(env: Env, url: URL): Promise<Response> {
  const since = parseCount(url.searchParams.get("since"), 0, 0);
  const requested = parseCount(url.searchParams.get("limit"), DEFAULT_LIMIT, 1);
  const project = url.searchParams.get("project");
  if (since === null || requested === null || project === "") return Response.json({ error: "invalid_input" }, { status: 400 });
  const limit = Math.min(requested, MAX_LIMIT);

  const latestSeqValue = await latestSeq(env.DB);
  if (since > latestSeqValue) return Response.json({ events: [], next_since: since, latest_seq: latestSeqValue, has_more: false });

  const { events, hasMore } = await readEvents(env.DB, env.FIELD_KEY, since, limit, project);
  return Response.json({ events, next_since: events.length ? events[events.length - 1]!.seq : since, latest_seq: latestSeqValue, has_more: hasMore });
}

/** Highest activity seq, 0 when there is none. */
export async function latestSeq(db: D1Database): Promise<number> {
  const latest = await db.prepare("SELECT MAX(seq) AS latest FROM activity").first<{ latest: number | null }>();
  return latest?.latest ?? 0;
}

/** Redacted events, ascending by seq. `since=0` returns the newest `limit` rows and never reports hasMore. */
export async function readEvents(
  db: D1Database,
  key: string | undefined,
  since: number,
  limit: number,
  project: string | null = null,
): Promise<{ events: FeedEvent[]; hasMore: boolean }> {
  const scope = project === null ? "1 = 1" : "a.project_id = ?";
  const scopeParams = project === null ? [] : [project];
  let rows: ActivityRow[];
  let hasMore = false;
  if (since > 0) {
    const result = await db
      .prepare(`${SELECT_EVENTS} WHERE ${scope} AND a.seq > ? ORDER BY a.seq ASC LIMIT ?`)
      .bind(...scopeParams, since, limit + 1)
      .all<ActivityRow>();
    rows = result.results ?? [];
    hasMore = rows.length > limit;
    rows = rows.slice(0, limit);
  } else {
    const result = await db
      .prepare(`${SELECT_EVENTS} WHERE ${scope} ORDER BY a.seq DESC LIMIT ?`)
      .bind(...scopeParams, limit)
      .all<ActivityRow>();
    rows = (result.results ?? []).reverse();
  }
  return { events: await Promise.all(rows.map((row) => toEvent(key, row))), hasMore };
}

type ProjectRow = { id: string; name: string; mode: string; primary_script: string | null };
type ResourceRow = { id: string; project_id: string; kind: string; label: string | null; cloudflare_id: string };
type PreviewRow = { id: string; project_id: string; name: string; url: string | null };

/** GET /connect/projects: the Projects with their Resources and managed previews. */
export async function cloudProjectsResponse(env: Env): Promise<Response> {
  const key = env.FIELD_KEY;
  const byName = <T extends { name: string; id: string }>(a: T, b: T) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1);
  const projects = await Promise.all(
    ((await env.DB.prepare("SELECT id, name, mode, primary_script FROM projects").all<ProjectRow>()).results ?? []).map(async (row) => ({
      ...row,
      name: (await openField(key, F.projectName, row.name)) ?? row.name,
      primary_script: await openField(key, F.primaryScript, row.primary_script),
    })),
  );
  projects.sort(byName);
  const resources = await Promise.all(
    (
      (await env.DB.prepare("SELECT id, project_id, kind, label, cloudflare_id FROM project_resources ORDER BY created_at, id").all<ResourceRow>())
        .results ?? []
    ).map(async (row) => ({ ...row, label: await openField(key, F.resourceLabel, row.label) })),
  );
  const previews = await Promise.all(
    ((await env.DB.prepare("SELECT id, project_id, name, url FROM project_previews WHERE cloudflare_id IS NOT NULL").all<PreviewRow>()).results ?? []).map(
      async (row) => ({
        ...row,
        name: (await openField(key, F.previewName, row.name)) ?? row.name,
        url: await openField(key, F.previewUrl, row.url),
      }),
    ),
  );
  previews.sort(byName);
  return Response.json({
    projects: projects.map((project) => ({
      id: project.id,
      name: project.name,
      mode: project.mode,
      primary_script: project.primary_script,
      resources: resources
        .filter((item) => item.project_id === project.id)
        .map((item) => ({ id: item.id, kind: item.kind, label: item.label, cloudflare_id: item.cloudflare_id })),
      previews: previews.filter((item) => item.project_id === project.id).map((item) => ({ id: item.id, name: item.name, url: item.url })),
    })),
  });
}
