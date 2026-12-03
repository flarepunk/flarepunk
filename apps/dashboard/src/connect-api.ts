import type { Branch, RepoCandidate, RepoLatestCommit, RepoLink, RepoReadme, RepoSync } from "./screens/code/model.ts";
import type { Health, Kind, OverviewModel, Route, Worker, WorkerSettings, ZeroTrust, ZoneRules } from "./screens/overview/model.ts";
import { isFreeTierEligible } from "./screens/overview/free-tier.ts";
import type { ActivityPage, CloudProject } from "./live/types.ts";

export type ConnectStatus = {
  status: "disconnected" | "connected" | "pending";
  /** The session's cf_connection_id is set, so `/activity` can serve it. */
  linked?: boolean;
  /** The agent's Cloudflare sign-in needs renewing from Claude or Cursor. Missing means false. */
  agent_reconnect?: boolean;
  accountId?: string | null;
  /** The Cloudflare account's display name. Null when Cloudflare did not return one. */
  accountName?: string | null;
  /** Some zone on the account (not the account's name). */
  zoneName?: string | null;
  scriptName?: string | null;
  email?: string | null;
  /** The session's active cloud Organization. Null or missing until known. */
  org?: OrgRef | null;
};

export type OrgRef = { id: string; name: string; role: "owner" | "member" };

export function cloudflareName(connection: ConnectStatus | null | undefined): string {
  return connection?.email?.trim() || "";
}

export function shortAccountId(id: string | null | undefined): string {
  const value = (id ?? "").trim();
  if (value.length <= 12) return value;
  return `${value.slice(0, 5)}...${value.slice(-5)}`;
}

/**
 * Cloudflare names personal accounts "<email>'s Account" with the first letter capitalized ("Alex@example.com's Account").
 * Put the email back in its own casing; any other name is shown as-is.
 */
export function accountName(name: string | null | undefined, email: string | null | undefined): string {
  const value = name?.trim() || "";
  const address = email?.trim() || "";
  if (address && value.toLowerCase().startsWith(address.toLowerCase())) return address + value.slice(address.length);
  return value;
}

/** "Mark's Account · 1a2b3...9z8y7", the short id alone, or "" when neither is known. */
export function accountLabel(status: Pick<ConnectStatus, "accountId" | "accountName" | "email"> | null | undefined): string {
  const name = accountName(status?.accountName, status?.email);
  const id = shortAccountId(status?.accountId);
  if (name && id) return `${name} · ${id}`;
  return name || id;
}

export type WorkerChoice = { name: string; modifiedOn: string | null; previewOnly?: boolean };

type ScanBinding = { type: string; variable: string; resourceId: string; resourceName: string };

type Scan = {
  partial?: boolean;
  primary?: string;
  previewOnly?: boolean;
  modifiedOn?: string | null;
  version?: string | null;
  deployedOn?: string | null;
  source?: string | null;
  urls?: { label: string; href: string; script?: string; env?: string; enabled?: boolean }[];
  routes?: { address: string; type: string; target: string; env?: string; enabled?: boolean; cdn?: string; zone?: string; zoneId?: string; zoneName?: string; ssl?: string; https?: string; minTls?: string; waf?: string; bots?: string }[];
  workers?: { script: string; bindings: ScanBinding[]; crons?: string[]; handlers?: string[] | null; settings?: WorkerSettings; health?: Health; healthDetail?: string }[];
  zeroTrust?: ZeroTrust;
  database?: {
    id: string;
    name: string;
    script: string;
    fileSize: number | null;
    jurisdiction: string | null;
    region: string | null;
  } | null;
  databases?: {
    id: string;
    name: string;
    script: string;
    fileSize: number | null;
    jurisdiction: string | null;
    region: string | null;
  }[];
  error?: string;
};

const catalog: Record<string, { kind: Kind; noun: string }> = {
  ai: { kind: "ai", noun: "Workers AI" },
  ai_gateway: { kind: "gateway", noun: "AI Gateway" },
  ai_search: { kind: "search", noun: "AI Search" },
  ai_search_namespace: { kind: "search", noun: "AI Search namespace" },
  messaging: { kind: "messaging", noun: "Messaging namespace" },
  analytics_engine: { kind: "analytics", noun: "Analytics Engine dataset" },
  artifacts: { kind: "artifacts", noun: "Artifacts namespace" },
  assets: { kind: "assets", noun: "Assets" },
  browser: { kind: "browser", noun: "Browser Run" },
  d1: { kind: "d1", noun: "D1 database" },
  data_blob: { kind: "blob", noun: "Data module" },
  dispatch_namespace: { kind: "dispatch", noun: "Dispatch namespace" },
  durable_object_namespace: { kind: "object", noun: "Durable Object" },
  hyperdrive: { kind: "hyperdrive", noun: "Hyperdrive connection" },
  inherit: { kind: "inherit", noun: "Inherited binding" },
  images: { kind: "images", noun: "Images" },
  json: { kind: "json", noun: "JSON variable" },
  kv_namespace: { kind: "kv", noun: "KV namespace" },
  media: { kind: "media", noun: "Media" },
  mtls_certificate: { kind: "certificate", noun: "mTLS certificate" },
  plain_text: { kind: "variable", noun: "Variable" },
  pipelines: { kind: "pipeline", noun: "Pipeline" },
  k2: { kind: "stream", noun: "K2 stream" },
  queue: { kind: "queue", noun: "Queue" },
  ratelimit: { kind: "limit", noun: "Rate limit" },
  r2_bucket: { kind: "r2", noun: "R2 bucket" },
  secret_text: { kind: "secret", noun: "Secret" },
  secret_key: { kind: "secret", noun: "Secret key" },
  secrets_store_secret: { kind: "store", noun: "Secrets Store secret" },
  send_email: { kind: "email", noun: "Email" },
  service: { kind: "service", noun: "Service" },
  service_namespace: { kind: "service", noun: "Service" },
  text_blob: { kind: "blob", noun: "Text module" },
  vectorize: { kind: "vector", noun: "Vectorize index" },
  version_metadata: { kind: "version", noun: "Version metadata" },
  flagship: { kind: "flag", noun: "Flagship app" },
  workflow: { kind: "workflow", noun: "Workflow" },
  wasm_module: { kind: "wasm", noun: "Wasm module" },
  vpc_service: { kind: "vpc", noun: "VPC service" },
  vpc_network: { kind: "vpc", noun: "VPC network" },
};

export function connectLogin(cloudOrigin: string): string {
  return `${origin(cloudOrigin)}/cloud/v1/connect/login`;
}

export async function connectStatus(cloudOrigin: string, signal?: AbortSignal): Promise<ConnectStatus> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/status`, { credentials: "include", signal });
  const data = (await response.json().catch(() => ({}))) as ConnectStatus & { error?: string };
  if (!response.ok) throw new Error(data.error || "connection_status_failed");
  return {
    status: data.status ?? "disconnected",
    linked: typeof data.linked === "boolean" ? data.linked : undefined,
    agent_reconnect: data.agent_reconnect === true,
    accountId: data.accountId,
    accountName: data.accountName ?? null,
    zoneName: data.zoneName,
    scriptName: data.scriptName,
    email: data.email,
    org: data.org ?? null,
  };
}

export type OrgSummary = OrgRef & { personal: boolean; active: boolean };
export type OrgMember = { account_id: string; email: string; role: "owner" | "member"; joined_at: number | string };
export type OrgInvite = { id: string; email: string; created_at: number | string; expires_at: number | string };
export type OrgMembers = { members: OrgMember[]; invites?: OrgInvite[] };
export type InviteCreated = { id: string; email: string; expires_at: number | string; link: string };
export type InvitePeek = { org_name: string; email_masked: string };

/** Accepting an invite failed. `emailMasked` is set for 403 `invite_email_mismatch`. */
export class InviteAcceptError extends Error {
  readonly emailMasked: string;
  constructor(code: string, emailMasked: string) {
    super(code);
    this.name = "InviteAcceptError";
    this.emailMasked = emailMasked;
  }
}

export async function connectOrgs(cloudOrigin: string, signal?: AbortSignal): Promise<OrgSummary[]> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/orgs`, { credentials: "include", signal });
  const data = (await response.json().catch(() => ({}))) as OrgSummary[] | { error?: string };
  if (!response.ok || !Array.isArray(data)) throw new Error((!Array.isArray(data) && data.error) || "orgs_failed");
  return data;
}

export async function connectSetActiveOrg(cloudOrigin: string, orgId: string): Promise<void> {
  await postJson(cloudOrigin, "/cloud/v1/connect/orgs/active", { org_id: orgId });
}

export async function connectOrgMembers(cloudOrigin: string, signal?: AbortSignal): Promise<OrgMembers> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/org/members`, { credentials: "include", signal });
  const data = (await response.json().catch(() => ({}))) as Partial<OrgMembers> & { error?: string };
  if (!response.ok) throw new Error(data.error || "members_failed");
  return { members: data.members ?? [], invites: data.invites };
}

export async function connectInviteCreate(cloudOrigin: string, email: string): Promise<InviteCreated> {
  return postJson<InviteCreated>(cloudOrigin, "/cloud/v1/connect/org/invites", { email });
}

export async function connectInviteRevoke(cloudOrigin: string, id: string): Promise<void> {
  await postJson(cloudOrigin, "/cloud/v1/connect/org/invites/revoke", { id });
}

export async function connectInvitePeek(cloudOrigin: string, token: string, signal?: AbortSignal): Promise<InvitePeek> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/invites/peek?t=${encodeURIComponent(token)}`, { credentials: "include", signal });
  const data = (await response.json().catch(() => ({}))) as Partial<InvitePeek> & { error?: string };
  if (!response.ok || typeof data.org_name !== "string") throw new Error(data.error || "invite_invalid");
  return { org_name: data.org_name, email_masked: data.email_masked ?? "" };
}

export async function connectInviteAccept(cloudOrigin: string, token: string): Promise<{ org_id: string; org_name: string }> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/invites/accept`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
  const data = (await response.json().catch(() => ({}))) as { org_id?: string; org_name?: string; error?: string; email_masked?: string };
  if (!response.ok || !data.org_id) throw new InviteAcceptError(data.error || "request_failed", data.email_masked ?? "");
  return { org_id: data.org_id, org_name: data.org_name ?? "" };
}

export async function connectMemberRemove(cloudOrigin: string, accountId: string): Promise<void> {
  await postJson(cloudOrigin, "/cloud/v1/connect/org/members/remove", { account_id: accountId });
}

export async function connectOrgLeave(cloudOrigin: string): Promise<void> {
  await postJson(cloudOrigin, "/cloud/v1/connect/org/leave", {});
}

export async function connectOrgRename(cloudOrigin: string, name: string): Promise<string> {
  const data = await postJson<{ name?: string }>(cloudOrigin, "/cloud/v1/connect/org/rename", { name });
  return data.name ?? name;
}

export type WorkerCatalog = { workers: WorkerChoice[]; subdomain: string | null };

export async function connectWorkerCatalog(cloudOrigin: string, signal?: AbortSignal): Promise<WorkerCatalog> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/workers`, { credentials: "include", signal });
  const data = (await response.json().catch(() => ({}))) as { workers?: WorkerChoice[]; subdomain?: string | null; error?: string };
  if (!response.ok) throw new Error(data.error || "worker_list_failed");
  const subdomain = typeof data.subdomain === "string" && data.subdomain.trim() ? data.subdomain.trim() : null;
  return { workers: data.workers ?? [], subdomain };
}

export async function connectWorkers(cloudOrigin: string, signal?: AbortSignal): Promise<WorkerChoice[]> {
  return (await connectWorkerCatalog(cloudOrigin, signal)).workers;
}

export type ServiceId =
  | "d1"
  | "kv"
  | "r2"
  | "durable_objects"
  | "hyperdrive"
  | "analytics_engine"
  | "queues"
  | "workflows"
  | "pipelines"
  | "workers_ai"
  | "ai_gateway"
  | "vectorize"
  | "browser"
  | "email"
  | "images";

export type CreateServiceInput = {
  type: ServiceId;
  name: string;
  workers: string[];
  previewName?: string | null;
  origin?: string;
  className?: string;
  destination?: string;
  workflowName?: string;
  pipeline?: string;
  dataset?: string;
  dimensions?: number;
  metric?: string;
};

export async function connectServiceCheck(
  cloudOrigin: string,
  type: ServiceId,
  name: string,
  signal?: AbortSignal,
): Promise<{ available: boolean }> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/services/check`, {
    method: "POST",
    credentials: "include",
    signal,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type, name }),
  });
  const data = (await response.json().catch(() => ({}))) as { available?: boolean; error?: string };
  if (!response.ok) throw new Error(data.error || "request_failed");
  return { available: data.available === true };
}

export async function connectCreateService(cloudOrigin: string, input: CreateServiceInput): Promise<{ binding: string; resourceId: string }> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/services`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: input.type,
      name: input.name,
      workers: input.workers,
      previewName: input.previewName || undefined,
      origin: input.origin,
      className: input.className,
      destination: input.destination,
      workflowName: input.workflowName,
      pipeline: input.pipeline,
      dataset: input.dataset,
      dimensions: input.dimensions,
      metric: input.metric,
    }),
  });
  const data = (await response.json().catch(() => ({}))) as { binding?: string; resourceId?: string; error?: string };
  if (!response.ok) throw new Error(data.error || "create_failed");
  return { binding: data.binding || "", resourceId: data.resourceId || input.name };
}

export type LaunchServiceId = "d1" | "r2" | "kv" | "queues" | "workers_ai";
export type LaunchedResource = { type: string; name: string; binding: string; resourceId: string };
export type CreatedWorker = { scriptName: string; compatibilityDate: string; resources: LaunchedResource[] };

export class LaunchError extends Error {
  readonly names: string[];
  constructor(code: string, names: string[] = []) {
    super(code);
    this.names = names;
  }
}

export async function connectCreateWorker(
  cloudOrigin: string,
  scriptName: string,
  services: LaunchServiceId[] = [],
  signal?: AbortSignal,
): Promise<CreatedWorker> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/worker/create`, {
    method: "POST",
    credentials: "include",
    signal,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(services.length ? { scriptName, services } : { scriptName }),
  });
  const data = (await response.json().catch(() => ({}))) as Partial<CreatedWorker> & { error?: string; leftover?: string[]; names?: string[] };
  if (!response.ok) {
    const names = Array.isArray(data.leftover) ? data.leftover : Array.isArray(data.names) ? data.names : [];
    throw new LaunchError(data.error || "worker_create_failed", names);
  }
  return {
    scriptName: data.scriptName || scriptName,
    compatibilityDate: data.compatibilityDate || "",
    resources: Array.isArray(data.resources) ? data.resources : [],
  };
}

export async function connectSelect(cloudOrigin: string, scriptName: string | null, signal?: AbortSignal): Promise<void> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/worker`, {
    method: "POST",
    credentials: "include",
    signal,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scriptName }),
  });
  const data = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new Error(data.error || "worker_select_failed");
}

export async function connectClearWorker(cloudOrigin: string): Promise<void> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/worker/clear`, { method: "POST", credentials: "include" });
  if (!response.ok) throw new Error("worker_clear_failed");
}

export async function connectDisconnect(cloudOrigin: string): Promise<void> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/disconnect`, { method: "POST", credentials: "include" });
  if (!response.ok) throw new Error("connection_disconnect_failed");
}

export type ScannedDatabase = { id: string; name: string; script: string };

export type DatabaseCatalogRow = {
  id: string;
  name: string;
  scripts: string[];
  fileSize: number | null;
  region: string | null;
  jurisdiction: string | null;
};

export type DatabaseActivityRow = {
  id: string;
  tables: number | null;
  reads: { total: number; bars: number[] } | null;
  fileSize: number | null;
  region: string | null;
  jurisdiction: string | null;
  meta: "ok" | "failed";
};

export type DatabaseFilterOp = "contains" | "equals" | "not_equals" | "starts_with" | "ends_with" | "gt" | "lt" | "gte" | "lte";

export type DatabaseFilter = { field: string; op: DatabaseFilterOp; value: string };

export type DatabaseQuery = {
  table?: string;
  page?: number;
  pageSize?: 25 | 50 | 100;
  sort?: { field: string; dir: "asc" | "desc" };
  q?: string;
  filters?: DatabaseFilter[];
};

export type DatabaseField = { name: string; type: "text" | "number" | "date"; json?: boolean };

export type DatabaseGrid = {
  database: ScannedDatabase;
  tables: string[];
  table: string | null;
  fields: DatabaseField[];
  rows: { rowid: number; cells: (string | number | null)[] }[];
  total: number;
  page: number;
  pageSize: number;
};

export type DatabaseUpdate = { rowid: number; cells: Record<string, string | null> };

export type DatabaseWrite = {
  table: string;
  updates?: DatabaseUpdate[];
  deletes?: number[];
};

export type DataService = "d1" | "kv" | "hyperdrive" | "vectorize";

const serviceBinding: Record<DataService, string> = {
  d1: "d1",
  kv: "kv_namespace",
  hyperdrive: "hyperdrive",
  vectorize: "vectorize",
};

export async function connectDataCatalog(cloudOrigin: string): Promise<Record<DataService, DatabaseCatalogRow[]>> {
  const data = await fetchScan(cloudOrigin);
  const groups: Record<DataService, Map<string, DatabaseCatalogRow>> = {
    d1: new Map(),
    kv: new Map(),
    hyperdrive: new Map(),
    vectorize: new Map(),
  };
  for (const worker of data.workers ?? []) {
    for (const binding of worker.bindings) {
      const kind = (Object.keys(serviceBinding) as DataService[]).find((key) => serviceBinding[key] === binding.type);
      if (!kind || !binding.resourceId) continue;
      const rows = groups[kind];
      const current = rows.get(binding.resourceId);
      if (!current) {
        rows.set(binding.resourceId, {
          id: binding.resourceId,
          name: binding.resourceName || binding.variable,
          scripts: worker.script ? [worker.script] : [],
          fileSize: null,
          region: null,
          jurisdiction: null,
        });
        continue;
      }
      if (worker.script && !current.scripts.includes(worker.script)) current.scripts.push(worker.script);
      if (binding.resourceName) current.name = binding.resourceName;
    }
  }
  const listed = data.databases?.length ? data.databases : data.database ? [data.database] : [];
  for (const meta of listed) {
    const matched = groups.d1.get(meta.id);
    if (!matched) continue;
    matched.fileSize = meta.fileSize;
    matched.region = meta.region;
    matched.jurisdiction = meta.jurisdiction;
    if (meta.name) matched.name = meta.name;
  }
  return {
    d1: [...groups.d1.values()],
    kv: [...groups.kv.values()],
    hyperdrive: [...groups.hyperdrive.values()],
    vectorize: [...groups.vectorize.values()],
  };
}

export async function connectDatabases(cloudOrigin: string): Promise<DatabaseCatalogRow[]> {
  return (await connectDataCatalog(cloudOrigin)).d1;
}

export type StorageBucket = {
  id: string;
  name: string;
  scripts: string[];
  jurisdiction: string | null;
  location: string | null;
  storageClass: string | null;
  created: string | null;
  objectCount: number | null;
  payloadSize: number | null;
  requests24h: number | null;
  bytesDownload: number | null;
  bytesUpload: number | null;
  access: string | null;
  publicHost: string | null;
};

export type StorageCatalog = {
  buckets: StorageBucket[];
  source: "account" | "unauthorized" | "bindings";
  metrics: "ok" | "unavailable";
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
  jurisdiction: string;
  prefix: string;
  folders: string[];
  objects: R2ObjectRow[];
  cursor: string | null;
  truncated: boolean;
};

export async function connectStorageBuckets(cloudOrigin: string): Promise<StorageCatalog> {
  const [scanResult, accountResult] = await Promise.allSettled([
    fetchScan(cloudOrigin),
    postJson<{ buckets?: Omit<StorageBucket, "id" | "scripts">[]; metrics?: "ok" | "unavailable" }>(cloudOrigin, "/cloud/v1/connect/r2/buckets", {}),
  ]);
  if (scanResult.status !== "fulfilled") throw scanResult.reason;
  const bound = bindingsFromScan(scanResult.value);
  if (accountResult.status === "fulfilled") {
    const listed = (accountResult.value.buckets ?? []).filter((bucket) => bound.has(bucket.name));
    return {
      source: "account",
      metrics: accountResult.value.metrics === "ok" ? "ok" : "unavailable",
      buckets: [
        ...listed.map((bucket) => ({
          ...emptyBucket(bucket.name),
          ...bucket,
          id: bucket.jurisdiction && bucket.jurisdiction !== "default" ? `${bucket.jurisdiction}:${bucket.name}` : bucket.name,
          scripts: bound.get(bucket.name) ?? [],
        })),
        ...[...bound.entries()].filter(([name]) => !listed.some((bucket) => bucket.name === name)).map(([name, scripts]) => ({ ...emptyBucket(name), scripts })),
      ],
    };
  }
  const code = accountResult.reason instanceof Error ? accountResult.reason.message : "";
  return {
    source: code === "r2_unauthorized" ? "unauthorized" : "bindings",
    metrics: "unavailable",
    buckets: [...bound.entries()].map(([name, scripts]) => ({ ...emptyBucket(name), scripts })),
  };
}

function bindingsFromScan(data: Scan): Map<string, string[]> {
  const rows = new Map<string, string[]>();
  const primary = data.primary || data.workers?.[0]?.script;
  for (const worker of data.workers ?? []) {
    if (primary && worker.script !== primary) continue;
    for (const binding of worker.bindings) {
      if (binding.type !== "r2_bucket" || !binding.resourceId) continue;
      const scripts = rows.get(binding.resourceId) ?? [];
      if (worker.script && !scripts.includes(worker.script)) scripts.push(worker.script);
      rows.set(binding.resourceId, scripts);
    }
  }
  return rows;
}

function emptyBucket(name: string): StorageBucket {
  return {
    id: name,
    name,
    scripts: [],
    jurisdiction: null,
    location: null,
    storageClass: null,
    created: null,
    objectCount: null,
    payloadSize: null,
    requests24h: null,
    bytesDownload: null,
    bytesUpload: null,
    access: null,
    publicHost: null,
  };
}

export async function connectR2Bucket(cloudOrigin: string, bucket: string, jurisdiction = ""): Promise<StorageBucket> {
  const params = new URLSearchParams({ bucket });
  if (jurisdiction) params.set("jurisdiction", jurisdiction);
  const row = await getJson<Omit<StorageBucket, "id" | "scripts">>(cloudOrigin, `/cloud/v1/connect/r2/bucket?${params}`);
  return { ...emptyBucket(row.name), ...row, id: row.name, scripts: [] };
}

export async function connectR2Objects(cloudOrigin: string, bucket: string, query: { prefix?: string; cursor?: string; jurisdiction?: string } = {}): Promise<R2List> {
  return postJson<R2List>(cloudOrigin, "/cloud/v1/connect/r2", { bucket, ...query });
}

export type AiBindingRow = {
  script: string;
  variable: string;
  requests24h: number | null;
  tokens24h: number | null;
  neurons24h: number | null;
  bars: number[] | null;
  topModel: string | null;
};

export type AiBindingCatalog = {
  source: "bindings" | "no_ai_binding";
  metrics: "ok" | "unavailable";
  bindings: AiBindingRow[];
};

export async function connectAiBindings(cloudOrigin: string): Promise<AiBindingCatalog> {
  const data = await getJson<Partial<AiBindingCatalog>>(cloudOrigin, "/cloud/v1/connect/ai");
  if (data.source !== "bindings" && data.source !== "no_ai_binding") {
    throw new Error("request_failed");
  }
  return {
    source: data.source,
    metrics: data.metrics === "ok" ? "ok" : "unavailable",
    bindings: (data.bindings ?? []).flatMap((row) => {
      const next = normalizeAiBinding(row);
      return next.script ? [next] : [];
    }),
  };
}

function normalizeAiBinding(row: Partial<AiBindingRow> | null | undefined): AiBindingRow {
  return {
    script: typeof row?.script === "string" ? row.script.trim() : "",
    variable: typeof row?.variable === "string" && row.variable.trim() ? row.variable.trim() : "AI",
    requests24h: finiteOrNull(row?.requests24h),
    tokens24h: finiteOrNull(row?.tokens24h),
    neurons24h: finiteOrNull(row?.neurons24h),
    bars: Array.isArray(row?.bars) ? row.bars.filter((item): item is number => typeof item === "number" && Number.isFinite(item)) : null,
    topModel: typeof row?.topModel === "string" ? row.topModel : null,
  };
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function r2ObjectHref(cloudOrigin: string, bucket: string, key: string, download = false, jurisdiction = ""): string {
  const url = new URL(`${origin(cloudOrigin)}/cloud/v1/connect/r2/object`);
  url.searchParams.set("bucket", bucket);
  url.searchParams.set("key", key);
  if (jurisdiction && jurisdiction !== "default") url.searchParams.set("jurisdiction", jurisdiction);
  if (download) url.searchParams.set("download", "1");
  return url.toString();
}

export async function connectDatabaseActivity(cloudOrigin: string, signal?: AbortSignal): Promise<DatabaseActivityRow[]> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/databases/activity`, { credentials: "include", signal });
  const data = (await response.json().catch(() => ({}))) as { rows?: DatabaseActivityRow[]; error?: string };
  if (!response.ok) throw new Error(data.error || "activity_failed");
  return data.rows ?? [];
}

export async function connectDatabaseView(cloudOrigin: string, id: string, query: DatabaseQuery = {}): Promise<DatabaseGrid> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/database`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, ...query }),
  });
  const data = (await response.json().catch(() => ({}))) as DatabaseGrid & { error?: string };
  if (!response.ok) throw new Error(data.error || "request_failed");
  return {
    ...data,
    total: data.total ?? data.rows.length,
    page: data.page ?? query.page ?? 1,
    pageSize: data.pageSize ?? query.pageSize ?? 50,
  };
}

export type KvValueState = "text" | "binary" | "truncated" | "missing";

export type KvGrid = {
  namespace: { id: string; name: string };
  rows: { key: string; value: string | null; valueState: KvValueState; bytes: number | null; expiration: number | null; metadata: string | null }[];
  cursor: string | null;
  complete: boolean;
  prefix: string;
};

export type VectorGrid = {
  index: { id: string; name: string };
  rows: { id: string; dimensions: number | null; metadata: string | null }[];
  cursor: string | null;
  total: number | null;
  cursorExpires: string | null;
};

export async function connectKvView(cloudOrigin: string, id: string, query: { prefix?: string; cursor?: string } = {}): Promise<KvGrid> {
  return postJson<KvGrid>(cloudOrigin, "/cloud/v1/connect/kv", { id, ...query });
}

export async function connectKvUpdate(cloudOrigin: string, id: string, write: { updates?: { key: string; value: string }[]; deletes?: string[] }): Promise<void> {
  await postJson(cloudOrigin, "/cloud/v1/connect/kv/update", { id, ...write });
}

export async function connectVectorView(cloudOrigin: string, id: string, cursor = ""): Promise<VectorGrid> {
  return postJson<VectorGrid>(cloudOrigin, "/cloud/v1/connect/vectorize", { id, cursor });
}

async function getJson<T>(cloudOrigin: string, path: string): Promise<T> {
  const response = await fetch(`${origin(cloudOrigin)}${path}`, { credentials: "include" });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error || "request_failed");
  return data;
}

async function postJson<T>(cloudOrigin: string, path: string, body: unknown): Promise<T> {
  const response = await fetch(`${origin(cloudOrigin)}${path}`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error || "request_failed");
  return data;
}

export async function connectDatabaseUpdate(cloudOrigin: string, id: string, write: DatabaseWrite): Promise<void> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/database/update`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, ...write }),
  });
  const data = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new Error(data.error || "request_failed");
}

async function fetchScan(cloudOrigin: string, signal?: AbortSignal, fresh = false): Promise<Scan> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/architecture${fresh ? "?fresh=1" : ""}`, { credentials: "include", signal });
  const data = (await response.json().catch(() => ({}))) as Scan;
  if (!response.ok) throw new Error(data.error || "scan_failed");
  return data;
}

export async function connectArchitecture(cloudOrigin: string, signal?: AbortSignal, fresh = false): Promise<OverviewModel> {
  return mapScan(await fetchScan(cloudOrigin, signal, fresh));
}

/** Failed activity request; `status` is the HTTP status, `code` the cloud `error` field. 401 means the stream must stop. */
export class ActivityRequestError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string) {
    super(code);
    this.name = "ActivityRequestError";
    this.status = status;
    this.code = code;
  }
}

export async function connectActivity(
  cloudOrigin: string,
  query: { since: number; limit?: number; project?: string },
  signal?: AbortSignal,
): Promise<ActivityPage> {
  const params = new URLSearchParams({ since: String(query.since) });
  if (query.limit) params.set("limit", String(query.limit));
  if (query.project) params.set("project", query.project);
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/activity?${params}`, { credentials: "include", signal });
  const data = (await response.json().catch(() => ({}))) as Partial<ActivityPage> & { error?: string };
  if (!response.ok) throw new ActivityRequestError(response.status, data.error || "activity_failed");
  if (!Array.isArray(data.events) || typeof data.next_since !== "number" || typeof data.latest_seq !== "number") {
    throw new ActivityRequestError(response.status, "activity_failed");
  }
  return { events: data.events, next_since: data.next_since, latest_seq: data.latest_seq, has_more: data.has_more === true };
}

export function connectLiveUrl(cloudOrigin: string, since: number): string {
  return `${origin(cloudOrigin).replace(/^http/i, "ws")}/cloud/v1/connect/live?since=${since}`;
}

export async function connectCloudProjects(cloudOrigin: string, signal?: AbortSignal): Promise<CloudProject[]> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/projects`, { credentials: "include", signal });
  const data = (await response.json().catch(() => ({}))) as { projects?: CloudProject[]; error?: string };
  if (!response.ok) throw new Error(data.error || "request_failed");
  return Array.isArray(data.projects) ? data.projects : [];
}

export type CloudProjectWrite = { id: string; name: string; mode: string; primary_script: string | null };

/** Creates a Project in the session's Organization (hosted Projects, the same ones the hosted MCP sees). */
export async function connectCreateProject(cloudOrigin: string, input: { name: string; primary_script?: string | null }): Promise<CloudProjectWrite> {
  return (await postJson<{ project: CloudProjectWrite }>(cloudOrigin, "/cloud/v1/connect/projects/create", input)).project;
}

/** Renames a Project or sets/clears its primary Worker (`primary_script: null` clears it). */
export async function connectUpdateProject(cloudOrigin: string, input: { id: string; name?: string; primary_script?: string | null }): Promise<CloudProjectWrite> {
  return (await postJson<{ project: CloudProjectWrite }>(cloudOrigin, "/cloud/v1/connect/projects/update", input)).project;
}

/** Removes a Project from Flarepunk. Nothing in Cloudflare is deleted. */
export async function connectDeleteProject(cloudOrigin: string, id: string): Promise<void> {
  await postJson<{ ok: boolean }>(cloudOrigin, "/cloud/v1/connect/projects/delete", { id });
}

export type DefaultBotZone = {
  zoneId: string;
  paidBot: boolean;
  fightMode: "on" | "off" | "unknown";
};

export type CanonicalHost = {
  zoneId: string;
  state: "On" | "Off" | "Unavailable";
  sourceHost: string;
  targetHost: string;
  missing: string[];
  dnsKnown: boolean;
};

export type WafHost = {
  zoneId: string;
  state: "On" | "Off" | "Unavailable";
};

export type DefaultBots = {
  reconnect: boolean;
  zones: DefaultBotZone[];
  canonical?: CanonicalHost[];
  canonicalReconnect?: boolean;
  waf?: WafHost[];
  wafReconnect?: boolean;
};

export type EdgeDefaultWrite = {
  ok: true;
  zoneId: string;
  zoneName: string;
  https?: "On" | "Off";
  bots?: "On" | "Off";
  paidBot?: boolean;
  canonical?: "On" | "Off";
  sourceHost?: string;
  targetHost?: string;
  waf?: "On" | "Off";
};

export type ArchitectureLive = {
  source?: string | null;
  zeroTrust?: ZeroTrust;
  rules?: ZoneRules;
  defaults?: DefaultBots;
  health?: Record<string, { health: Health; healthDetail: string }>;
  siteStatus?: number | null;
};

export type WorkerPreview = {
  id: string;
  name: string;
  slug: string;
  updatedOn: string | null;
  url: string | null;
  source?: "preview" | "build";
};

export type PreviewList = {
  status: "ok" | "unavailable" | "reconnect";
  previews: WorkerPreview[];
  versionUrl?: { enabled: boolean; pattern: string | null };
};

export type PreviewBinding = {
  type: string;
  variable: string;
  resourceId: string;
  resourceName: string;
  note: string;
  productionTarget?: string | null;
};

export type PreviewDetail = {
  id: string;
  name: string;
  slug: string;
  url: string | null;
  deploymentUrl: string | null;
  deploymentId: string | null;
  deployedOn: string | null;
  source: string | null;
  siteStatus: number | null;
  health: { health: Health; healthDetail: string };
  bindings: PreviewBinding[];
};

function normalizeRules(rules: ZoneRules | undefined): ZoneRules | undefined {
  if (!rules) return undefined;
  return {
    reconnect: rules.reconnect === true,
    partial: rules.partial === true,
    rules: (rules.rules ?? []).map((rule) => ({
      name: rule.name || "Rule",
      phase: rule.phase || "Rule",
      summary: rule.summary || "Runs before the Worker",
      scope: rule.scope || "matches this zone",
      flarepunk: rule.flarepunk === true,
      id: typeof rule.id === "string" && rule.id ? rule.id : undefined,
      rulesetId: typeof rule.rulesetId === "string" && rule.rulesetId ? rule.rulesetId : undefined,
      zoneId: typeof rule.zoneId === "string" && rule.zoneId ? rule.zoneId : undefined,
      enabled: typeof rule.enabled === "boolean" ? rule.enabled : undefined,
      expression: typeof rule.expression === "string" ? rule.expression : undefined,
    })),
  };
}

export type WorkerMetrics = {
  status: "ok" | "unavailable";
  requests: number;
  errors: number;
  requestsPrior: number;
  cpuP50Ms: number | null;
  cpuP99Ms: number | null;
  requestBars: number[];
  errorBars: number[];
};

export type WorkerLogFact = { label: string; value: string };

export type WorkerLogEvent = {
  id: string;
  timestamp: number;
  level: string;
  message: string;
  outcome: string | null;
  method: string | null;
  path: string | null;
  status: number | null;
  cpuMs: number | null;
  eventType?: string | null;
  invocation?: boolean;
  facts?: WorkerLogFact[];
  detail?: string | null;
};

export type WorkerLogsPage = {
  status: "ok" | "reconnect" | "unavailable";
  events: WorkerLogEvent[];
  nextOffset: string | null;
  from: number;
  to: number;
};

export async function connectWorkerLogs(
  cloudOrigin: string,
  script: string,
  options: { q?: string; errors?: boolean; from?: number; to?: number; offset?: string; signal?: AbortSignal },
): Promise<WorkerLogsPage> {
  const params = new URLSearchParams({ script });
  if (options.q) params.set("q", options.q);
  if (options.errors) params.set("errors", "1");
  if (options.from) params.set("from", String(options.from));
  if (options.to) params.set("to", String(options.to));
  if (options.offset) params.set("offset", options.offset);
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/workers/logs?${params}`, {
    credentials: "include",
    signal: options.signal,
  });
  const data = (await response.json().catch(() => ({}))) as WorkerLogsPage & { error?: string };
  if (response.status === 401 || data.error === "not_connected" || data.status === "reconnect") {
    return { status: "reconnect", events: [], nextOffset: null, from: options.from ?? 0, to: options.to ?? 0 };
  }
  if (!response.ok) throw new Error(data.error || "logs_failed");
  return {
    status: data.status === "ok" ? "ok" : "unavailable",
    events: Array.isArray(data.events) ? data.events.filter((row) => row && typeof row.id === "string") : [],
    nextOffset: data.nextOffset || null,
    from: Number(data.from) || 0,
    to: Number(data.to) || 0,
  };
}

export function connectWorkerLogsLiveUrl(cloudOrigin: string, script: string, options: { q?: string; errors?: boolean } = {}): string {
  const params = new URLSearchParams({ script });
  if (options.q) params.set("q", options.q);
  if (options.errors) params.set("errors", "1");
  return `${origin(cloudOrigin).replace(/^http/i, "ws")}/cloud/v1/connect/workers/logs/live?${params}`;
}

export type WorkerConfigWrite =
  | { script: string; op: "variable.put"; name: string; value: string }
  | { script: string; op: "variable.delete"; name: string }
  | { script: string; op: "secret.put"; name: string; value: string }
  | { script: string; op: "secret.delete"; name: string }
  | { script: string; op: "cron.set"; crons: string[] }
  | { script: string; op: "logs"; enabled: boolean }
  | { script: string; op: "placement"; enabled: boolean }
  | { script: string; op: "nodejs"; enabled: boolean }
  | { script: string; op: "cpu"; cpuMs: number }
  | { script: string; op: "compat"; date: string }
  | { script: string; op: "ratelimit.set"; limits: { name: string; limit: number; period: number; namespaceId?: string }[] };

export async function connectWorkerVars(cloudOrigin: string, script: string, signal?: AbortSignal): Promise<{ name: string; value: string }[]> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/workers/config?script=${encodeURIComponent(script)}`, {
    credentials: "include",
    signal,
  });
  const data = (await response.json().catch(() => ({}))) as { vars?: { name?: string; value?: string }[]; error?: string };
  if (!response.ok) throw new Error(data.error || "unavailable");
  return (data.vars ?? [])
    .filter((row) => typeof row.name === "string" && row.name.trim())
    .map((row) => ({ name: row.name!.trim(), value: typeof row.value === "string" ? row.value : "" }));
}

export async function connectWorkerConfig(cloudOrigin: string, body: WorkerConfigWrite): Promise<void> {
  await postJson(cloudOrigin, "/cloud/v1/connect/workers/config", body);
}

export async function connectWorkerMetrics(cloudOrigin: string, script: string, signal?: AbortSignal): Promise<WorkerMetrics> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/workers/metrics?script=${encodeURIComponent(script)}`, {
    credentials: "include",
    signal,
  });
  const data = (await response.json().catch(() => ({}))) as WorkerMetrics & { error?: string };
  if (!response.ok) throw new Error(data.error || "metrics_failed");
  return {
    status: data.status === "ok" ? "ok" : "unavailable",
    requests: Number(data.requests) || 0,
    errors: Number(data.errors) || 0,
    requestsPrior: Number(data.requestsPrior) || 0,
    cpuP50Ms: finiteOrNull(data.cpuP50Ms),
    cpuP99Ms: finiteOrNull(data.cpuP99Ms),
    requestBars: Array.isArray(data.requestBars) ? data.requestBars.map((value) => Number(value) || 0) : [],
    errorBars: Array.isArray(data.errorBars) ? data.errorBars.map((value) => Number(value) || 0) : [],
  };
}

export type FreeTierCheck = {
  id: string;
  label: string;
  used: number;
  limit: number;
  unit: "count" | "bytes" | "ms" | "gb-s";
  window: "day" | "month" | "total";
  ok: boolean;
};

export type FreeTier = { eligible: boolean; blockers: string[]; checks: FreeTierCheck[]; unmeasured: string[] };

// Project-scoped usage vs Workers Free limits. null when the check could not run (badge stays hidden).
export async function connectFreeTier(cloudOrigin: string, signal?: AbortSignal): Promise<FreeTier | null> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/free-tier`, { credentials: "include", signal });
  const data = (await response.json().catch(() => ({}))) as Partial<FreeTier> & { status?: string };
  if (!response.ok || data.status !== "ok") return null;
  const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
  const checks = Array.isArray(data.checks)
    ? data.checks.filter((item): item is FreeTierCheck => Boolean(item) && typeof item.label === "string" && Number.isFinite(item.used) && Number.isFinite(item.limit))
    : [];
  return { eligible: data.eligible === true, blockers: strings(data.blockers), checks, unmeasured: strings(data.unmeasured) };
}

export async function connectArchitectureLive(cloudOrigin: string, signal?: AbortSignal): Promise<ArchitectureLive> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/architecture/live`, { credentials: "include", signal });
  const data = (await response.json().catch(() => ({}))) as ArchitectureLive & { error?: string };
  if (!response.ok) throw new Error(data.error || "live_failed");
  return {
    source: data.source,
    zeroTrust: data.zeroTrust,
    rules: normalizeRules(data.rules),
    defaults: normalizeDefaults(data.defaults),
    health: data.health,
    siteStatus: data.siteStatus,
  };
}

function normalizeDefaults(defaults: DefaultBots | undefined): DefaultBots | undefined {
  if (!defaults) return undefined;
  return {
    reconnect: defaults.reconnect === true,
    zones: (defaults.zones ?? []).map((zone) => ({
      zoneId: zone.zoneId,
      paidBot: zone.paidBot === true,
      fightMode: zone.fightMode === "on" || zone.fightMode === "off" ? zone.fightMode : "unknown",
    })),
    canonical: (defaults.canonical ?? []).map((zone) => ({
      zoneId: zone.zoneId,
      state: zone.state === "On" || zone.state === "Off" ? zone.state : "Unavailable",
      sourceHost: zone.sourceHost || "",
      targetHost: zone.targetHost || "",
      missing: (zone.missing ?? []).filter((host) => typeof host === "string" && host.length > 0),
      dnsKnown: zone.dnsKnown === true,
    })),
    canonicalReconnect: defaults.canonicalReconnect === true,
    waf: (defaults.waf ?? []).map((zone) => ({
      zoneId: zone.zoneId,
      state: zone.state === "On" || zone.state === "Off" ? zone.state : "Unavailable",
    })),
    wafReconnect: defaults.wafReconnect === true,
  };
}

export async function connectEdgeDefault(
  cloudOrigin: string,
  body: { zoneId: string; setting: "https" | "bot_fight" | "canonical" | "waf"; value: "on" | "off" },
): Promise<EdgeDefaultWrite> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/defaults`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await response.json().catch(() => ({}))) as EdgeDefaultWrite & { error?: string; paidBot?: boolean; https?: "On" | "Off"; bots?: "On" | "Off"; zoneId?: string; zoneName?: string; missing?: string[] };
  if (response.status === 403 && data.error === "reconnect") throw new Error("reconnect");
  if (response.status === 409 && data.error === "dns_missing") {
    const missing = (data.missing ?? []).filter((host) => typeof host === "string" && host.length > 0);
    throw new Error(missing.length > 0 ? `dns_missing:${missing.join(", ")}` : "dns_missing");
  }
  if (response.status === 409 && data.error === "paid_bot") {
    return { ok: true, zoneId: data.zoneId || body.zoneId, zoneName: data.zoneName || "", bots: "On", paidBot: true, https: data.https === "On" || data.https === "Off" ? data.https : undefined };
  }
  if (!response.ok || data.ok !== true) throw new Error(data.error || "write_failed");
  return data;
}

export type BuildCurrent = {
  status: "idle" | "running" | "reconnect" | "unavailable";
  source: "builds" | "preview" | null;
  branch: string | null;
  phase: string | null;
  updatedAt: string | null;
};

export type LatestBuild = {
  status: "ok" | "none" | "reconnect" | "unavailable";
  outcome: "success" | "fail" | "skipped" | "cancelled" | "terminated" | "running" | "queued" | null;
  durationMs: number | null;
  commit: string | null;
  commitMessage: string | null;
  author: string | null;
  trigger: string | null;
};

export async function connectLatestBuild(cloudOrigin: string, script: string, signal?: AbortSignal): Promise<LatestBuild> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/builds/latest?script=${encodeURIComponent(script)}`, {
    credentials: "include",
    signal,
  });
  const data = (await response.json().catch(() => ({}))) as Partial<LatestBuild> & { error?: string };
  if (response.status === 401 || data.status === "reconnect" || data.error === "not_connected") {
    return emptyLatest("reconnect");
  }
  if (!response.ok) return emptyLatest("unavailable");
  const status = data.status === "ok" || data.status === "none" || data.status === "unavailable" ? data.status : "unavailable";
  const outcome =
    data.outcome === "success" ||
    data.outcome === "fail" ||
    data.outcome === "skipped" ||
    data.outcome === "cancelled" ||
    data.outcome === "terminated" ||
    data.outcome === "running" ||
    data.outcome === "queued"
      ? data.outcome
      : null;
  return {
    status,
    outcome,
    durationMs: finiteOrNull(data.durationMs),
    commit: data.commit?.trim() || null,
    commitMessage: data.commitMessage?.trim() || null,
    author: data.author?.trim() || null,
    trigger: data.trigger?.trim() || null,
  };
}

function emptyLatest(status: "reconnect" | "unavailable"): LatestBuild {
  return { status, outcome: null, durationMs: null, commit: null, commitMessage: null, author: null, trigger: null };
}

export async function connectBuildCurrent(cloudOrigin: string, signal?: AbortSignal): Promise<BuildCurrent> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/builds/current`, { credentials: "include", signal });
  const data = (await response.json().catch(() => ({}))) as Partial<BuildCurrent> & { error?: string };
  if (response.status === 401 || data.status === "reconnect" || data.error === "not_connected") {
    return { status: "reconnect", source: null, branch: null, phase: null, updatedAt: null };
  }
  if (!response.ok || (data.status !== "idle" && data.status !== "running" && data.status !== "unavailable")) {
    return { status: "unavailable", source: null, branch: null, phase: null, updatedAt: null };
  }
  return {
    status: data.status,
    source: data.source === "builds" || data.source === "preview" ? data.source : null,
    branch: data.branch ?? null,
    phase: data.phase ?? null,
    updatedAt: data.updatedAt ?? null,
  };
}

export type DeploymentVersion = { versionId: string; percentage: number; url: string | null };

export type DeploymentRow = {
  id: string;
  createdOn: string | null;
  source: string | null;
  message: string | null;
  current: boolean;
  versions: DeploymentVersion[];
  url: string | null;
};

export type VersionUrls = { enabled: boolean; workersDev: boolean; pattern: string | null };

export type DeploymentsList = {
  status: "ok" | "unavailable" | "reconnect";
  lane: "worker" | "preview";
  deployments: DeploymentRow[];
  versionUrls: VersionUrls | null;
  canRollback: boolean;
};

export async function connectDeployments(cloudOrigin: string, preview?: string, signal?: AbortSignal): Promise<DeploymentsList> {
  const query = preview ? `?preview=${encodeURIComponent(preview)}` : "";
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/deployments${query}`, { credentials: "include", signal });
  const data = (await response.json().catch(() => ({}))) as DeploymentsList & { error?: string };
  if (response.status === 401 || data.status === "reconnect" || data.error === "reconnect" || data.error === "not_connected") {
    return { status: "reconnect", lane: preview ? "preview" : "worker", deployments: [], versionUrls: null, canRollback: false };
  }
  if (!response.ok) throw new Error(data.error || "deployments_failed");
  return {
    status: data.status === "ok" || data.status === "unavailable" ? data.status : "unavailable",
    lane: data.lane === "preview" ? "preview" : "worker",
    deployments: Array.isArray(data.deployments) ? data.deployments : [],
    versionUrls: data.versionUrls ?? null,
    canRollback: data.canRollback === true && data.lane !== "preview",
  };
}

export async function connectDeploymentRollback(cloudOrigin: string, versionId: string, message: string): Promise<void> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/deployments/rollback`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ versionId, message }),
  });
  const data = (await response.json().catch(() => ({}))) as { error?: string; detail?: string };
  if (!response.ok) throw new Error(data.detail || data.error || "rollback_failed");
}

export async function connectVersionUrls(cloudOrigin: string, enabled: boolean): Promise<VersionUrls> {
  const data = await postJson<{ versionUrls?: VersionUrls; error?: string; detail?: string }>(cloudOrigin, "/cloud/v1/connect/deployments/version-urls", { enabled });
  if (!data.versionUrls) throw new Error(data.detail || data.error || "version_urls_failed");
  return data.versionUrls;
}

export async function connectPreviews(cloudOrigin: string, signal?: AbortSignal): Promise<PreviewList> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/previews`, { credentials: "include", signal });
  const data = (await response.json().catch(() => ({}))) as PreviewList & { error?: string };
  if (!response.ok) throw new Error(data.error || "previews_failed");
  return {
    status: data.status || "unavailable",
    previews: (data.previews ?? []).map((row) => ({
      id: row.id,
      name: row.name,
      slug: row.slug,
      updatedOn: row.updatedOn ?? null,
      url: row.url ?? null,
      source: row.source === "build" || row.source === "preview" ? row.source : undefined,
    })),
    versionUrl: data.versionUrl ?? { enabled: false, pattern: null },
  };
}

export type EnvironmentRow = { scriptName: string; environmentName: string; isDefault: boolean };
export type EnvironmentList = { status: "ok" | "unavailable" | "reconnect"; environments: EnvironmentRow[] };

export async function connectEnvironments(cloudOrigin: string, signal?: AbortSignal): Promise<EnvironmentList> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/environments`, { credentials: "include", signal });
  const data = (await response.json().catch(() => ({}))) as EnvironmentList & { error?: string };
  if (!response.ok) throw new Error(data.error || "environments_failed");
  return { status: data.status ?? "unavailable", environments: data.environments ?? [] };
}

export type RepoImportSource = "github" | "empty";

export async function connectRepo(cloudOrigin: string, signal?: AbortSignal): Promise<RepoLink | null> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/repo`, { credentials: "include", signal });
  const data = (await response.json().catch(() => ({}))) as { repo?: RepoLink | null; error?: string };
  if (!response.ok) throw new Error(data.error || "request_failed");
  return data.repo ?? null;
}

// Flarepunk D1 row if present, else Cloudflare Builds git_repository (dashboard Settings > Builds).
export async function connectSourceRepo(cloudOrigin: string, signal?: AbortSignal): Promise<RepoLink | null> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/repo`, { credentials: "include", signal });
  const data = (await response.json().catch(() => ({}))) as { repo?: RepoLink | null; cloudflareRepo?: RepoLink | null; error?: string };
  if (!response.ok) throw new Error(data.error || "request_failed");
  return data.repo ?? data.cloudflareRepo ?? null;
}

export async function connectRepoCandidates(cloudOrigin: string, signal?: AbortSignal): Promise<{ status: "ok" | "unavailable" | "reconnect"; candidates: RepoCandidate[] }> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/repo/candidates`, { credentials: "include", signal });
  const data = (await response.json().catch(() => ({}))) as { status?: string; candidates?: RepoCandidate[]; error?: string };
  if (!response.ok) throw new Error(data.error || "request_failed");
  return { status: data.status === "ok" || data.status === "reconnect" ? data.status : "unavailable", candidates: data.candidates ?? [] };
}

export type AccountRepo = RepoCandidate & { worker: string | null };

export async function connectAccountRepos(
  cloudOrigin: string,
  signal?: AbortSignal,
): Promise<{ status: "ok" | "unavailable" | "reconnect"; repos: AccountRepo[] }> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/repos`, { credentials: "include", signal });
  const data = (await response.json().catch(() => ({}))) as { status?: string; repos?: AccountRepo[]; error?: string };
  if (!response.ok) throw new Error(data.error || "request_failed");
  const repos: AccountRepo[] = (data.repos ?? []).map((row) => ({
    provider: row.provider === "github" ? "github" : "artifacts",
    namespace: row.namespace ?? null,
    repoName: row.repoName,
    repoFullName: row.repoFullName,
    productionBranch: row.productionBranch || "main",
    worker: row.worker ?? null,
  }));
  return { status: data.status === "ok" || data.status === "reconnect" ? data.status : "unavailable", repos };
}

/** The server found no GitHub repository to import (409 `github_repo_unknown`). Nothing was saved. */
export class GithubRepoUnknownError extends Error {
  readonly repo: string;
  constructor(repo: string) {
    super("github_repo_unknown");
    this.name = "GithubRepoUnknownError";
    this.repo = repo;
  }
}

export async function connectRepoImport(cloudOrigin: string, body: { source: RepoImportSource; repoName?: string; repoFullName?: string; namespace?: string; productionBranch?: string; confirm?: true }): Promise<RepoLink> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/repo/import`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await response.json().catch(() => ({}))) as { repo?: RepoLink | string; error?: string };
  if (response.status === 409 && data.error === "github_repo_unknown") {
    throw new GithubRepoUnknownError(typeof data.repo === "string" ? data.repo : body.repoFullName ?? "");
  }
  if (!response.ok) throw new Error(data.error || "request_failed");
  if (!data.repo || typeof data.repo === "string") throw new Error("request_failed");
  return data.repo;
}

export async function connectRepoLink(cloudOrigin: string, body: Pick<RepoCandidate, "provider" | "namespace" | "repoName" | "repoFullName" | "productionBranch">): Promise<RepoLink> {
  const data = await postJson<{ repo?: RepoLink }>(cloudOrigin, "/cloud/v1/connect/repo/link", body);
  if (!data.repo) throw new Error("request_failed");
  return data.repo;
}

export async function connectRepoBuilds(cloudOrigin: string): Promise<RepoLink> {
  const data = await postJson<{ repo?: RepoLink }>(cloudOrigin, "/cloud/v1/connect/repo/builds", {});
  if (!data.repo) throw new Error("request_failed");
  return data.repo;
}

export async function connectRepoUnlink(cloudOrigin: string): Promise<void> {
  await postJson(cloudOrigin, "/cloud/v1/connect/repo/unlink", {});
}

export async function connectRepoBranches(
  cloudOrigin: string,
  signal?: AbortSignal,
): Promise<{ status: "ok" | "unavailable" | "reconnect"; branches: Branch[]; latestCommit: RepoLatestCommit | null; sync: RepoSync; workers: string[] }> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/repo/branches`, { credentials: "include", signal });
  const data = (await response.json().catch(() => ({}))) as {
    status?: string;
    branches?: Branch[];
    latestCommit?: RepoLatestCommit | null;
    sync?: RepoSync;
    workers?: string[];
    error?: string;
  };
  if (!response.ok) throw new Error(data.error || "request_failed");
  return {
    status: data.status === "ok" || data.status === "reconnect" ? data.status : "unavailable",
    branches: data.branches ?? [],
    latestCommit: data.latestCommit ?? null,
    sync: data.sync ?? { status: "unknown", detail: "" },
    workers: data.workers ?? [],
  };
}

export async function connectRepoPreview(
  cloudOrigin: string,
  name: string,
  body: { mode?: "default" | "isolated"; copyFromProduction?: boolean } = { mode: "default", copyFromProduction: false },
): Promise<{ ok: boolean; branch: string; url: string | null }> {
  return postJson(cloudOrigin, `/cloud/v1/connect/repo/branches/${encodeURIComponent(name)}/preview`, body);
}

export async function connectRepoReadme(cloudOrigin: string, signal?: AbortSignal): Promise<RepoReadme> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/repo/readme`, { credentials: "include", signal });
  const data = (await response.json().catch(() => ({}))) as RepoReadme & { error?: string };
  if (!response.ok) throw new Error(data.error || "request_failed");
  return {
    branch: data.branch || "main",
    updatedAt: data.updatedAt ?? null,
    updatedBy: data.updatedBy ?? null,
    markdown: data.markdown ?? "",
    editUrl: data.editUrl ?? null,
  };
}

export type PreviewStatus = { siteStatus: number | null; health: { health: Health; healthDetail: string } };

// Slow half of a preview read (public probe + error rate). Merged into PreviewDetail by the overview.
export async function connectPreviewStatus(cloudOrigin: string, name: string, signal?: AbortSignal): Promise<PreviewStatus | null> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/previews/status?name=${encodeURIComponent(name)}`, { credentials: "include", signal });
  const data = (await response.json().catch(() => ({}))) as { status?: string; siteStatus?: number | null; health?: PreviewStatus["health"] };
  if (!response.ok || data.status !== "ok" || !data.health) return null;
  return { siteStatus: typeof data.siteStatus === "number" ? data.siteStatus : null, health: data.health };
}

export async function connectPreview(cloudOrigin: string, name: string, signal?: AbortSignal): Promise<PreviewDetail> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/previews/read?name=${encodeURIComponent(name)}`, { credentials: "include", signal });
  const data = (await response.json().catch(() => ({}))) as { status?: string; preview?: PreviewDetail; error?: string };
  if (response.status === 404) throw new Error("not_found");
  if (!response.ok) throw new Error(data.error || "preview_failed");
  if (data.status === "reconnect") throw new Error("reconnect");
  if (!data.preview) throw new Error("preview_failed");
  return data.preview;
}

export function mapScan(scan: Scan): OverviewModel {
  const workers = scan.workers ?? [];
  const counts = new Map<string, number>();
  for (const worker of workers) {
    for (const binding of worker.bindings) {
      if (isVariable(binding.type) || isSecret(binding.type) || isWorkerBinding(binding.type) || isConfigBinding(binding.type)) continue;
      counts.set(binding.resourceId, (counts.get(binding.resourceId) ?? 0) + 1);
    }
  }
  const bindingCount = workers.reduce((sum, worker) => sum + worker.bindings.length, 0);
  const partial = scan.partial ? " Graph is partial." : "";
  const database = scan.database;
  const size = database?.fileSize ?? null;
  return {
    name: scan.primary || "Worker",
    description: `${workers.length} Workers, ${bindingCount} bindings.${partial}`,
    partial: scan.partial === true,
    previewOnly: scan.previewOnly === true,
    freeTierEligible: isFreeTierEligible(workers.flatMap((worker) => worker.bindings.map((binding) => binding.type))),
    urls: mainWorkerUrls(scan),
    facts: [
      { label: "Live version", value: scan.version ? scan.version.slice(0, 7) : "Unavailable" },
      { label: "Last deployed", value: scan.deployedOn ? scan.deployedOn.slice(0, 16).replace("T", " ") : "Unavailable" },
    ],
    metrics: [],
    workers: workers.map((worker, index) => ({
      name: worker.script,
      script: worker.script,
      summary: index === 0 ? "Primary Worker" : "Connected Worker",
      health: worker.health ?? "unknown",
      healthDetail: worker.healthDetail || "No error data",
      variables: worker.bindings.filter((binding) => isVariable(binding.type)).length,
      secrets: worker.bindings.filter((binding) => isSecret(binding.type)).length,
      vars: worker.bindings.filter((binding) => isVariable(binding.type)).map((binding) => ({ name: binding.variable, value: "" })),
      secretItems: worker.bindings.filter((binding) => isSecret(binding.type)).map((binding) => ({ name: binding.variable })),
      crons: (worker.crons ?? []).map((cron) => cron.trim()).filter(Boolean),
      handlers: Array.isArray(worker.handlers) ? worker.handlers : null,
      settings: mapWorkerSettings(worker.settings),
      links: worker.bindings.filter((binding) => isWorkerBinding(binding.type) && binding.resourceId).map((binding) => binding.resourceId),
      bindings: worker.bindings.filter((binding) => isWorkerBinding(binding.type)).map((binding) => ({
        variable: binding.variable,
        script: binding.resourceId || binding.resourceName || binding.variable,
      })),
      resources: worker.bindings.filter((binding) => isServiceBinding(binding.type)).map((binding) => {
        const known = catalog[binding.type];
        const kind = known?.kind ?? "generic";
        return {
          name: friendly(binding.resourceName || binding.variable),
          summary: known ? `${known.noun} bound as ${binding.variable}` : `Unknown binding (${binding.type}) bound as ${binding.variable}`,
          kind,
          detail: detailOf(binding),
          variable: binding.variable,
          shared: (counts.get(binding.resourceId) ?? 0) > 1,
          resourceId: binding.resourceId,
          bindingType: binding.type,
          resourceName: binding.resourceName,
        };
      }),
    })),
    routes: (scan.routes ?? []).map((route) => ({
      address: route.address,
      type: route.type,
      target: route.target,
      env: route.env || "Production",
      enabled: route.enabled !== false,
      cdn: route.cdn || "Unavailable",
      zone: route.zone || "Unavailable",
      zoneId: route.zoneId || "",
      zoneName: route.zoneName || "",
      ssl: route.ssl || "Unavailable",
      https: route.https || "Unavailable",
      minTls: route.minTls || "Unavailable",
      waf: route.waf || "Unavailable",
      bots: route.bots || "Unavailable",
    })),
    database: database
      ? {
          name: database.name,
          script: `${database.script} · D1`,
          size: size === null ? undefined : formatBytes(size),
          limit: size === null ? undefined : "of 10 GB",
          used: size === null ? undefined : size / (1024 * 1024),
          max: size === null ? undefined : 10 * 1024,
          facts: [
            database.jurisdiction ? { key: "Jurisdiction", value: database.jurisdiction } : null,
            database.region ? { key: "Region", value: database.region } : null,
          ].filter((fact): fact is { key: string; value: string } => Boolean(fact)),
        }
      : null,
  };
}

function isWorkerBinding(type: string): boolean {
  return type === "service" || type === "service_namespace";
}

function isServiceBinding(type: string): boolean {
  return !isVariable(type) && !isSecret(type) && !isWorkerBinding(type) && !isConfigBinding(type);
}

export function applyPreviewGraph(workers: Worker[], primary: string, detail: PreviewDetail): Worker[] {
  const current = workers.find((worker) => worker.script === primary);
  if (!current) return workers;
  const others = workers.filter((worker) => worker.script !== primary);
  const next = applyPreviewWorker(current, detail, others);
  const linked = new Set(next.links);
  const seen = new Set<string>([current.script]);
  const cards: Worker[] = [];
  for (const binding of detail.bindings) {
    if (!isWorkerBinding(binding.type) || !binding.resourceId || seen.has(binding.resourceId)) continue;
    seen.add(binding.resourceId);
    const known = workers.find((worker) => worker.script === binding.resourceId);
    if (known) cards.push(known);
  }
  const used = others.filter((worker) => linked.has(worker.script) && !seen.has(worker.script));
  return [next, ...cards, ...used];
}

export function productionRoutes(routes: Route[]): Route[] {
  return routes.filter((route) => route.env !== "Preview");
}

export function previewRoutes(map: OverviewModel, detail: PreviewDetail | null, list: PreviewList | null): Route[] {
  const rows: Route[] = [];
  const seen = new Set<string>();
  const target = detail?.name || map.name;

  function add(address: string, type: string, env: string, enabled: boolean, inherit?: Route) {
    const key = `${env}:${type}:${address}`;
    if (!address || seen.has(key)) return;
    seen.add(key);
    const workersDev = type === "Version URL" || env === "Version URL" || type === "workers.dev" || address.toLowerCase().endsWith(".workers.dev");
    rows.push({
      address,
      type,
      target: env === "Version URL" ? map.name : target,
      env,
      enabled,
      cdn: workersDev ? "Workers.dev" : inherit?.cdn ?? "Unavailable",
      zone: workersDev ? "Unavailable" : inherit?.zone ?? "Unavailable",
      zoneId: workersDev ? "" : inherit?.zoneId ?? "",
      zoneName: workersDev ? "" : inherit?.zoneName ?? "",
      ssl: workersDev ? "Unavailable" : inherit?.ssl ?? "Unavailable",
      https: workersDev ? "Unavailable" : inherit?.https ?? "Unavailable",
      minTls: workersDev ? "Unavailable" : inherit?.minTls ?? "Unavailable",
      waf: workersDev ? "N/A" : inherit?.waf ?? "Unavailable",
      bots: workersDev ? "N/A" : inherit?.bots ?? "Unavailable",
    });
  }

  if (detail?.url) {
    const host = hostOfHref(detail.url);
    add(host, previewRouteType(host, map.routes), "Preview", true, inheritProtection(map.routes, host));
  }
  if (detail?.deploymentUrl && detail.deploymentUrl !== detail.url) {
    const host = hostOfHref(detail.deploymentUrl);
    add(host, "Deployment URL", "Preview", true, inheritProtection(map.routes, host));
  }
  const pattern = list?.versionUrl?.enabled ? list.versionUrl.pattern : null;
  if (pattern) add(pattern, "Version URL", "Version URL", true);
  return rows;
}

export function previewDatabase(current: OverviewModel["database"], detail: PreviewDetail): OverviewModel["database"] {
  const binding = detail.bindings.find((item) => item.type === "d1" && item.resourceId);
  if (!binding) return current;
  const same = Boolean(binding.productionTarget) && binding.productionTarget === binding.resourceId;
  if (same && current) return current;
  const name = binding.resourceName && binding.resourceName !== binding.variable ? binding.resourceName : current?.name || binding.variable;
  return {
    name,
    script: `${detail.name} · ${binding.variable}`,
    facts: [{ key: "Binding", value: binding.variable }],
  };
}

export function applyPreviewWorker(worker: Worker, detail: PreviewDetail, others: Worker[]): Worker {
  const seen = new Map<string, number>();
  for (const other of others) {
    for (const resource of other.resources) {
      if (!resource.resourceId) continue;
      seen.set(resource.resourceId, (seen.get(resource.resourceId) ?? 0) + 1);
    }
  }
  for (const binding of detail.bindings) {
    if (!isServiceBinding(binding.type) || !binding.resourceId) continue;
    seen.set(binding.resourceId, (seen.get(binding.resourceId) ?? 0) + 1);
  }
  return {
    ...worker,
    summary: "Primary Worker",
    health: detail.health.health,
    healthDetail: detail.health.healthDetail,
    variables: detail.bindings.filter((binding) => isVariable(binding.type)).length,
    secrets: detail.bindings.filter((binding) => isSecret(binding.type)).length,
    vars: detail.bindings.filter((binding) => isVariable(binding.type)).map((binding) => ({ name: binding.variable, value: "" })),
    secretItems: detail.bindings.filter((binding) => isSecret(binding.type)).map((binding) => ({ name: binding.variable })),
    links: detail.bindings.filter((binding) => isWorkerBinding(binding.type) && binding.resourceId).map((binding) => binding.resourceId),
    bindings: detail.bindings.filter((binding) => isWorkerBinding(binding.type)).map((binding) => ({
      variable: binding.variable,
      script: binding.resourceId || binding.resourceName || binding.variable,
    })),
    resources: detail.bindings.filter((binding) => isServiceBinding(binding.type)).map((binding) => {
      const known = catalog[binding.type];
      const sharedWithProduction = Boolean(binding.productionTarget) && binding.productionTarget === binding.resourceId;
      return {
        name: friendly(binding.resourceName || binding.variable),
        summary: known ? `${known.noun} bound as ${binding.variable}` : `Unknown binding (${binding.type}) bound as ${binding.variable}`,
        kind: known?.kind ?? "generic",
        detail: detailOf(binding),
        variable: binding.variable,
        shared: sharedWithProduction || (seen.get(binding.resourceId) ?? 0) > 1,
        relation: sharedWithProduction
          ? { label: "Production", target: binding.resourceName || binding.resourceId || binding.variable }
          : { label: "Worker Preview", branch: detail.name, target: "" },
        resourceId: binding.resourceId,
      };
    }),
  };
}

function mapWorkerSettings(settings: WorkerSettings | undefined): WorkerSettings {
  return {
    compatibilityDate: typeof settings?.compatibilityDate === "string" ? settings.compatibilityDate : null,
    nodejsCompat: typeof settings?.nodejsCompat === "boolean" ? settings.nodejsCompat : null,
    observabilityLogs: typeof settings?.observabilityLogs === "boolean" ? settings.observabilityLogs : null,
    smartPlacement: typeof settings?.smartPlacement === "boolean" ? settings.smartPlacement : null,
    cpuMs: typeof settings?.cpuMs === "number" ? settings.cpuMs : null,
    rateLimits: (settings?.rateLimits ?? []).map((row) => ({
      name: typeof row.name === "string" ? row.name : "",
      namespaceId: typeof row.namespaceId === "string" ? row.namespaceId : "",
      limit: typeof row.limit === "number" ? row.limit : null,
      period: typeof row.period === "number" ? row.period : null,
    })),
  };
}

function isConfigBinding(type: string): boolean {
  return type === "ratelimit" || type === "rate_limit" || type === "version_metadata" || type === "inherit" || type === "flagship" || type === "mtls_certificate" || type === "text_blob" || type === "data_blob" || type === "wasm_module" || type === "assets";
}

function isVariable(type: string): boolean {
  return type === "plain_text" || type === "json";
}

function isSecret(type: string): boolean {
  return type === "secret_text" || type === "secret_key" || type === "secrets_store_secret";
}

function friendly(name: string): string {
  return name.replaceAll("_", " ").replace(/\s+/g, " ").trim();
}

function detailOf(binding: ScanBinding): string {
  const name = binding.resourceName && binding.resourceName !== binding.variable ? binding.resourceName : "";
  const id = binding.resourceId && binding.resourceId !== binding.variable && binding.resourceId !== name ? binding.resourceId : "";
  const extra = name || id;
  return extra ? `${binding.variable} · ${extra}` : binding.variable;
}

function mainWorkerUrls(scan: Scan): { label: string; href: string; env: string; enabled: boolean }[] {
  const primary = scan.primary || "";
  const urls = (scan.urls ?? [])
    .filter((url) => !url.script || url.script === primary)
    .map((url) => ({
      label: url.label,
      href: url.href,
      env: url.env || "Production",
      enabled: url.enabled !== false,
    }));
  return dedupe(urls);
}

function dedupe(urls: { label: string; href: string; env: string; enabled: boolean }[]): { label: string; href: string; env: string; enabled: boolean }[] {
  const byKey = new Map<string, { label: string; href: string; env: string; enabled: boolean }>();
  for (const url of urls) {
    const key = `${url.env}:${url.href || url.label}`;
    const prev = byKey.get(key);
    if (!prev || (!prev.enabled && url.enabled)) byKey.set(key, url);
  }
  return [...byKey.values()];
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[index]}`;
}


function hostOfHref(href: string): string {
  try {
    return new URL(href).host;
  } catch {
    return href.replace(/^https?:\/\//, "").split("/")[0] ?? href;
  }
}

function hostOfAddress(address: string): string {
  return (address.split("/")[0] ?? address).replace(/^\*\./, "").replace(/\*$/, "").toLowerCase();
}

function previewRouteType(host: string, routes: Route[]): string {
  const normalized = host.toLowerCase();
  if (normalized.endsWith(".workers.dev")) return "workers.dev";
  const custom = routes.some((route) => {
    if (route.type !== "Custom domain") return false;
    const apex = hostOfAddress(route.address);
    return Boolean(apex) && (normalized === apex || normalized.endsWith(`.${apex}`));
  });
  return custom ? "Custom domain" : "Preview URL";
}

function inheritProtection(routes: Route[], host: string): Route | undefined {
  const custom = routes.filter((route) => route.type === "Custom domain" && route.env !== "Preview");
  const normalized = host.toLowerCase();
  return (
    custom.find((route) => hostOfAddress(route.address) === normalized) ??
    custom.find((route) => {
      const apex = hostOfAddress(route.address);
      return Boolean(apex) && normalized.endsWith(`.${apex}`);
    })
  );
}

function origin(cloudOrigin: string): string {
  return cloudOrigin.replace(/\/$/, "");
}

export type TeardownScope = "project" | "environment";
export type TeardownKind = "d1" | "kv" | "r2" | "queue" | "hyperdrive" | "vectorize";
export type TeardownHolder = { script: string; preview?: string };
export type TeardownResource = {
  key: string;
  kind: TeardownKind;
  id: string;
  name: string;
  jurisdiction?: string;
  status: "delete" | "in_use" | "unverified" | "not_empty";
  usedBy?: TeardownHolder[];
  objects?: number;
  objectsMore?: boolean;
};
export type TeardownWorker = {
  script: string;
  preview?: string;
  kind: "primary" | "environment" | "attached" | "preview";
  previews: number;
  calledBy: string[];
  domains: string[];
};
export type TeardownPlan = {
  scope: TeardownScope;
  confirm: string;
  workers: TeardownWorker[];
  resources: TeardownResource[];
  account: { type: string; label: string }[];
  outbound: string[];
  partial: boolean;
};
export type TeardownResult = { key: string; label: string; ok: boolean; error?: string; remaining?: number };
export type TeardownTarget = { scope: TeardownScope; preview?: string; attached?: string[] };

export async function connectTeardownPlan(cloudOrigin: string, target: TeardownTarget): Promise<TeardownPlan> {
  return postJson<TeardownPlan>(cloudOrigin, "/cloud/v1/connect/teardown/plan", target);
}

export async function connectTeardown(
  cloudOrigin: string,
  target: TeardownTarget,
  run: {
    confirm: string;
    workers: TeardownHolder[];
    resources: { kind: TeardownKind; id: string; jurisdiction?: string }[];
    emptyBuckets: string[];
  },
): Promise<{ results: TeardownResult[] }> {
  return postJson<{ results: TeardownResult[] }>(cloudOrigin, "/cloud/v1/connect/teardown", { ...target, ...run });
}

export type FeedbackKind = "feature" | "support" | "bug" | "general";

export async function connectSendFeedback(
  cloudOrigin: string,
  input: { kind: FeedbackKind; message: string; context: { page: string; project: string; userAgent: string; viewport: string } },
): Promise<void> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/feedback`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (response.ok) return;
  const body = (await response.json().catch(() => ({}))) as { error?: string };
  throw new Error(body.error || "feedback_send_failed");
}
