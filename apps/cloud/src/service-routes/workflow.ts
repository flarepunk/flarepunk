import { cfStatus } from "../cf.ts";
import { accountJson } from "../cf-account.ts";
import type { Env } from "../env.ts";
import { dataError, openBound } from "./helpers.ts";

// Cloudflare Workflows service route. The workflow NAME is the binding resource id
// (scan.ts stores binding.workflow_name), and every Cloudflare endpoint is scoped as
// /accounts/{a}/workflows/{name}. Response shapes mirror
// apps/dashboard/src/service-apis/workflow.ts field-for-field.

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const INSTANCE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,270}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const RETENTION_MIN_MS = 3_600_000;
// Documented paid ceiling for both retention settings; kept in the response so the
// pane can clamp its inputs.
const RETENTION_CEILING_MS = 2_592_000_000;
const MAX_STEPS = 25_000;
const PAGE_SIZE = 25;
const WRITE_ACTIONS = new Set<string>(["retry", "status", "deleteInstance", "trigger", "settings"]);
const TEXT_CAP = 4_000;
const STEP_TEXT_CAP = 2_000;
const STATUSES = new Set<string>([
  "queued",
  "running",
  "paused",
  "errored",
  "terminated",
  "complete",
  "waitingForPause",
  "waiting",
  "rollingBack",
]);
const DURATIONS: Record<WorkflowRange, { buckets: number; bucketMs: number }> = {
  "24h": { buckets: 24, bucketMs: 3_600_000 },
  "7d": { buckets: 28, bucketMs: 21_600_000 },
  "30d": { buckets: 30, bucketMs: 86_400_000 },
};
const UNITS: Record<string, number> = {
  ms: 1,
  millisecond: 1,
  milliseconds: 1,
  s: 1_000,
  sec: 1_000,
  secs: 1_000,
  second: 1_000,
  seconds: 1_000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
  w: 604_800_000,
  week: 604_800_000,
  weeks: 604_800_000,
};
const DURATION = /^(\d+(?:\.\d+)?)\s*([a-z]*)$/;
const TERMINAL_EVENTS = new Set<string>(["WORKFLOW_SUCCESS", "WORKFLOW_FAILURE", "WORKFLOW_TERMINATED"]);

export type WorkflowStatus =
  | "queued"
  | "running"
  | "paused"
  | "errored"
  | "terminated"
  | "complete"
  | "waitingForPause"
  | "waiting"
  | "rollingBack";

export type WorkflowRange = "24h" | "7d" | "30d";

export type WorkflowCounts = {
  total: number | null;
  complete: number | null;
  errored: number | null;
  queued: number | null;
  running: number | null;
  paused: number | null;
  waiting: number | null;
  rollingBack: number | null;
  terminated: number | null;
};

export type WorkflowSchedule = { cron: string; nextInstance: string | null };

export type WorkflowInstance = {
  id: string;
  status: WorkflowStatus | null;
  triggerSource: string | null;
  createdOn: string | null;
  startedOn: string | null;
  endedOn: string | null;
  durationMs: number | null;
  steps: number | null;
};

export type WorkflowStepType = "step" | "sleep" | "waitForEvent" | "termination" | "rollback" | "unknown";

export type WorkflowStep = {
  name: string;
  type: WorkflowStepType;
  start: string | null;
  end: string | null;
  finished: boolean | null;
  success: boolean | null;
  attempts: number | null;
  error: string | null;
  output: string | null;
};

export type WorkflowInstanceDetail = {
  id: string;
  status: WorkflowStatus | null;
  triggerSource: string | null;
  queuedAt: string | null;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  stepCount: number | null;
  currentStep: string | null;
  attempts: number | null;
  error: { name: string; message: string } | null;
  rollback: { outcome: "complete" | "failed" | null; error: string | null } | null;
  params: string | null;
  output: string | null;
  steps: WorkflowStep[];
  truncated: boolean;
};

// Null arrays mean "Cloudflare did not report this metric" — the pane says so instead
// of drawing zeros.
export type WorkflowMetrics = {
  range: WorkflowRange;
  buckets: number;
  bucketMs: number;
  instances: number[] | null;
  retries: number[] | null;
  failed: number[] | null;
  steps: number[] | null;
  wallTimeMs: number[] | null;
  cpuTimeMs: number[] | null;
  storageBytes: number[] | null;
  totals: {
    instances: number | null;
    retries: number | null;
    failed: number | null;
    steps: number | null;
    wallTimeMs: number | null;
    cpuTimeMs: number | null;
    storageBytes: number | null;
    successRate: number | null;
  };
};

export type WorkflowRetention = {
  successMs: number | null;
  errorMs: number | null;
  maxSuccessMs: number | null;
  maxErrorMs: number | null;
};

export type WorkflowHealth = {
  name: string;
  id: string | null;
  className: string | null;
  scriptName: string | null;
  createdAt: string | null;
  modifiedAt: string | null;
  versionId: string | null;
  jurisdiction: string | null;
  scriptDeleted: boolean;
  schedules: WorkflowSchedule[];
  counts: WorkflowCounts;
  retention: WorkflowRetention;
  limits: { steps: number | null; maxSteps: number | null };
  concurrency: number | null;
  instances: WorkflowInstance[];
  cursor: string | null;
  truncated: boolean;
  metrics: WorkflowMetrics | null;
};

export type WorkflowInstancePage = { instances: WorkflowInstance[]; cursor: string | null; truncated: boolean };

export type WorkflowSettingsResult = {
  limits: { steps: number | null };
  retention: { successMs: number | null; errorMs: number | null };
};

type WorkflowRow = {
  id?: string;
  name?: string;
  class_name?: string;
  script_name?: string;
  created_on?: string;
  modified_on?: string;
  version_id?: string;
  jurisdiction?: string | null;
  script_deleted?: boolean;
  instances?: unknown;
  schedules?: { cron?: string; next_instance?: string }[];
};

type DefinitionRow = {
  class_name?: string;
  script_name?: string;
  version_id?: string;
  limits?: { steps?: unknown };
  concurrency?: unknown;
  default_retention?: { success_retention?: unknown; error_retention?: unknown } | null;
};

type StepRow = {
  name?: string;
  type?: string;
  rollback?: boolean;
  start?: string;
  end?: string;
  finished?: boolean;
  success?: boolean;
  attempts?: unknown[];
  error?: unknown;
  output?: unknown;
};

type InstanceRow = {
  id?: string;
  status?: string;
  trigger?: { source?: string } | string;
  trigger_source?: string;
  created?: string;
  queued?: string;
  start?: string;
  end?: string;
  step_count?: unknown;
  stepCount?: unknown;
  steps?: unknown;
  params?: unknown;
  output?: unknown;
  error?: unknown;
  rollback?: unknown;
};

type ListBody<T> = { success?: boolean; result?: T[]; result_info?: { cursor?: string } };
type GqlRow = {
  count?: number;
  sum?: { wallTime?: number; cpuTime?: number; storageBytes?: number };
  dimensions?: { datetimeHour?: string; date?: string; eventType?: string };
};
type GqlBody = {
  errors?: unknown[];
  data?: { viewer?: { accounts?: { rows?: GqlRow[] }[] } };
};

export function workflowName(value: unknown): string | null {
  if (typeof value !== "string" || !NAME.test(value) || value.includes("/") || value.includes("?")) return null;
  return value;
}

export function instanceId(value: unknown): string | null {
  if (typeof value !== "string" || !INSTANCE.test(value) || value.includes("/") || value.includes("?")) return null;
  return value;
}

export function statusOf(value: unknown): WorkflowStatus | null {
  return typeof value === "string" && STATUSES.has(value) ? (value as WorkflowStatus) : null;
}

export function rangeOf(value: unknown): WorkflowRange | null {
  if (value === undefined || value === null || value === "") return "24h";
  if (value === "24h" || value === "7d" || value === "30d") return value;
  return null;
}

// Retention values arrive as milliseconds ("300000") or as strings ("5 minutes",
// "7 days", "30d", "1h") — normalize both to ms.
export function durationMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.round(value);
  if (typeof value !== "string") return null;
  const match = DURATION.exec(value.trim().toLowerCase());
  if (!match) return null;
  const multiplier = match[2] === "" ? 1 : UNITS[match[2]];
  if (multiplier === undefined) return null;
  const parsed = Number(match[1]);
  if (!Number.isFinite(parsed)) return null;
  return Math.round(parsed * multiplier);
}

export function retentionBounds(value: unknown): number | null {
  const ms = durationMs(value);
  if (ms == null || ms < RETENTION_MIN_MS || ms > RETENTION_CEILING_MS) return null;
  return ms;
}

export function stepLimit(value: unknown): number | null {
  const parsed = finiteInt(value);
  if (parsed == null || !Number.isInteger(parsed) || parsed < 1 || parsed > MAX_STEPS) return null;
  return parsed;
}

// The workflow list row reports `instances` as a map of status -> count. "waiting" is
// the sum of the separate "waiting" and "waitingForPause" counts, unknown keys map to
// no named field, and total is the sum of every value in the map.
export function countsOf(value: unknown): WorkflowCounts {
  const empty: WorkflowCounts = {
    total: null,
    complete: null,
    errored: null,
    queued: null,
    running: null,
    paused: null,
    waiting: null,
    rollingBack: null,
    terminated: null,
  };
  if (!isRecord(value)) return empty;
  const entries = Object.entries(value).filter(([, count]) => finiteInt(count) != null);
  if (entries.length === 0) return empty;
  const read = (key: string): number | null => finiteInt(value[key]);
  const waiting = read("waiting");
  const waitingForPause = read("waitingForPause");
  return {
    total: entries.reduce((sum, [, count]) => sum + (finiteInt(count) ?? 0), 0),
    complete: read("complete"),
    errored: read("errored"),
    queued: read("queued"),
    running: read("running"),
    paused: read("paused"),
    waiting: waiting != null || waitingForPause != null ? (waiting ?? 0) + (waitingForPause ?? 0) : null,
    rollingBack: read("rollingBack"),
    terminated: read("terminated"),
  };
}

// Bucket index for a timestamp: 0 is the oldest bucket, buckets - 1 is the bucket
// containing `end` ("now"). Rows older than the window or in the future return null.
// Only the reference end is floored to the bucket grid — flooring the points too
// would drop the oldest rows of the 7d six-hour fold.
export function bucketIndex(at: number, end: number, bucketMs: number, buckets: number): number | null {
  if (!Number.isFinite(at)) return null;
  const endFloor = Math.floor(end / bucketMs) * bucketMs;
  const delta = endFloor - at;
  if (delta < 0) return null;
  const index = buckets - 1 - Math.floor(delta / bucketMs);
  if (index < 0 || index >= buckets) return null;
  return index;
}

// Fold { at, value } points (ISO hour or date strings) into a fixed-length bucket
// array, oldest first, newest bucket last.
export function foldBuckets(points: { at: string; value: number }[], end: Date, bucketMs: number, buckets: number): number[] {
  const bars = Array(buckets).fill(0) as number[];
  for (const point of points) {
    const index = bucketIndex(Date.parse(point.at), end.getTime(), bucketMs, buckets);
    if (index == null) continue;
    bars[index] += Number.isFinite(point.value) ? point.value : 0;
  }
  return bars;
}

export async function route(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const action = typeof body.action === "string" ? body.action : request.method === "GET" ? "health" : "";
  const id = workflowName(body.id) ?? workflowName(new URL(request.url).searchParams.get("id"));
  if (!action || !id) return Response.json({ error: "invalid_input" }, { status: 400 });
  const open = await openBound(request, env, "workflow", id);
  if (open instanceof Response) return open;
  const base = `/accounts/${open.accountId}/workflows/${encodeURIComponent(open.resource.id)}/instances`;
  try {
    if (action === "health") {
      const range = rangeOf(body.range);
      if (!range) return Response.json({ error: "invalid_input" }, { status: 400 });
      return Response.json(await readHealth(open.token, open.accountId, open.resource, range));
    }
    if (action === "instances") {
      const status = statusOf(body.status);
      if (body.status != null && !status) return Response.json({ error: "invalid_input" }, { status: 400 });
      const cursor = cursorOf(body.cursor);
      return Response.json(await listInstances(open.token, open.accountId, open.resource.id, status, cursor));
    }
    if (action === "instance") {
      const instance = instanceId(body.instanceId);
      if (!instance) return Response.json({ error: "invalid_input" }, { status: 400 });
      return Response.json(await readInstance(open.token, open.accountId, open.resource.id, instance));
    }
    if (action === "metrics") {
      const range = rangeOf(body.range);
      if (!range) return Response.json({ error: "invalid_input" }, { status: 400 });
      const metrics = await readMetricsSafe(open.token, open.accountId, open.resource.id, range);
      return Response.json(metrics ?? emptyMetrics(range));
    }
    if (action === "retry") {
      const instance = instanceId(body.instanceId);
      if (!instance) return Response.json({ error: "invalid_input" }, { status: 400 });
      const from = retryFrom(body.from);
      const payload: Record<string, unknown> = { status: "restart" };
      if (from) payload.from = from;
      const result = await accountJson<{ status?: string }>(
        open.token,
        "PATCH",
        `${base}/${encodeURIComponent(instance)}/status`,
        payload,
        "workflow_write_unauthorized",
      );
      return Response.json({ status: statusOf(result?.status) });
    }
    if (action === "status") {
      const instance = instanceId(body.instanceId);
      const next = body.status === "pause" || body.status === "resume" || body.status === "terminate" ? body.status : null;
      if (!instance || !next) return Response.json({ error: "invalid_input" }, { status: 400 });
      const payload: Record<string, unknown> = { status: next };
      if (next === "terminate" && body.rollback === true) payload.rollback = true;
      const result = await accountJson<{ status?: string }>(
        open.token,
        "PATCH",
        `${base}/${encodeURIComponent(instance)}/status`,
        payload,
        "workflow_write_unauthorized",
      );
      return Response.json({ status: statusOf(result?.status) });
    }
    if (action === "deleteInstance") {
      const instance = instanceId(body.instanceId);
      if (!instance) return Response.json({ error: "invalid_input" }, { status: 400 });
      await accountJson(
        open.token,
        "DELETE",
        `${base}/${encodeURIComponent(instance)}`,
        undefined,
        "workflow_write_unauthorized",
      );
      return Response.json({ ok: true });
    }
    if (action === "trigger") {
      const payload: Record<string, unknown> = { params: body.params ?? {} };
      if (typeof body.instanceId === "string" && body.instanceId.trim()) {
        // The optional instance id travels in the JSON body, not the path, so only a
        // non-empty sane string is required.
        const requested = body.instanceId.trim();
        if (requested.length > 271 || CONTROL.test(requested)) return Response.json({ error: "invalid_input" }, { status: 400 });
        payload.id = requested;
      }
      const result = await accountJson<{ id?: string }>(open.token, "POST", base, payload, "workflow_write_unauthorized");
      return Response.json({ id: typeof result?.id === "string" && result.id ? result.id : null });
    }
    if (action === "settings") {
      return Response.json(await writeSettings(open.token, open.accountId, open.resource.id, body));
    }
    return Response.json({ error: "invalid_input" }, { status: 400 });
  } catch (error) {
    // Reads throw workflow_unauthorized, writes workflow_write_unauthorized; dataError only
    // 403-maps the exact code it is given, so pick the denied code per action.
    return dataError(error, WRITE_ACTIONS.has(action) ? "workflow_write_unauthorized" : "workflow_unauthorized");
  }
}

async function readHealth(
  token: string,
  accountId: string,
  resource: { id: string; name: string },
  range: WorkflowRange,
): Promise<WorkflowHealth> {
  const row = await resolveWorkflow(token, accountId, resource);
  const name = typeof row.name === "string" && row.name ? row.name : resource.id;
  const [definition, page, metrics] = await Promise.all([
    readDefinition(token, accountId, name),
    listInstances(token, accountId, name, null, null),
    readMetricsSafe(token, accountId, name, range),
  ]);
  const rawRetention = definition?.default_retention;
  return {
    name,
    id: stringOrNull(row.id),
    className: stringOrNull(row.class_name) ?? stringOrNull(definition?.class_name),
    scriptName: stringOrNull(row.script_name) ?? stringOrNull(definition?.script_name),
    createdAt: isoOrNull(row.created_on),
    modifiedAt: isoOrNull(row.modified_on),
    versionId: stringOrNull(row.version_id) ?? stringOrNull(definition?.version_id),
    jurisdiction: jurisdictionOf(row.jurisdiction),
    scriptDeleted: row.script_deleted === true,
    schedules: schedulesOf(row.schedules),
    counts: countsOf(row.instances),
    retention: {
      successMs: isRecord(rawRetention) ? durationMs(rawRetention.success_retention) : null,
      errorMs: isRecord(rawRetention) ? durationMs(rawRetention.error_retention) : null,
      maxSuccessMs: RETENTION_CEILING_MS,
      maxErrorMs: RETENTION_CEILING_MS,
    },
    limits: { steps: definition ? finiteInt(definition.limits?.steps) : null, maxSteps: MAX_STEPS },
    concurrency: definition ? concurrencyOf(definition.concurrency) : null,
    instances: page.instances,
    cursor: page.cursor,
    truncated: page.truncated,
    metrics,
  };
}

async function resolveWorkflow(token: string, accountId: string, resource: { id: string; name: string }): Promise<WorkflowRow> {
  const rows = await listWorkflows(token, accountId);
  const row =
    rows.find((candidate) => candidate.name === resource.id) ??
    rows.find((candidate) => typeof candidate.name === "string" && candidate.name.toLowerCase() === resource.id.toLowerCase());
  if (!row) throw new Error("not_found");
  return row;
}

async function listWorkflows(token: string, accountId: string): Promise<WorkflowRow[]> {
  const rows: WorkflowRow[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const response = await cfStatus<ListBody<WorkflowRow>>(token, "GET", `/accounts/${accountId}/workflows?per_page=100&page=${page}`);
    if (response.status === 401 || response.status === 403) throw new Error("workflow_unauthorized");
    if (response.status !== 200 || response.body?.success === false) throw new Error("cloudflare_request_failed");
    const batch = Array.isArray(response.body?.result) ? response.body.result : [];
    rows.push(...batch);
    if (batch.length < 100) break;
  }
  return rows;
}

// Best-effort definition read for limits / concurrency / retention: any failure
// short of an auth denial resolves to null so the health read still succeeds.
async function readDefinition(token: string, accountId: string, name: string): Promise<DefinitionRow | null> {
  try {
    const response = await cfStatus<{ success?: boolean; result?: DefinitionRow }>(
      token,
      "GET",
      `/accounts/${accountId}/workflows/${encodeURIComponent(name)}`,
    );
    if (response.status === 401 || response.status === 403) throw new Error("workflow_unauthorized");
    if (response.status !== 200 || response.body?.success === false) return null;
    return response.body?.result ?? null;
  } catch (error) {
    if (error instanceof Error && error.message === "workflow_unauthorized") throw error;
    return null;
  }
}

async function listInstances(
  token: string,
  accountId: string,
  name: string,
  status: WorkflowStatus | null,
  cursor: string | null,
): Promise<WorkflowInstancePage> {
  const params = new URLSearchParams({ per_page: String(PAGE_SIZE), direction: "desc" });
  if (status) params.set("status", status);
  if (cursor) params.set("cursor", cursor);
  const response = await cfStatus<ListBody<InstanceRow>>(
    token,
    "GET",
    `/accounts/${accountId}/workflows/${encodeURIComponent(name)}/instances?${params.toString()}`,
  );
  if (response.status === 401 || response.status === 403) throw new Error("workflow_unauthorized");
  if (response.status === 404) throw new Error("not_found");
  if (response.status === 400 && cursor) throw new Error("cursor_expired");
  if (response.status !== 200 || response.body?.success === false) throw new Error("cloudflare_request_failed");
  const rows = Array.isArray(response.body?.result) ? response.body.result : [];
  const next = stringOrNull(response.body?.result_info?.cursor);
  return { instances: rows.map(instanceOf), cursor: next, truncated: next != null };
}

async function readInstance(token: string, accountId: string, name: string, id: string): Promise<WorkflowInstanceDetail> {
  const response = await cfStatus<{ success?: boolean; result?: InstanceRow }>(
    token,
    "GET",
    `/accounts/${accountId}/workflows/${encodeURIComponent(name)}/instances/${encodeURIComponent(id)}?simple=false`,
  );
  if (response.status === 401 || response.status === 403) throw new Error("workflow_unauthorized");
  if (response.status === 404) throw new Error("not_found");
  if (response.status !== 200 || response.body?.success === false || !response.body?.result) {
    throw new Error("cloudflare_request_failed");
  }
  return instanceDetailOf(response.body.result);
}

async function writeSettings(token: string, accountId: string, name: string, body: Record<string, unknown>): Promise<WorkflowSettingsResult> {
  // PUT is a full replace, so class_name and script_name must be echoed from the
  // current definition and unset fields merged with the stored values.
  const definition = await readDefinition(token, accountId, name);
  const className = stringOrNull(definition?.class_name);
  const scriptName = stringOrNull(definition?.script_name);
  if (!definition || !className || !scriptName) throw new Error("cloudflare_request_failed");

  let steps: number | null;
  if (body.steps === undefined || body.steps === null) steps = finiteInt(definition.limits?.steps);
  else {
    steps = stepLimit(body.steps);
    if (steps == null) throw new Error("invalid_input");
  }
  const success = settingsRetention(body.successRetentionMs, definition.default_retention?.success_retention);
  const error = settingsRetention(body.errorRetentionMs, definition.default_retention?.error_retention);

  const payload: {
    class_name: string;
    script_name: string;
    limits?: { steps: number };
    default_retention?: { success_retention?: number; error_retention?: number };
  } = { class_name: className, script_name: scriptName };
  if (steps != null) payload.limits = { steps };
  if (success != null || error != null) {
    payload.default_retention = {
      ...(success != null ? { success_retention: success } : {}),
      ...(error != null ? { error_retention: error } : {}),
    };
  }
  const updated = await accountJson<DefinitionRow>(
    token,
    "PUT",
    `/accounts/${accountId}/workflows/${encodeURIComponent(name)}`,
    payload,
    "workflow_write_unauthorized",
  );
  return {
    limits: { steps: finiteInt(updated?.limits?.steps) ?? steps },
    retention: {
      successMs: durationMs(updated?.default_retention?.success_retention) ?? success,
      errorMs: durationMs(updated?.default_retention?.error_retention) ?? error,
    },
  };
}

function settingsRetention(next: unknown, existing: unknown): number | null {
  if (next === undefined || next === null) return durationMs(existing);
  const bounded = retentionBounds(next);
  if (bounded == null) throw new Error("invalid_input");
  return bounded;
}

function retryFrom(value: unknown): { name: string; count?: number; type?: string } | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw new Error("invalid_input");
  const name = typeof value.name === "string" ? value.name.trim() : "";
  if (!name || name.length > 200 || CONTROL.test(name)) throw new Error("invalid_input");
  const from: { name: string; count?: number; type?: string } = { name };
  if (value.count !== undefined && value.count !== null) {
    const count = finiteInt(value.count);
    if (count == null || !Number.isInteger(count) || count < 1) throw new Error("invalid_input");
    from.count = count;
  }
  if (value.type !== undefined && value.type !== null) {
    if (value.type !== "do" && value.type !== "sleep" && value.type !== "waitForEvent") throw new Error("invalid_input");
    from.type = value.type;
  }
  return from;
}

function cursorOf(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !value || value.length > 2_000) throw new Error("invalid_input");
  return value;
}

function instanceOf(row: InstanceRow): WorkflowInstance {
  const startedOn = isoOrNull(row.start);
  const endedOn = isoOrNull(row.end);
  return {
    id: typeof row.id === "string" ? row.id : "",
    status: statusOf(row.status),
    triggerSource: triggerOf(row),
    createdOn: isoOrNull(row.created),
    startedOn,
    endedOn,
    durationMs: elapsedMs(startedOn, endedOn),
    steps: finiteInt(row.step_count) ?? finiteInt(row.stepCount) ?? (typeof row.steps === "number" ? finiteInt(row.steps) : null),
  };
}

function instanceDetailOf(row: InstanceRow): WorkflowInstanceDetail {
  const queuedAt = isoOrNull(row.queued);
  const startedAt = isoOrNull(row.start);
  const endedAt = isoOrNull(row.end);
  const stepRows = (Array.isArray(row.steps) ? row.steps : []).filter((step): step is StepRow => isRecord(step));
  let truncated = false;
  const steps = stepRows.map((step) => {
    const mapped = stepOf(step);
    if (mapped.cut) truncated = true;
    return mapped.step;
  });
  const params = cappedText(row.params, TEXT_CAP);
  const output = cappedText(row.output, TEXT_CAP);
  if (params.cut || output.cut) truncated = true;
  const current = [...stepRows].reverse().find((step) => step.finished !== true) ?? stepRows[stepRows.length - 1];
  const rollbackSource = row.rollback ?? (isRecord(row.output) ? row.output.rollback : undefined);
  return {
    id: typeof row.id === "string" ? row.id : "",
    status: statusOf(row.status),
    triggerSource: triggerOf(row),
    queuedAt,
    startedAt,
    endedAt,
    durationMs: elapsedMs(startedAt, endedAt),
    stepCount: finiteInt(row.step_count) ?? finiteInt(row.stepCount) ?? (stepRows.length > 0 ? stepRows.length : null),
    currentStep: current && typeof current.name === "string" && current.name ? current.name : null,
    attempts: maxAttempts(stepRows),
    error: errorShapeOf(row.error) ?? (isRecord(row.output) ? errorShapeOf(row.output.error) : null),
    rollback: rollbackOf(rollbackSource),
    params: params.text,
    output: output.text,
    steps,
    truncated,
  };
}

function stepOf(row: StepRow): { step: WorkflowStep; cut: boolean } {
  const output = cappedText(row.output, STEP_TEXT_CAP);
  return {
    step: {
      name: typeof row.name === "string" ? row.name : "",
      type: stepTypeOf(row),
      start: isoOrNull(row.start),
      end: isoOrNull(row.end),
      finished: typeof row.finished === "boolean" ? row.finished : null,
      success: typeof row.success === "boolean" ? row.success : null,
      attempts: Array.isArray(row.attempts) ? row.attempts.length : null,
      error: errorTextOf(row.error),
      output: output.text,
    },
    cut: output.cut,
  };
}

function stepTypeOf(row: StepRow): WorkflowStepType {
  if (row.rollback === true) return "rollback";
  if (row.type === "step" || row.type === "sleep" || row.type === "waitForEvent" || row.type === "termination") return row.type;
  return "unknown";
}

function maxAttempts(steps: StepRow[]): number | null {
  let max: number | null = null;
  for (const step of steps) {
    if (Array.isArray(step.attempts)) max = Math.max(max ?? 0, step.attempts.length);
  }
  // No attempts recorded is "unknown", not "zero attempts".
  return max != null && max > 0 ? max : null;
}

function rollbackOf(value: unknown): { outcome: "complete" | "failed" | null; error: string | null } | null {
  if (!isRecord(value)) return null;
  const outcome = value.outcome === "complete" || value.outcome === "failed" ? value.outcome : null;
  return { outcome, error: errorTextOf(value.error) };
}

function errorShapeOf(value: unknown): { name: string; message: string } | null {
  if (typeof value === "string" && value) return { name: "Error", message: value };
  if (!isRecord(value)) return null;
  const message = typeof value.message === "string" && value.message ? value.message : "";
  if (!message) return null;
  const name = typeof value.name === "string" && value.name ? value.name : "Error";
  return { name, message };
}

function errorTextOf(value: unknown): string | null {
  if (typeof value === "string" && value) return value;
  if (isRecord(value) && typeof value.message === "string" && value.message) return value.message;
  return null;
}

function cappedText(value: unknown, cap: number): { text: string | null; cut: boolean } {
  if (value === undefined || value === null) return { text: null, cut: false };
  let text: string;
  if (typeof value === "string") text = value;
  else {
    try {
      text = JSON.stringify(value) ?? "null";
    } catch {
      text = String(value);
    }
  }
  if (text.length > cap) return { text: text.slice(0, cap), cut: true };
  return { text, cut: false };
}

function triggerOf(row: InstanceRow): string | null {
  const direct = stringOrNull(row.trigger_source) ?? (typeof row.trigger === "string" ? row.trigger : null);
  if (direct) return direct;
  if (isRecord(row.trigger)) return stringOrNull(row.trigger.source);
  return null;
}

function schedulesOf(rows: WorkflowRow["schedules"]): WorkflowSchedule[] {
  if (!Array.isArray(rows)) return [];
  const out: WorkflowSchedule[] = [];
  for (const row of rows) {
    const cron = stringOrNull(row?.cron);
    if (!cron) continue;
    out.push({ cron, nextInstance: isoOrNull(row.next_instance) });
  }
  return out;
}

function concurrencyOf(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (isRecord(value)) return finiteInt(value.limit);
  return null;
}

function emptyMetrics(range: WorkflowRange): WorkflowMetrics {
  return {
    range,
    buckets: DURATIONS[range].buckets,
    bucketMs: DURATIONS[range].bucketMs,
    instances: null,
    retries: null,
    failed: null,
    steps: null,
    wallTimeMs: null,
    cpuTimeMs: null,
    storageBytes: null,
    totals: {
      instances: null,
      retries: null,
      failed: null,
      steps: null,
      wallTimeMs: null,
      cpuTimeMs: null,
      storageBytes: null,
      successRate: null,
    },
  };
}

async function readMetricsSafe(token: string, accountId: string, name: string, range: WorkflowRange): Promise<WorkflowMetrics | null> {
  try {
    return await readMetrics(token, accountId, name, range);
  } catch {
    // Analytics must never fail the health read.
    return null;
  }
}

// Event counts come from the workflowsAdaptiveGroups GraphQL dataset, bucketed as
// 24 hourly / 28 six-hour / 30 daily buckets with the newest bucket at "now".
async function readMetrics(token: string, accountId: string, name: string, range: WorkflowRange): Promise<WorkflowMetrics | null> {
  const shape = DURATIONS[range];
  const end = new Date();
  // Query the full nominal window (24h / 168h / 30d); bucketIndex drops whatever
  // falls before the oldest bucket.
  const start = new Date(end.getTime() - shape.buckets * shape.bucketMs);
  const safe = name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const dimension = range === "30d" ? "date" : "datetimeHour";
  const variables = { account: accountId, start: start.toISOString(), end: end.toISOString() };
  const queryFor = (sums: string) => `query WorkflowMetrics($account: string!, $start: Time!, $end: Time!) {
    viewer { accounts(filter: { accountTag: $account }) {
      rows: workflowsAdaptiveGroups(limit: 10000, filter: { datetimeHour_geq: $start, datetimeHour_leq: $end, workflowName: "${safe}" }) {
        count
        sum { ${sums} }
        dimensions { ${dimension} eventType }
      }
    } }
  }`;
  // GraphQL rejects unknown fields for the whole query, so probe the optional
  // cpuTime / storageBytes sums and degrade instead of failing.
  const probes = ["wallTime cpuTime storageBytes", "wallTime storageBytes", "wallTime"];
  let rows: GqlRow[] | null = null;
  let probe = probes.length - 1;
  for (let attempt = 0; attempt < probes.length; attempt += 1) {
    const response = await cfStatus<GqlBody>(token, "POST", "/graphql", JSON.stringify({ query: queryFor(probes[attempt]), variables }));
    const account = response.body?.data?.viewer?.accounts?.[0];
    if (response.status === 200 && !response.body?.errors && account) {
      rows = Array.isArray(account.rows) ? account.rows : [];
      probe = attempt;
      break;
    }
  }
  if (!rows) return null;

  const at = (row: GqlRow): string => row.dimensions?.datetimeHour ?? row.dimensions?.date ?? "";
  const is = (row: GqlRow, event: string): boolean =>
    typeof row.dimensions?.eventType === "string" && row.dimensions.eventType.toUpperCase() === event;
  const barsOf = (source: GqlRow[], keep: (row: GqlRow) => boolean, read: (row: GqlRow) => number): number[] =>
    foldBuckets(
      source.filter(keep).map((row) => ({ at: at(row), value: read(row) })),
      end,
      shape.bucketMs,
      shape.buckets,
    );
  const instances = barsOf(rows, (row) => is(row, "WORKFLOW_START"), (row) => num(row.count));
  const failed = barsOf(rows, (row) => is(row, "WORKFLOW_FAILURE"), (row) => num(row.count));
  const retries = barsOf(rows, (row) => is(row, "ATTEMPT_START") || is(row, "ROLLBACK_ATTEMPT_START"), (row) => num(row.count));
  const steps = barsOf(rows, (row) => is(row, "STEP_START") || is(row, "SLEEP_START"), (row) => num(row.count));
  const terminal = rows.filter((row) => {
    const event = row.dimensions?.eventType;
    return typeof event === "string" && TERMINAL_EVENTS.has(event.toUpperCase());
  });
  // wallTime is reported on terminal events; when none exist fall back to the
  // unfiltered sum, as in Cloudflare's own docs example.
  const wallSource = terminal.length > 0 ? terminal : rows;
  const wallTimeMs = barsOf(wallSource, () => true, (row) => num(row.sum?.wallTime));
  // cpuTime and storage are per-instance totals too, so they use the same terminal-event
  // source as wallTime instead of summing every event row (which would double count).
  const cpuTimeMs = probe === 0 ? barsOf(wallSource, () => true, (row) => num(row.sum?.cpuTime)) : null;
  const storageBytes = probe <= 1 ? barsOf(wallSource, () => true, (row) => num(row.sum?.storageBytes)) : null;
  const success = rows.filter((row) => is(row, "WORKFLOW_SUCCESS")).reduce((sum, row) => sum + num(row.count), 0);
  const failures = rows.filter((row) => is(row, "WORKFLOW_FAILURE")).reduce((sum, row) => sum + num(row.count), 0);
  const successRate = success + failures > 0 ? (success * 100) / (success + failures) : null;
  return {
    range,
    buckets: shape.buckets,
    bucketMs: shape.bucketMs,
    instances,
    retries,
    failed,
    steps,
    wallTimeMs,
    cpuTimeMs,
    storageBytes,
    totals: {
      instances: totalOf(instances),
      retries: totalOf(retries),
      failed: totalOf(failed),
      steps: totalOf(steps),
      wallTimeMs: totalOf(wallTimeMs),
      cpuTimeMs: totalOf(cpuTimeMs),
      storageBytes: totalOf(storageBytes),
      successRate,
    },
  };
}

function totalOf(bars: number[] | null): number | null {
  if (!bars) return null;
  return bars.reduce((sum, value) => sum + value, 0);
}

function elapsedMs(startIso: string | null, endIso: string | null): number | null {
  if (!startIso || !endIso) return null;
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (Number.isNaN(start) || Number.isNaN(end)) return null;
  return end - start;
}

function jurisdictionOf(value: unknown): string | null {
  const next = typeof value === "string" ? value.trim().toLowerCase() : "";
  return next === "eu" || next === "us" || next === "fedramp" ? next : null;
}

function isoOrNull(value: unknown): string | null {
  return typeof value === "string" && value && !Number.isNaN(Date.parse(value)) ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function num(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
