import { cloudPost, origin } from "./transport.ts";

// Cloudflare Workflows client. Mirrors the queue/d1 shape: one POST endpoint with an
// `action` discriminator, plus a streaming GET for the initial health read.
const PATH = "/cloud/v1/connect/services/workflow";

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

// One entry per chart bucket (24 for 24h, 28 six-hour buckets for 7d, 30 days for 30d).
// Null arrays mean "Cloudflare did not report this metric" — the pane must say so instead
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

export type WorkflowInstancePage = {
  instances: WorkflowInstance[];
  cursor: string | null;
  truncated: boolean;
};

export type WorkflowSettingsPatch = {
  successRetentionMs?: number;
  errorRetentionMs?: number;
  steps?: number;
};

export type WorkflowSettingsResult = {
  limits: { steps: number | null };
  retention: { successMs: number | null; errorMs: number | null };
};

function post<T>(cloudOrigin: string, body: Record<string, unknown>): Promise<T> {
  return cloudPost<T>(cloudOrigin, PATH, body);
}

export async function connectWorkflowHealth(
  cloudOrigin: string,
  id: string,
  range: WorkflowRange,
  signal?: AbortSignal,
): Promise<WorkflowHealth> {
  const response = await fetch(`${origin(cloudOrigin)}${PATH}`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "health", id, range }),
    signal,
  });
  const data = (await response.json().catch(() => ({}))) as WorkflowHealth & { error?: string };
  if (!response.ok) throw new Error(data.error || "request_failed");
  return data;
}

export function connectWorkflowInstances(
  cloudOrigin: string,
  id: string,
  next: { status?: WorkflowStatus | "all"; cursor?: string | null },
): Promise<WorkflowInstancePage> {
  return post<WorkflowInstancePage>(cloudOrigin, {
    action: "instances",
    id,
    status: next.status && next.status !== "all" ? next.status : undefined,
    cursor: next.cursor || undefined,
  });
}

export function connectWorkflowInstance(cloudOrigin: string, id: string, instanceId: string): Promise<WorkflowInstanceDetail> {
  return post<WorkflowInstanceDetail>(cloudOrigin, { action: "instance", id, instanceId });
}

export function connectWorkflowMetrics(cloudOrigin: string, id: string, range: WorkflowRange): Promise<WorkflowMetrics> {
  return post<WorkflowMetrics>(cloudOrigin, { action: "metrics", id, range });
}

// Retry is the API's "restart" status change. `from` restarts at a specific step; omit it
// to restart the instance from the beginning.
export function connectWorkflowRetry(
  cloudOrigin: string,
  id: string,
  instanceId: string,
  from?: { name: string; count?: number; type?: "do" | "sleep" | "waitForEvent" },
): Promise<{ status: WorkflowStatus | null }> {
  return post<{ status: WorkflowStatus | null }>(cloudOrigin, { action: "retry", id, instanceId, from });
}

export function connectWorkflowStatus(
  cloudOrigin: string,
  id: string,
  instanceId: string,
  status: "pause" | "resume" | "terminate",
  rollback?: boolean,
): Promise<{ status: WorkflowStatus | null }> {
  return post<{ status: WorkflowStatus | null }>(cloudOrigin, { action: "status", id, instanceId, status, rollback });
}

export function connectWorkflowDeleteInstance(cloudOrigin: string, id: string, instanceId: string): Promise<{ ok: boolean }> {
  return post<{ ok: boolean }>(cloudOrigin, { action: "deleteInstance", id, instanceId });
}

export function connectWorkflowTrigger(
  cloudOrigin: string,
  id: string,
  params: unknown,
  instanceId?: string,
): Promise<{ id: string | null }> {
  return post<{ id: string | null }>(cloudOrigin, { action: "trigger", id, params, instanceId: instanceId || undefined });
}

export function connectWorkflowSettings(cloudOrigin: string, id: string, patch: WorkflowSettingsPatch): Promise<WorkflowSettingsResult> {
  return post<WorkflowSettingsResult>(cloudOrigin, { action: "settings", id, ...patch });
}
