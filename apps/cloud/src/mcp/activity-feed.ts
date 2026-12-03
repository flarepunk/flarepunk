// Read-only views of an Organization's activity and Projects for the dashboard.
// Called from connect.ts after it has authenticated the dashboard session; the Organization is derived here from the
// session (active org, else the personal org of its linked cf_connection owner) and never from request parameters. No Cloudflare calls, no token refresh.

import { F, openField } from "../project-crypto.ts";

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

export type DashboardSession = { id: string; cf_connection_id: string | null };
export type SessionScope = { orgId: string; cfAccountId: string; ownerAccountId: string };

/**
 * Organization of a dashboard session (the `connections` row) plus its Connection's Cloudflare account and owner.
 * It is the session's `active_org_id` while a membership (active_org_id, Connection owner) exists; otherwise the owner's
 * personal Organization, and a stale `active_org_id` is cleared in passing. Null for an unlinked session, a revoked
 * Connection or an owner with no personal membership.
 */
export async function sessionScope(db: D1Database, session: DashboardSession): Promise<SessionScope | null> {
  if (!session.cf_connection_id) return null;
  const row = await db
    .prepare(
      `SELECT c.cf_account_id, c.owner_account_id, s.active_org_id,
              (SELECT 1 FROM memberships am WHERE am.org_id = s.active_org_id AND am.account_id = c.owner_account_id) AS active_member,
              (SELECT o.id FROM organizations o JOIN memberships m ON m.org_id = o.id AND m.account_id = c.owner_account_id
                WHERE o.personal_for_account_id = c.owner_account_id) AS personal_org_id
         FROM connections s
         JOIN cf_connections c ON c.id = s.cf_connection_id AND c.revoked_at IS NULL
        WHERE s.id = ? AND s.cf_connection_id = ?`,
    )
    .bind(session.id, session.cf_connection_id)
    .first<{ cf_account_id: string; owner_account_id: string; active_org_id: string | null; active_member: number | null; personal_org_id: string | null }>();
  if (!row) return null;
  if (row.active_org_id && row.active_member) return { orgId: row.active_org_id, cfAccountId: row.cf_account_id, ownerAccountId: row.owner_account_id };
  if (row.active_org_id) await db.prepare("UPDATE connections SET active_org_id = NULL WHERE id = ? AND active_org_id = ?").bind(session.id, row.active_org_id).run();
  if (!row.personal_org_id) return null;
  return { orgId: row.personal_org_id, cfAccountId: row.cf_account_id, ownerAccountId: row.owner_account_id };
}

/** Organization id of a dashboard session; see sessionScope. */
export async function sessionOrg(db: D1Database, session: DashboardSession): Promise<string | null> {
  return (await sessionScope(db, session))?.orgId ?? null;
}

export type SessionOrgEntry = { id: string; name: string; role: string; personal: boolean; active: boolean };

/** Every Organization the session's Connection owner belongs to, personal first, with the active one flagged. Null when the session has no usable scope. */
export async function listSessionOrgs(db: D1Database, session: DashboardSession): Promise<SessionOrgEntry[] | null> {
  const scope = await sessionScope(db, session);
  if (!scope) return null;
  const rows =
    (
      await db
        .prepare(
          `SELECT o.id, o.name, m.role, (o.personal_for_account_id = m.account_id) AS personal
             FROM memberships m JOIN organizations o ON o.id = m.org_id
            WHERE m.account_id = ?
            ORDER BY personal DESC, o.name, o.id`,
        )
        .bind(scope.ownerAccountId)
        .all<{ id: string; name: string; role: string; personal: number }>()
    ).results ?? [];
  return rows.map((row) => ({ id: row.id, name: row.name, role: row.role, personal: row.personal === 1, active: row.id === scope.orgId }));
}

/** Sets the session's active Organization after checking the Connection owner's membership. False when not a member (nothing written). */
export async function setActiveOrg(db: D1Database, session: DashboardSession, orgId: string): Promise<boolean> {
  const scope = await sessionScope(db, session);
  if (!scope) return false;
  const member = await db.prepare("SELECT 1 AS ok FROM memberships WHERE org_id = ? AND account_id = ?").bind(orgId, scope.ownerAccountId).first();
  if (!member) return false;
  await db.prepare("UPDATE connections SET active_org_id = ? WHERE id = ?").bind(orgId, session.id).run();
  return true;
}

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

/** Opens the sealed summary and project fields (project-crypto.ts); a value that will not open is shown as unavailable, never thrown. */
async function toEvent(key: string | undefined, row: ActivityRow): Promise<FeedEvent> {
  const open = (purpose: string, value: string | null) => openField(key, purpose, value).catch(() => null);
  const [summary, projectName, primaryScript] = await Promise.all([
    open(F.activitySummary, row.summary),
    open(F.projectName, row.project_name),
    open(F.primaryScript, row.project_primary_script),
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
    LEFT JOIN projects p ON p.id = a.project_id AND p.org_id = a.org_id
    LEFT JOIN oauth_clients c ON c.id = a.actor_client_id`;

function unauthorized(error: "not_connected" | "reconnect_required"): Response {
  return Response.json({ error }, { status: 401 });
}

/**
 * GET /cloud/v1/connect/activity. `session` is the dashboard session row; its Organization is the active org (see sessionScope).
 * `since=0` returns the newest page ascending and never reports has_more; `since>0` pages forward from seq.
 */
export async function activityFeedResponse(db: D1Database, key: string | undefined, session: DashboardSession, url: URL): Promise<Response> {
  const orgId = await sessionOrg(db, session);
  if (!orgId) return unauthorized("reconnect_required");

  const since = parseCount(url.searchParams.get("since"), 0, 0);
  const requested = parseCount(url.searchParams.get("limit"), DEFAULT_LIMIT, 1);
  const project = url.searchParams.get("project");
  if (since === null || requested === null || project === "") return Response.json({ error: "invalid_input" }, { status: 400 });
  const limit = Math.min(requested, MAX_LIMIT);

  const latestSeqValue = await latestSeq(db, orgId);
  if (since > latestSeqValue) return Response.json({ events: [], next_since: since, latest_seq: latestSeqValue, has_more: false });

  const { events, hasMore } = await readEvents(db, key, orgId, since, limit, project);
  return Response.json({ events, next_since: events.length ? events[events.length - 1]!.seq : since, latest_seq: latestSeqValue, has_more: hasMore });
}

/** Highest activity seq of the Organization, 0 when it has none. */
export async function latestSeq(db: D1Database, orgId: string): Promise<number> {
  const latest = await db.prepare("SELECT MAX(seq) AS latest FROM activity WHERE org_id = ?").bind(orgId).first<{ latest: number | null }>();
  return latest?.latest ?? 0;
}

/**
 * Redacted events of one Organization, ascending by seq. `since=0` returns the newest `limit` rows and never reports hasMore;
 * `since>0` pages forward from seq. Shared by /activity and the ProjectLive Durable Object so redaction lives in one place.
 */
export async function readEvents(
  db: D1Database,
  key: string | undefined,
  orgId: string,
  since: number,
  limit: number,
  project: string | null = null,
): Promise<{ events: FeedEvent[]; hasMore: boolean }> {
  const scope = project === null ? "a.org_id = ?" : "a.org_id = ? AND a.project_id = ?";
  const scopeParams = project === null ? [orgId] : [orgId, project];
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

/** GET /cloud/v1/connect/projects: the Organization's Projects with their Resources and managed previews. */
export async function cloudProjectsResponse(db: D1Database, key: string | undefined, session: DashboardSession): Promise<Response> {
  const orgId = await sessionOrg(db, session);
  if (!orgId) return unauthorized("reconnect_required");

  const byName = <T extends { name: string; id: string }>(a: T, b: T) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1);
  const projects = await Promise.all(
    ((await db.prepare("SELECT id, name, mode, primary_script FROM projects WHERE org_id = ?").bind(orgId).all<ProjectRow>()).results ?? []).map(async (row) => ({
      ...row,
      name: await openField(key, F.projectName, row.name),
      primary_script: await openField(key, F.primaryScript, row.primary_script),
    })),
  );
  projects.sort(byName);
  const resources = await Promise.all(
    ((await db.prepare("SELECT id, project_id, kind, label, cloudflare_id FROM project_resources WHERE org_id = ? ORDER BY created_at, id").bind(orgId).all<ResourceRow>()).results ?? []).map(
      async (row) => ({ ...row, label: await openField(key, F.resourceLabel, row.label) }),
    ),
  );
  const previews = await Promise.all(
    ((await db.prepare("SELECT id, project_id, name, url FROM project_previews WHERE org_id = ? AND cloudflare_id IS NOT NULL").bind(orgId).all<PreviewRow>()).results ?? []).map(async (row) => ({
      ...row,
      name: await openField(key, F.previewName, row.name),
      url: await openField(key, F.previewUrl, row.url),
    })),
  );
  previews.sort(byName);
  return Response.json({
    projects: projects.map((project) => ({
      id: project.id,
      name: project.name,
      mode: project.mode,
      primary_script: project.primary_script,
      resources: resources.filter((item) => item.project_id === project.id).map((item) => ({ id: item.id, kind: item.kind, label: item.label, cloudflare_id: item.cloudflare_id })),
      previews: previews.filter((item) => item.project_id === project.id).map((item) => ({ id: item.id, name: item.name, url: item.url })),
    })),
  });
}
