import { accountCall } from "../cf-account.ts";
import { cfStatus } from "../cf.ts";
import type { Env } from "../env.ts";
import { bucketName, jurisdictionOf, metricsBucketName, type R2Jurisdiction } from "../r2.ts";
import { dataError, openBound } from "./helpers.ts";

const HOURS = 24;
const JURISDICTIONS: R2Jurisdiction[] = ["default", "eu", "fedramp", "fedramp-high", "us"];
const CLASS_A = new Set([
  "listbuckets",
  "putbucket",
  "listobjects",
  "putobject",
  "copyobject",
  "completemultipartupload",
  "createmultipartupload",
  "lifecyclestoragetiertransition",
  "listmultipartuploads",
  "uploadpart",
  "uploadpartcopy",
  "listparts",
  "putbucketencryption",
  "putbucketcors",
  "putbucketlifecycleconfiguration",
]);
const CLASS_B = new Set([
  "headbucket",
  "headobject",
  "getobject",
  "usagesummary",
  "getbucketencryption",
  "getbucketlocation",
  "getbucketcors",
  "getbucketlifecycleconfiguration",
]);
const CLASS_FREE = new Set(["deleteobject", "deletebucket", "abortmultipartupload"]);

export type R2Health = {
  name: string;
  id: string;
  createdAt: string | null;
  location: string | null;
  jurisdiction: string | null;
  storageClass: string | null;
  objectCount: number | null;
  payloadSize: number | null;
  accountSizeBytes: number | null;
  ops24h: { classA: number[]; classB: number[]; errors: number[] } | null;
  errors24h: { total: number; user: number; internal: number } | null;
  month: { classA: number | null; classB: number | null } | null;
  publicDev: { enabled: boolean; domain: string | null } | null;
};

type BucketRow = {
  name?: string;
  creation_date?: string;
  location?: string;
  jurisdiction?: string;
  storage_class?: string;
};

type GqlRow = {
  sum?: { requests?: number };
  max?: { objectCount?: number; payloadSize?: number };
  dimensions?: {
    datetimeHour?: string;
    datetime?: string;
    actionType?: string;
    actionStatus?: string;
    bucketName?: string;
  };
};

type GqlBody = {
  errors?: unknown[];
  data?: {
    viewer?: {
      accounts?: {
        hourly?: GqlRow[];
        month?: GqlRow[];
        storage?: GqlRow[];
        accountStorage?: GqlRow[];
      }[];
    };
  };
};

export function r2BucketId(value: unknown): string | null {
  if (typeof value !== "string" || value.includes("/") || value.includes("?")) return null;
  return bucketName(value);
}

export function actionClass(value: unknown): "a" | "b" | "free" | null {
  const next = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!next) return null;
  if (CLASS_A.has(next)) return "a";
  if (CLASS_B.has(next)) return "b";
  if (CLASS_FREE.has(next)) return "free";
  return null;
}

export function errorKind(value: unknown): "user" | "internal" | null {
  if (typeof value !== "string" || !value) return null;
  const next = value.trim().toLowerCase().replace(/[_-]/g, "");
  if (next === "usererror") return "user";
  if (next === "internalerror") return "internal";
  return null;
}

export function hourBars(points: { hour: string; value: number }[], end: Date): number[] {
  const bars = Array(HOURS).fill(0) as number[];
  const endHour = Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate(), end.getUTCHours());
  for (const point of points) {
    const ms = Date.parse(point.hour);
    if (Number.isNaN(ms)) continue;
    const at = new Date(ms);
    const index = HOURS - 1 - Math.floor((endHour - Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate(), at.getUTCHours())) / 3_600_000);
    if (index < 0 || index >= HOURS) continue;
    bars[index] += Number.isFinite(point.value) ? point.value : 0;
  }
  return bars;
}

export async function route(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const action = typeof body.action === "string" ? body.action : request.method === "GET" ? "health" : "";
  const id = r2BucketId(body.id) ?? r2BucketId(new URL(request.url).searchParams.get("id"));
  if (!action || !id) return Response.json({ error: "invalid_input" }, { status: 400 });
  const open = await openBound(request, env, "r2_bucket", id);
  if (open instanceof Response) return open;
  try {
    if (action === "health") return Response.json(await readHealth(open.token, open.accountId, open.resource));
    if (action === "managed") {
      const enabled = body.enabled === true ? true : body.enabled === false ? false : null;
      if (enabled == null) return Response.json({ error: "invalid_input" }, { status: 400 });
      const bucket = await readBucket(open.token, open.accountId, open.resource);
      const result = await r2Json<{ domain?: string; enabled?: boolean }>(
        open.token,
        "PUT",
        `/accounts/${open.accountId}/r2/buckets/${encodeURIComponent(id)}/domains/managed`,
        bucket.jurisdiction,
        { enabled },
        "r2_write_unauthorized",
      );
      return Response.json({
        enabled: result?.enabled === true,
        domain: typeof result?.domain === "string" && result.domain ? result.domain : null,
      });
    }
    return Response.json({ error: "invalid_input" }, { status: 400 });
  } catch (error) {
    return dataError(error, action === "health" ? "r2_unauthorized" : "r2_write_unauthorized");
  }
}

async function readHealth(token: string, accountId: string, resource: { id: string; name: string }): Promise<R2Health> {
  const bucket = await readBucket(token, accountId, resource);
  const metricsName = metricsBucketName(bucket.jurisdiction, bucket.name);
  const [managed, metrics] = await Promise.all([
    readManaged(token, accountId, bucket.name, bucket.jurisdiction).catch(() => null),
    readMetrics(token, accountId, metricsName),
  ]);
  return {
    name: bucket.name || resource.name,
    id: resource.id,
    createdAt: isoOrNull(bucket.createdAt),
    location: bucket.location,
    jurisdiction: bucket.jurisdiction === "default" ? null : bucket.jurisdiction,
    storageClass: bucket.storageClass,
    objectCount: metrics.objectCount,
    payloadSize: metrics.payloadSize,
    accountSizeBytes: metrics.accountSizeBytes,
    ops24h: metrics.ops24h,
    errors24h: metrics.errors24h,
    month: metrics.month,
    publicDev: managed,
  };
}

async function readBucket(
  token: string,
  accountId: string,
  resource: { id: string; name: string },
): Promise<{ name: string; createdAt: string | null; location: string | null; jurisdiction: R2Jurisdiction; storageClass: string | null }> {
  const path = `/accounts/${accountId}/r2/buckets/${encodeURIComponent(resource.id)}`;
  for (const jurisdiction of JURISDICTIONS) {
    let row: BucketRow | null = null;
    try {
      row = await r2Json<BucketRow>(token, "GET", path, jurisdiction, undefined, "r2_unauthorized", jurisdiction !== "default");
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "not_found") throw error;
    }
    if (!row) continue;
    const name = typeof row.name === "string" && row.name ? row.name : resource.name;
    return {
      name,
      createdAt: isoOrNull(row.creation_date),
      location: text(row.location),
      jurisdiction: jurisdictionOf(row.jurisdiction ?? "") ?? jurisdiction,
      storageClass: text(row.storage_class),
    };
  }
  throw new Error("not_found");
}

async function readManaged(
  token: string,
  accountId: string,
  name: string,
  jurisdiction: R2Jurisdiction,
): Promise<{ enabled: boolean; domain: string | null } | null> {
  const row = await r2Json<{ domain?: string; enabled?: boolean }>(
    token,
    "GET",
    `/accounts/${accountId}/r2/buckets/${encodeURIComponent(name)}/domains/managed`,
    jurisdiction,
    undefined,
    "r2_unauthorized",
    true,
  );
  if (!row) return null;
  return {
    enabled: row.enabled === true,
    domain: typeof row.domain === "string" && row.domain ? row.domain : null,
  };
}

async function readMetrics(token: string, accountId: string, bucket: string): Promise<{
  objectCount: number | null;
  payloadSize: number | null;
  accountSizeBytes: number | null;
  ops24h: R2Health["ops24h"];
  errors24h: R2Health["errors24h"];
  month: R2Health["month"];
}> {
  const empty = { objectCount: null, payloadSize: null, accountSizeBytes: null, ops24h: null, errors24h: null, month: null };
  const end = new Date();
  const start = new Date(end.getTime() - HOURS * 3_600_000);
  const monthStart = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1));
  const variables = {
    account: accountId,
    start: start.toISOString(),
    end: end.toISOString(),
    monthStart: monthStart.toISOString(),
    bucket,
  };
  const query = `query R2Health($account: string!, $start: Time!, $end: Time!, $monthStart: Time!, $bucket: string!) {
    viewer { accounts(filter: { accountTag: $account }) {
      hourly: r2OperationsAdaptiveGroups(limit: 10000, filter: { datetime_geq: $start, datetime_leq: $end, bucketName: $bucket }) {
        sum { requests }
        dimensions { datetimeHour actionType actionStatus }
      }
      month: r2OperationsAdaptiveGroups(limit: 10000, filter: { datetime_geq: $monthStart, datetime_leq: $end, bucketName: $bucket }) {
        sum { requests }
        dimensions { actionType }
      }
      storage: r2StorageAdaptiveGroups(limit: 1000, filter: { datetime_geq: $start, datetime_leq: $end, bucketName: $bucket }, orderBy: [datetime_DESC]) {
        max { objectCount payloadSize }
        dimensions { datetime }
      }
      accountStorage: r2StorageAdaptiveGroups(limit: 1000, filter: { datetime_geq: $start, datetime_leq: $end }, orderBy: [datetime_DESC]) {
        max { payloadSize }
        dimensions { bucketName datetime }
      }
    } }
  }`;
  const fallback = `query R2HealthDatetime($account: string!, $start: Time!, $end: Time!, $monthStart: Time!, $bucket: string!) {
    viewer { accounts(filter: { accountTag: $account }) {
      hourly: r2OperationsAdaptiveGroups(limit: 10000, filter: { datetime_geq: $start, datetime_leq: $end, bucketName: $bucket }) {
        sum { requests }
        dimensions { datetime actionType actionStatus }
      }
      month: r2OperationsAdaptiveGroups(limit: 10000, filter: { datetime_geq: $monthStart, datetime_leq: $end, bucketName: $bucket }) {
        sum { requests }
        dimensions { actionType }
      }
      storage: r2StorageAdaptiveGroups(limit: 1000, filter: { datetime_geq: $start, datetime_leq: $end, bucketName: $bucket }, orderBy: [datetime_DESC]) {
        max { objectCount payloadSize }
        dimensions { datetime }
      }
      accountStorage: r2StorageAdaptiveGroups(limit: 1000, filter: { datetime_geq: $start, datetime_leq: $end }, orderBy: [datetime_DESC]) {
        max { payloadSize }
        dimensions { bucketName datetime }
      }
    } }
  }`;
  const first = await cfStatus<GqlBody>(token, "POST", "/graphql", JSON.stringify({ query, variables }));
  const response =
    first.status === 200 && !first.body?.errors
      ? first
      : await cfStatus<GqlBody>(token, "POST", "/graphql", JSON.stringify({ query: fallback, variables }));
  const account = response.body?.data?.viewer?.accounts?.[0];
  if (response.status !== 200 || response.body?.errors || !account) return empty;
  const hourly = asRows(account.hourly);
  const monthRows = asRows(account.month);
  const storage = asRows(account.storage);
  const accountStorage = asRows(account.accountStorage);
  const classA = hourBars(
    hourly
      .filter((row) => actionClass(row.dimensions?.actionType) === "a" && errorKind(row.dimensions?.actionStatus) == null)
      .map((row) => ({ hour: hourOf(row), value: num(row.sum?.requests) })),
    end,
  );
  const classB = hourBars(
    hourly
      .filter((row) => actionClass(row.dimensions?.actionType) === "b" && errorKind(row.dimensions?.actionStatus) == null)
      .map((row) => ({ hour: hourOf(row), value: num(row.sum?.requests) })),
    end,
  );
  const errors = hourBars(
    hourly.filter((row) => errorKind(row.dimensions?.actionStatus) != null).map((row) => ({ hour: hourOf(row), value: num(row.sum?.requests) })),
    end,
  );
  let user = 0;
  let internal = 0;
  for (const row of hourly) {
    const kind = errorKind(row.dimensions?.actionStatus);
    if (kind === "user") user += num(row.sum?.requests);
    if (kind === "internal") internal += num(row.sum?.requests);
  }
  const monthA = sumClass(monthRows, "a");
  const monthB = sumClass(monthRows, "b");
  const latest = storage[0];
  const seen = new Set<string>();
  let accountBytes: number | null = null;
  for (const row of accountStorage) {
    const name = row.dimensions?.bucketName;
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const size = finiteOrNull(row.max?.payloadSize);
    if (size == null) continue;
    accountBytes = (accountBytes ?? 0) + size;
  }
  return {
    objectCount: finiteOrNull(latest?.max?.objectCount),
    payloadSize: finiteOrNull(latest?.max?.payloadSize),
    accountSizeBytes: accountBytes,
    ops24h: { classA, classB, errors },
    errors24h: { total: user + internal, user, internal },
    month: { classA: monthA, classB: monthB },
  };
}

async function r2Json<T>(
  token: string,
  method: string,
  path: string,
  jurisdiction: R2Jurisdiction,
  body: unknown,
  denied: string,
  optional = false,
): Promise<T | null> {
  const response = await accountCall(
    token,
    method,
    path,
    body === undefined ? undefined : JSON.stringify(body),
    body === undefined ? undefined : "application/json",
    { "cf-r2-jurisdiction": jurisdiction },
  );
  const parsed = (await response.json().catch(() => null)) as (T & { success?: boolean; result?: T }) | null;
  if (response.status === 401 || (response.status === 403 && !optional)) throw new Error(denied);
  if (response.status === 404 && optional) return null;
  if (!response.ok || parsed?.success === false) {
    if (optional) return null;
    if (response.status === 404) throw new Error("not_found");
    throw new Error("cloudflare_request_failed");
  }
  if (parsed && "result" in parsed) return (parsed.result as T) ?? null;
  return parsed;
}

function hourOf(row: GqlRow): string {
  return row.dimensions?.datetimeHour || row.dimensions?.datetime || "";
}

function sumClass(rows: GqlRow[], kind: "a" | "b"): number | null {
  if (rows.length === 0) return 0;
  return rows.reduce((sum, row) => sum + (actionClass(row.dimensions?.actionType) === kind ? num(row.sum?.requests) : 0), 0);
}

function asRows(value: GqlRow[] | undefined): GqlRow[] {
  return Array.isArray(value) ? value : [];
}

function num(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function finiteOrNull(value: number | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isoOrNull(value: unknown): string | null {
  return typeof value === "string" && value && !Number.isNaN(Date.parse(value)) ? value : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}
