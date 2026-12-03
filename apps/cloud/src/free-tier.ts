// Free Tier Eligible estimate for one connected project. Checks every Worker and bound service in the
// cached infra document against documented Workers Free limits. This is a hint, not an account plan
// read: usage is this project's resources only (Workers AI / Browser Run have no per-resource split).
import { cfGet, cfStatus } from "./cf.ts";
import type { InfraDocument } from "./infra-cache.ts";
import { actionClass } from "./service-routes/r2.ts";

const DAY_MS = 86_400_000;
const GB = 1024 ** 3;
const MB = 1024 ** 2;
const TTL_MS = 300_000;

/** Binding types that cannot run on Workers Free (config-detectable). */
export const PAID_ONLY_BINDING_TYPES = new Set(["dispatch_namespace", "worker_loader", "worker_loaders", "container", "containers"]);

// developers.cloudflare.com/{workers,kv,d1,r2,durable-objects,queues,workers-ai,browser-run}/platform/pricing
export const FREE_LIMITS = {
  workerRequestsDay: 100_000,
  workerCpuMs: 10,
  cronTriggers: 5,
  kvReadsDay: 100_000,
  kvWritesDay: 1_000,
  kvDeletesDay: 1_000,
  kvListsDay: 1_000,
  kvStorageBytes: 1 * GB,
  d1RowsReadDay: 5_000_000,
  d1RowsWrittenDay: 100_000,
  d1StorageBytes: 5 * GB,
  d1DatabaseBytes: 500 * MB,
  r2StorageBytes: 10 * GB,
  r2ClassAMonth: 1_000_000,
  r2ClassBMonth: 10_000_000,
  doRequestsDay: 100_000,
  doDurationGbSecondsDay: 13_000,
  queueOpsDay: 10_000,
  aiNeuronsDay: 10_000,
  browserMsDay: 10 * 60_000,
} as const;

export type FreeTierCheck = {
  id: string;
  label: string;
  used: number;
  limit: number;
  unit: "count" | "bytes" | "ms" | "gb-s";
  window: "day" | "month" | "total";
  ok: boolean;
};

export type FreeTierResult = {
  status: "ok";
  eligible: boolean;
  blockers: string[];
  checks: FreeTierCheck[];
  unmeasured: string[];
};

type Gql = { errors?: unknown[]; data?: { viewer?: { accounts?: Record<string, unknown>[] } } };
type Row = { sum?: Record<string, number>; max?: Record<string, number>; dimensions?: Record<string, string> };

const cache = new Map<string, { at: number; body: FreeTierResult }>();

function graphKey(document: InfraDocument): string {
  return document.workers
    .map((worker) => `${worker.script}:${worker.settings?.cpuMs ?? ""}:${worker.crons?.length ?? 0}:${worker.bindings.map((b) => `${b.type}=${b.resourceId}`).sort().join(",")}`)
    .sort()
    .join("|");
}

export function bindingsOf(document: InfraDocument, type: string): string[] {
  const ids = new Set<string>();
  for (const worker of document.workers) {
    for (const binding of worker.bindings) if (binding.type === type && binding.resourceId) ids.add(binding.resourceId);
  }
  return [...ids];
}

/** Config-only reasons this project cannot run on Workers Free. */
export function configBlockers(document: InfraDocument): string[] {
  const out: string[] = [];
  const paid = new Set<string>();
  let crons = 0;
  for (const worker of document.workers) {
    for (const binding of worker.bindings) if (PAID_ONLY_BINDING_TYPES.has(binding.type)) paid.add(binding.type);
    const cpu = worker.settings?.cpuMs;
    if (typeof cpu === "number" && cpu > FREE_LIMITS.workerCpuMs) out.push(`${worker.script} sets a ${cpu} ms CPU limit`);
    crons += worker.crons?.length ?? 0;
  }
  for (const type of paid) out.push(`Uses ${type.replace(/_/g, " ")} (Paid only)`);
  if (crons > FREE_LIMITS.cronTriggers) out.push(`${crons} cron triggers (Free allows ${FREE_LIMITS.cronTriggers})`);
  return out;
}

export function check(id: string, label: string, used: number, limit: number, unit: FreeTierCheck["unit"], window: FreeTierCheck["window"]): FreeTierCheck {
  return { id, label, used, limit, unit, window, ok: used <= limit };
}

export function evaluate(blockers: string[], checks: FreeTierCheck[], unmeasured: string[]): FreeTierResult {
  return { status: "ok", eligible: blockers.length === 0 && checks.every((item) => item.ok), blockers, checks, unmeasured };
}

export async function readFreeTier(token: string, accountId: string, connectionKey: string, document: InfraDocument): Promise<FreeTierResult> {
  // Key on the detected graph too, so adding or removing a binding re-checks instead of serving a stale verdict.
  const cacheKey = `${connectionKey}|${graphKey(document)}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.body;
  const ctx = context(token, accountId, new Date());

  const blockers = configBlockers(document);
  const checks: FreeTierCheck[] = [];
  const unmeasured: string[] = [];
  const jobs: [string, Promise<FreeTierCheck[] | null>][] = [];
  const scripts = document.workers.map((worker) => worker.script);
  if (scripts.length) jobs.push(["Workers", workerChecks(ctx, scripts)]);
  const kv = bindingsOf(document, "kv_namespace");
  if (kv.length) jobs.push(["KV", kvChecks(ctx, kv)]);
  const d1 = bindingsOf(document, "d1");
  if (d1.length) jobs.push(["D1", d1Checks(ctx, d1, document)]);
  const r2 = bindingsOf(document, "r2_bucket");
  if (r2.length) jobs.push(["R2", r2Checks(ctx, r2)]);
  const durable = bindingsOf(document, "durable_object_namespace");
  if (durable.length) jobs.push(["Durable Objects", objectChecks(ctx, durable, scripts, blockers)]);
  const queues = bindingsOf(document, "queue");
  if (queues.length) jobs.push(["Queues", queueChecks(ctx, queues)]);
  if (bindingsOf(document, "ai").length) jobs.push(["Workers AI", aiChecks(ctx)]);
  if (bindingsOf(document, "browser").length) jobs.push(["Browser Run", browserChecks(ctx)]);

  const settled = await Promise.allSettled(jobs.map(([, job]) => job));
  settled.forEach((result, index) => {
    const label = jobs[index]?.[0] ?? "";
    if (result.status === "fulfilled" && result.value) checks.push(...result.value);
    else unmeasured.push(label);
  });
  const body = evaluate(blockers, checks, unmeasured);
  cache.set(cacheKey, { at: Date.now(), body });
  return body;
}

// Daily Free allowances reset at 00:00 UTC, so "day" checks count from UTC midnight. $recent (last 24h)
// is only used to find the latest storage sample.
type Ctx = { token: string; accountId: string; vars: Record<"day" | "recent" | "end" | "month", string> };

export function context(token: string, accountId: string, now: Date): Ctx {
  return {
    token,
    accountId,
    vars: {
      day: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString(),
      recent: new Date(now.getTime() - DAY_MS).toISOString(),
      end: now.toISOString(),
      month: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString(),
    },
  };
}

function quote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

// Declares only the variables the fields reference; GraphQL rejects unused declarations.
async function gql(ctx: Ctx, fields: string, dates?: { dayStart: string; dayEnd: string }): Promise<Record<string, unknown> | null> {
  const used = Object.entries(dates ?? ctx.vars).filter(([name]) => new RegExp(`\\$${name}\\b`).test(fields));
  const type = dates ? "Date" : "Time";
  const declared = used.map(([name]) => `, $${name}: ${type}!`).join("");
  const query = `query FreeTier($account: string!${declared}) {
    viewer { accounts(filter: { accountTag: $account }) { ${fields} } }
  }`;
  const variables = Object.fromEntries([["account", ctx.accountId], ...used]);
  const response = await cfStatus<Gql>(ctx.token, "POST", "/graphql", JSON.stringify({ query, variables }));
  const account = response.body?.data?.viewer?.accounts?.[0];
  if (response.status !== 200 || response.body?.errors || !account) return null;
  return account;
}

function rows(value: unknown): Row[] {
  return Array.isArray(value) ? (value as Row[]) : [];
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function total(value: unknown, field: string): number {
  return rows(value).reduce((sum, row) => sum + num(row.sum?.[field]), 0);
}

async function workerChecks(ctx: Ctx, scripts: string[]): Promise<FreeTierCheck[] | null> {
  const fields = scripts
    .map((script, i) => `w${i}: workersInvocationsAdaptive(limit: 100, filter: { datetime_geq: $day, datetime_leq: $end, scriptName: ${quote(script)} }) { sum { requests } }`)
    .join("\n");
  const account = await gql(ctx, fields);
  if (!account) return null;
  const used = scripts.reduce((sum, _, i) => sum + total(account[`w${i}`], "requests"), 0);
  return [check("workers.requests", "Worker requests", used, FREE_LIMITS.workerRequestsDay, "count", "day")];
}

async function kvChecks(ctx: Ctx, ids: string[]): Promise<FreeTierCheck[] | null> {
  const ops = (field: "datetimeHour" | "datetime") =>
    ids
      .map((id, i) => `k${i}: kvOperationsAdaptiveGroups(limit: 10000, filter: { ${field}_geq: $day, ${field}_leq: $end, namespaceId: ${quote(id)} }) { sum { requests } dimensions { actionType } }`)
      .join("\n");
  const account = (await gql(ctx, ops("datetimeHour"))) ?? (await gql(ctx, ops("datetime")));
  if (!account) return null;
  const by = { read: 0, write: 0, delete: 0, list: 0 } as Record<string, number>;
  ids.forEach((_, i) => {
    for (const row of rows(account[`k${i}`])) {
      const type = (row.dimensions?.actionType ?? "").toLowerCase();
      if (type in by) by[type] = (by[type] ?? 0) + num(row.sum?.requests);
    }
  });
  const out = [
    check("kv.reads", "KV reads", by.read ?? 0, FREE_LIMITS.kvReadsDay, "count", "day"),
    check("kv.writes", "KV writes", by.write ?? 0, FREE_LIMITS.kvWritesDay, "count", "day"),
    check("kv.deletes", "KV deletes", by.delete ?? 0, FREE_LIMITS.kvDeletesDay, "count", "day"),
    check("kv.lists", "KV lists", by.list ?? 0, FREE_LIMITS.kvListsDay, "count", "day"),
  ];
  const dates = { dayStart: new Date(Date.parse(ctx.vars.end) - 2 * DAY_MS).toISOString().slice(0, 10), dayEnd: ctx.vars.end.slice(0, 10) };
  const storage = await gql(
    ctx,
    ids
      .map((id, i) => `s${i}: kvStorageAdaptiveGroups(limit: 4, filter: { date_geq: $dayStart, date_leq: $dayEnd, namespaceId: ${quote(id)} }, orderBy: [date_DESC]) { max { byteCount } }`)
      .join("\n"),
    dates,
  );
  if (storage) {
    const bytes = ids.reduce((sum, _, i) => sum + num(rows(storage[`s${i}`])[0]?.max?.byteCount), 0);
    out.push(check("kv.storage", "KV storage", bytes, FREE_LIMITS.kvStorageBytes, "bytes", "total"));
  }
  return out;
}

async function d1Checks(ctx: Ctx, ids: string[], document: InfraDocument): Promise<FreeTierCheck[] | null> {
  const account = await gql(
    ctx,
    ids
      .map((id, i) => `d${i}: d1AnalyticsAdaptiveGroups(limit: 100, filter: { datetimeHour_geq: $day, datetimeHour_leq: $end, databaseId: ${quote(id)} }) { sum { rowsRead rowsWritten } }`)
      .join("\n"),
  );
  const out: FreeTierCheck[] = [];
  const sizes = document.databases.filter((db) => ids.includes(db.id) && typeof db.fileSize === "number");
  for (const db of sizes) out.push(check(`d1.size.${db.id}`, `D1 ${db.name} size`, db.fileSize ?? 0, FREE_LIMITS.d1DatabaseBytes, "bytes", "total"));
  if (sizes.length) out.push(check("d1.storage", "D1 storage", sizes.reduce((sum, db) => sum + (db.fileSize ?? 0), 0), FREE_LIMITS.d1StorageBytes, "bytes", "total"));
  if (!account) return out.length ? out : null;
  const read = ids.reduce((sum, _, i) => sum + total(account[`d${i}`], "rowsRead"), 0);
  const written = ids.reduce((sum, _, i) => sum + total(account[`d${i}`], "rowsWritten"), 0);
  out.unshift(
    check("d1.rowsRead", "D1 rows read", read, FREE_LIMITS.d1RowsReadDay, "count", "day"),
    check("d1.rowsWritten", "D1 rows written", written, FREE_LIMITS.d1RowsWrittenDay, "count", "day"),
  );
  return out;
}

async function r2Checks(ctx: Ctx, buckets: string[]): Promise<FreeTierCheck[] | null> {
  const fields = buckets
    .map(
      (bucket, i) => `o${i}: r2OperationsAdaptiveGroups(limit: 10000, filter: { datetime_geq: $month, datetime_leq: $end, bucketName: ${quote(bucket)} }) { sum { requests } dimensions { actionType } }
      s${i}: r2StorageAdaptiveGroups(limit: 1, filter: { datetime_geq: $recent, datetime_leq: $end, bucketName: ${quote(bucket)} }, orderBy: [datetime_DESC]) { max { payloadSize } }`,
    )
    .join("\n");
  const account = await gql(ctx, fields);
  if (!account) return null;
  let classA = 0;
  let classB = 0;
  let bytes = 0;
  buckets.forEach((_, i) => {
    for (const row of rows(account[`o${i}`])) {
      const kind = actionClass(row.dimensions?.actionType);
      if (kind === "a") classA += num(row.sum?.requests);
      if (kind === "b") classB += num(row.sum?.requests);
    }
    bytes += num(rows(account[`s${i}`])[0]?.max?.payloadSize);
  });
  return [
    check("r2.classA", "R2 Class A ops", classA, FREE_LIMITS.r2ClassAMonth, "count", "month"),
    check("r2.classB", "R2 Class B ops", classB, FREE_LIMITS.r2ClassBMonth, "count", "month"),
    check("r2.storage", "R2 storage", bytes, FREE_LIMITS.r2StorageBytes, "bytes", "total"),
  ];
}

type NamespaceRow = { id?: string; class?: string; name?: string; script?: string; use_sqlite?: boolean };

async function objectChecks(ctx: Ctx, classes: string[], scripts: string[], blockers: string[]): Promise<FreeTierCheck[] | null> {
  const listed: NamespaceRow[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const body = await cfGet<{ result?: NamespaceRow[] }>(ctx.token, `/accounts/${ctx.accountId}/workers/durable_objects/namespaces?per_page=100&page=${page}`);
    const batch = Array.isArray(body.result) ? body.result : [];
    listed.push(...batch);
    if (batch.length < 100) break;
  }
  const owned = listed.filter((row) => row.id && (classes.includes(row.class ?? "") || classes.includes(row.name ?? "")) && scripts.includes(row.script ?? ""));
  for (const row of owned) if (row.use_sqlite === false) blockers.push(`Durable Object ${row.class ?? row.name} uses the key-value backend (Paid only)`);
  if (owned.length === 0) return null;
  const ids = owned.map((row) => row.id as string);
  const account = await gql(
    ctx,
    ids
      .map(
        (id, i) => `r${i}: durableObjectsInvocationsAdaptiveGroups(limit: 10000, filter: { datetimeHour_geq: $day, datetimeHour_leq: $end, namespaceId: ${quote(id)} }) { sum { requests } }
        p${i}: durableObjectsPeriodicGroups(limit: 10000, filter: { datetimeHour_geq: $day, datetimeHour_leq: $end, namespaceId: ${quote(id)} }) { sum { duration } }`,
      )
      .join("\n"),
  );
  if (!account) return null;
  const requests = ids.reduce((sum, _, i) => sum + total(account[`r${i}`], "requests"), 0);
  const duration = ids.reduce((sum, _, i) => sum + total(account[`p${i}`], "duration"), 0);
  return [
    check("do.requests", "Durable Object requests", requests, FREE_LIMITS.doRequestsDay, "count", "day"),
    check("do.duration", "Durable Object duration", duration, FREE_LIMITS.doDurationGbSecondsDay, "gb-s", "day"),
  ];
}

type QueueRow = { queue_id?: string; queue_name?: string };

async function queueChecks(ctx: Ctx, names: string[]): Promise<FreeTierCheck[] | null> {
  const listed: QueueRow[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const body = await cfGet<{ result?: QueueRow[] }>(ctx.token, `/accounts/${ctx.accountId}/queues?per_page=100&page=${page}`);
    const batch = Array.isArray(body.result) ? body.result : [];
    listed.push(...batch);
    if (batch.length < 100) break;
  }
  const ids = listed.filter((row) => row.queue_id && (names.includes(row.queue_name ?? "") || names.includes(row.queue_id))).map((row) => row.queue_id as string);
  if (ids.length === 0) return null;
  const account = await gql(
    ctx,
    ids
      .map((id, i) => `q${i}: queueMessageOperationsAdaptiveGroups(limit: 10000, filter: { datetimeHour_geq: $day, datetimeHour_leq: $end, queueId: ${quote(id)} }) { sum { billableOperations } }`)
      .join("\n"),
  );
  if (!account) return null;
  const ops = ids.reduce((sum, _, i) => sum + total(account[`q${i}`], "billableOperations"), 0);
  return [check("queues.ops", "Queue operations", ops, FREE_LIMITS.queueOpsDay, "count", "day")];
}

async function aiChecks(ctx: Ctx): Promise<FreeTierCheck[] | null> {
  const account = await gql(ctx, `ai: aiInferenceAdaptiveGroups(limit: 1000, filter: { datetimeHour_geq: $day, datetimeHour_leq: $end }) { sum { totalNeurons } }`);
  if (!account) return null;
  return [check("ai.neurons", "Workers AI neurons", total(account.ai, "totalNeurons"), FREE_LIMITS.aiNeuronsDay, "count", "day")];
}

async function browserChecks(ctx: Ctx): Promise<FreeTierCheck[] | null> {
  const account = await gql(ctx, `time: browserRenderingBrowserTimeUsageAdaptiveGroups(limit: 1000, filter: { datetime_geq: $day, datetime_leq: $end }) { sum { totalSessionDurationMs } }`);
  if (!account) return null;
  return [check("browser.time", "Browser time", total(account.time, "totalSessionDurationMs"), FREE_LIMITS.browserMsDay, "ms", "day")];
}

export type ProvisionGateInput = {
  /** Binding type of the resource to create, matched against PAID_ONLY_BINDING_TYPES. */
  bindingType: string;
};

export type ProvisionGateResult = { allowed: true } | { allowed: false; reason: string };

/**
 * The free-tier verdict for creating one resource through MCP (no InfraDocument exists for MCP Projects).
 * Paid-only kinds are refused. Count and storage limits are not checked here: Cloudflare refuses a create past them itself.
 */
export function provisionGate(input: ProvisionGateInput): ProvisionGateResult {
  if (PAID_ONLY_BINDING_TYPES.has(input.bindingType)) return { allowed: false, reason: `Would leave Workers Free: ${input.bindingType.replace(/_/g, " ")} (Paid only)` };
  return { allowed: true };
}
