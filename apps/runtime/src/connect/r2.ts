import { accountCall } from "./cf-account.ts";
import { cfStatus } from "./cf.ts";

const PAGE = 100;
const CATALOG_PAGES = 5;
const CATALOG_MS = 60_000;
const KEY_BYTES = 1024;
const JURISDICTIONS = ["default", "eu", "fedramp", "fedramp-high", "us"] as const;

export type R2Jurisdiction = (typeof JURISDICTIONS)[number];

export type R2BucketRow = {
  name: string;
  jurisdiction: R2Jurisdiction;
  location: string | null;
  storageClass: string | null;
  created: string | null;
  objectCount: number | null;
  payloadSize: number | null;
  requests24h: number | null;
  bytesDownload: number | null;
  bytesUpload: number | null;
  access: "Custom domain" | "r2.dev URL" | "Private" | null;
  publicHost: string | null;
};

export type R2ObjectRow = {
  key: string;
  size: number | null;
  etag: string | null;
  lastModified: string | null;
  contentType: string | null;
  cacheControl: string | null;
  cacheExpiry: string | null;
  contentDisposition: string | null;
  contentEncoding: string | null;
  contentLanguage: string | null;
  storageClass: string | null;
  ssec: boolean;
  customMetadata: Record<string, string>;
};

export type R2List = {
  bucket: string;
  jurisdiction: R2Jurisdiction;
  prefix: string;
  folders: string[];
  objects: R2ObjectRow[];
  cursor: string | null;
  truncated: boolean;
};

type ListedBucket = {
  name?: string;
  jurisdiction?: string;
  location?: string;
  storage_class?: string;
  creation_date?: string;
};

type ListedObject = {
  key?: string;
  size?: number;
  etag?: string;
  last_modified?: string;
  storage_class?: string;
  ssec?: boolean;
  custom_metadata?: Record<string, unknown>;
  http_metadata?: Record<string, unknown>;
};

const catalogCache = new Map<string, { at: number; buckets: R2BucketRow[] }>();

export function bucketName(value: string): string | null {
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(value)) return null;
  if (value.includes("..")) return null;
  return value;
}

export function objectKey(value: string): string | null {
  if (!value || value.length > 2048) return null;
  if (value.includes("\0") || value.includes("\\") || value.includes("?") || value.includes("#")) return null;
  if (new TextEncoder().encode(value).byteLength > KEY_BYTES) return null;
  return value;
}

export function jurisdictionOf(value: string): R2Jurisdiction | null {
  return (JURISDICTIONS as readonly string[]).includes(value) ? (value as R2Jurisdiction) : null;
}

export function encodedObjectPath(accountId: string, bucket: string, key: string): string {
  const encodedKey = key.split("/").map((part) => encodeURIComponent(part)).join("/");
  return `/accounts/${encodeURIComponent(accountId)}/r2/buckets/${encodeURIComponent(bucket)}/objects/${encodedKey}`;
}

export function parentPrefix(prefix: string): string | null {
  if (!prefix) return null;
  const trimmed = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
  const slash = trimmed.lastIndexOf("/");
  return slash === -1 ? "" : trimmed.slice(0, slash + 1);
}

export function metricsBucketName(jurisdiction: string, name: string): string {
  return !jurisdiction || jurisdiction === "default" ? name : `${jurisdiction}_${name}`;
}

export function accessLabel(customEnabled: boolean, managedEnabled: boolean): R2BucketRow["access"] {
  if (customEnabled) return "Custom domain";
  if (managedEnabled) return "r2.dev URL";
  return "Private";
}

export function publicObjectUrl(host: string | null, key: string): string | null {
  if (!host || !/^[a-z0-9.-]+$/i.test(host) || host.includes("..")) return null;
  const path = key.split("/").map((part) => encodeURIComponent(part)).join("/");
  return `https://${host}/${path}`;
}

export async function readR2Catalog(token: string, accountId: string): Promise<{ buckets: R2BucketRow[]; metrics: "ok" | "unavailable" }> {
  const buckets = await listBuckets(token, accountId);
  const metrics = await readMetrics(token, accountId).catch(() => null);
  const rows = buckets.map((bucket) => applyMetrics(bucket, metrics));
  catalogCache.set(accountId, { at: Date.now(), buckets: rows });
  return { buckets: rows, metrics: metrics ? "ok" : "unavailable" };
}

export async function readR2Bucket(token: string, accountId: string, name: string, jurisdiction: string): Promise<R2BucketRow> {
  const bucket = await resolveBucket(token, accountId, name, jurisdiction);
  const [domains, managed] = await Promise.all([
    listDomains(token, accountId, bucket).catch(() => []),
    readManaged(token, accountId, bucket).catch(() => null),
  ]);
  const custom = domains.find((domain) => domain.enabled);
  const host = custom?.domain ?? (managed?.enabled ? managed.domain : null);
  const metrics = await readMetrics(token, accountId).catch(() => null);
  return applyMetrics(
    {
      ...bucket,
      access: accessLabel(Boolean(custom), Boolean(managed?.enabled)),
      publicHost: host,
    },
    metrics,
  );
}

export async function readR2Objects(token: string, accountId: string, body: Record<string, unknown>): Promise<R2List> {
  const name = bucketName(String(body.bucket ?? ""));
  if (!name) throw new Error("invalid_input");
  const prefix = typeof body.prefix === "string" && body.prefix ? objectKey(body.prefix) : "";
  if (prefix === null) throw new Error("invalid_input");
  const cursor = typeof body.cursor === "string" ? body.cursor : "";
  if (cursor.length > 2048) throw new Error("invalid_input");
  const bucket = await resolveBucket(token, accountId, name, typeof body.jurisdiction === "string" ? body.jurisdiction : "");
  const params = new URLSearchParams({ delimiter: "/", per_page: String(PAGE) });
  if (prefix) params.set("prefix", prefix);
  if (cursor) params.set("cursor", cursor);
  const listed = await r2Json<{ result?: ListedObject[]; result_info?: { cursor?: string; delimited?: string[]; is_truncated?: boolean } }>(
    token,
    "GET",
    `/accounts/${encodeURIComponent(accountId)}/r2/buckets/${encodeURIComponent(name)}/objects?${params}`,
    bucket.jurisdiction,
    Boolean(cursor),
  );
  const objects = (listed?.result ?? []).flatMap((item) => {
    const key = typeof item.key === "string" ? objectKey(item.key) : null;
    return key ? [toObject(item, key)] : [];
  });
  const folders = (listed?.result_info?.delimited ?? []).filter((item) => typeof item === "string" && item.startsWith(prefix) && item.endsWith("/"));
  const next = listed?.result_info?.cursor || null;
  return {
    bucket: name,
    jurisdiction: bucket.jurisdiction,
    prefix,
    folders,
    objects,
    cursor: next,
    truncated: Boolean(listed?.result_info?.is_truncated && next),
  };
}

export async function readR2ObjectResponse(token: string, accountId: string, params: URLSearchParams, headers: Headers): Promise<Response> {
  const name = bucketName(params.get("bucket") ?? "");
  const key = objectKey(params.get("key") ?? "");
  if (!name || !key) throw new Error("invalid_input");
  const bucket = await resolveBucket(token, accountId, name, params.get("jurisdiction") ?? "");
  const extra = new Headers({ "cf-r2-jurisdiction": bucket.jurisdiction });
  const range = headers.get("range");
  if (range && /^bytes=\d*-\d*$/.test(range)) extra.set("range", range);
  const response = await accountCall(token, "GET", encodedObjectPath(accountId, name, key), undefined, undefined, extra, AbortSignal.timeout(120_000));
  if (response.status === 401 || response.status === 403) throw new Error("r2_unauthorized");
  if (response.status === 404) throw new Error("not_found");
  if (!response.ok && response.status !== 206 && response.status !== 304) throw new Error("cloudflare_request_failed");
  return proxyObject(response, key, params.get("download") === "1");
}

async function resolveBucket(token: string, accountId: string, name: string, requested: string): Promise<R2BucketRow> {
  const rows = await cachedBuckets(token, accountId);
  const wanted = requested ? jurisdictionOf(requested) : null;
  if (requested && !wanted) throw new Error("invalid_input");
  const matches = rows.filter((row) => row.name === name && (!wanted || row.jurisdiction === wanted));
  if (matches.length === 0) throw new Error("not_found");
  return matches.find((row) => row.jurisdiction === "default") ?? matches[0]!;
}

async function cachedBuckets(token: string, accountId: string): Promise<R2BucketRow[]> {
  const hit = catalogCache.get(accountId);
  if (hit && Date.now() - hit.at < CATALOG_MS) return hit.buckets;
  const listed = await listBuckets(token, accountId);
  catalogCache.set(accountId, { at: Date.now(), buckets: listed });
  return listed;
}

async function listBuckets(token: string, accountId: string): Promise<R2BucketRow[]> {
  const rows: R2BucketRow[] = [];
  const seen = new Set<string>();
  for (const jurisdiction of JURISDICTIONS) {
    let cursor = "";
    for (let page = 0; page < CATALOG_PAGES; page += 1) {
      const params = new URLSearchParams({ per_page: "1000" });
      if (cursor) params.set("cursor", cursor);
      const listed = await r2Json<{ result?: { buckets?: ListedBucket[] }; result_info?: { cursor?: string } }>(
        token,
        "GET",
        `/accounts/${encodeURIComponent(accountId)}/r2/buckets?${params}`,
        jurisdiction,
        false,
        jurisdiction !== "default",
      );
      if (!listed) break;
      for (const item of listed.result?.buckets ?? []) {
        const name = typeof item.name === "string" ? bucketName(item.name) : null;
        if (!name) continue;
        const key = `${jurisdiction}:${name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        rows.push({
          name,
          jurisdiction,
          location: text(item.location),
          storageClass: text(item.storage_class),
          created: text(item.creation_date),
          objectCount: null,
          payloadSize: null,
          requests24h: null,
          bytesDownload: null,
          bytesUpload: null,
          access: null,
          publicHost: null,
        });
      }
      cursor = listed.result_info?.cursor || "";
      if (!cursor) break;
    }
  }
  return rows;
}

async function listDomains(token: string, accountId: string, bucket: R2BucketRow): Promise<{ domain: string; enabled: boolean }[]> {
  const listed = await r2Json<{ result?: { domains?: { domain?: string; enabled?: boolean }[] } }>(
    token,
    "GET",
    `/accounts/${encodeURIComponent(accountId)}/r2/buckets/${encodeURIComponent(bucket.name)}/domains/custom`,
    bucket.jurisdiction,
  );
  return (listed?.result?.domains ?? []).flatMap((item) => (typeof item.domain === "string" ? [{ domain: item.domain, enabled: item.enabled === true }] : []));
}

async function readManaged(token: string, accountId: string, bucket: R2BucketRow): Promise<{ domain: string; enabled: boolean } | null> {
  const listed = await r2Json<{ result?: { domain?: string; enabled?: boolean } }>(
    token,
    "GET",
    `/accounts/${encodeURIComponent(accountId)}/r2/buckets/${encodeURIComponent(bucket.name)}/domains/managed`,
    bucket.jurisdiction,
  );
  const domain = listed?.result?.domain;
  if (!domain) return null;
  return { domain, enabled: listed?.result?.enabled === true };
}

type MetricRow = { bucketName?: string; objectCount?: number; payloadSize?: number; requests?: number; bytesDownload?: number; bytesUpload?: number; datetime?: string };

async function readMetrics(token: string, accountId: string): Promise<Map<string, MetricRow> | null> {
  const start = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const query = `query R2($account: string!, $start: Time!) { viewer { accounts(filter: { accountTag: $account }) {
    storage: r2StorageAdaptiveGroups(limit: 1000, filter: { datetime_geq: $start }, orderBy: [datetime_DESC]) { max { objectCount payloadSize } dimensions { bucketName datetime } }
    ops: r2OperationsAdaptiveGroups(limit: 1000, filter: { datetime_geq: $start }) { sum { requests } dimensions { bucketName } }
    bandwidth: r2BandwidthUsageAdaptiveGroups(limit: 1000, filter: { datetime_geq: $start }) { sum { bytesDownload bytesUpload } dimensions { bucketName } }
  } } }`;
  const response = await cfStatus<{ data?: { viewer?: { accounts?: Record<string, unknown>[] } }; errors?: unknown[] }>(
    token,
    "POST",
    "/graphql",
    JSON.stringify({ query, variables: { account: accountId, start } }),
  );
  const account = response.body?.data?.viewer?.accounts?.[0];
  if (response.status !== 200 || response.body?.errors || !account) return null;
  const metrics = new Map<string, MetricRow>();
  for (const item of asRows(account.storage)) {
    const name = item.dimensions?.bucketName;
    if (!name || metrics.has(name)) continue;
    metrics.set(name, {
      bucketName: name,
      objectCount: numberOrNull(item.max?.objectCount) ?? undefined,
      payloadSize: numberOrNull(item.max?.payloadSize) ?? undefined,
      datetime: item.dimensions?.datetime,
    });
  }
  for (const item of asRows(account.ops)) {
    const name = item.dimensions?.bucketName;
    if (!name) continue;
    const current = metrics.get(name) ?? { bucketName: name };
    current.requests = (current.requests ?? 0) + (numberOrNull(item.sum?.requests) ?? 0);
    metrics.set(name, current);
  }
  for (const item of asRows(account.bandwidth)) {
    const name = item.dimensions?.bucketName;
    if (!name) continue;
    const current = metrics.get(name) ?? { bucketName: name };
    current.bytesDownload = (current.bytesDownload ?? 0) + (numberOrNull(item.sum?.bytesDownload) ?? 0);
    current.bytesUpload = (current.bytesUpload ?? 0) + (numberOrNull(item.sum?.bytesUpload) ?? 0);
    metrics.set(name, current);
  }
  return metrics;
}

function applyMetrics(bucket: R2BucketRow, metrics: Map<string, MetricRow> | null): R2BucketRow {
  const row = metrics?.get(metricsBucketName(bucket.jurisdiction, bucket.name));
  if (!row) return bucket;
  return {
    ...bucket,
    objectCount: row.objectCount ?? bucket.objectCount,
    payloadSize: row.payloadSize ?? bucket.payloadSize,
    requests24h: row.requests ?? bucket.requests24h,
    bytesDownload: row.bytesDownload ?? bucket.bytesDownload,
    bytesUpload: row.bytesUpload ?? bucket.bytesUpload,
  };
}

function asRows(value: unknown): { dimensions?: { bucketName?: string; datetime?: string }; max?: Record<string, unknown>; sum?: Record<string, unknown> }[] {
  return Array.isArray(value) ? value.filter((item) => item && typeof item === "object") : [];
}

async function r2Json<T>(token: string, method: string, path: string, jurisdiction: R2Jurisdiction, cursor = false, optional = false): Promise<T | null> {
  const response = await accountCall(token, method, path, undefined, undefined, { "cf-r2-jurisdiction": jurisdiction });
  const parsed = (await response.json().catch(() => null)) as (T & { success?: boolean }) | null;
  if (response.status === 401 || (response.status === 403 && !optional)) throw new Error("r2_unauthorized");
  if (!response.ok || parsed?.success === false) {
    if (optional) return null;
    if (cursor && response.status === 400) throw new Error("cursor_expired");
    throw new Error("cloudflare_request_failed");
  }
  return parsed;
}

function toObject(item: ListedObject, key: string): R2ObjectRow {
  const http = item.http_metadata ?? {};
  return {
    key,
    size: numberOrNull(item.size),
    etag: text(item.etag),
    lastModified: text(item.last_modified),
    contentType: text(http.contentType),
    cacheControl: text(http.cacheControl),
    cacheExpiry: text(http.cacheExpiry),
    contentDisposition: text(http.contentDisposition),
    contentEncoding: text(http.contentEncoding),
    contentLanguage: text(http.contentLanguage),
    storageClass: text(item.storage_class),
    ssec: item.ssec === true,
    customMetadata: metadata(item.custom_metadata),
  };
}

function proxyObject(response: Response, key: string, download: boolean): Response {
  const headers = new Headers();
  for (const name of ["content-type", "content-encoding", "content-length", "content-range", "accept-ranges", "etag", "last-modified"]) {
    const value = response.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (!headers.has("content-type")) headers.set("content-type", "application/octet-stream");
  headers.set("cache-control", "private, no-store");
  headers.set("x-content-type-options", "nosniff");
  headers.set("content-security-policy", "default-src 'none'; sandbox");
  headers.set("content-disposition", `${download ? "attachment" : "inline"}; filename="${fileName(key)}"`);
  return new Response(response.body, { status: response.status, headers });
}

function fileName(key: string): string {
  const base = key.split("/").pop() || "object";
  return base.replace(/[\r\n"\\]/g, "_").slice(0, 180) || "object";
}

function metadata(value: Record<string, unknown> | undefined): Record<string, string> {
  const next: Record<string, string> = {};
  if (!value) return next;
  for (const [key, item] of Object.entries(value).slice(0, 20)) {
    if (typeof item === "string") next[key.slice(0, 64)] = item.slice(0, 256);
  }
  return next;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
