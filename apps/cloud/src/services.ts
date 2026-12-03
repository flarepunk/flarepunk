import { accountCall, accountJson } from "./cf-account.ts";
import { cfGet } from "./cf.ts";
import { bucketName } from "./r2.ts";

export const SERVICE_IDS = [
  "d1",
  "kv",
  "r2",
  "durable_objects",
  "hyperdrive",
  "analytics_engine",
  "queues",
  "workflows",
  "pipelines",
  "workers_ai",
  "ai_gateway",
  "vectorize",
  "browser",
  "email",
  "images",
] as const;

export type ServiceId = (typeof SERVICE_IDS)[number];

export type ServiceConfig = {
  origin?: string;
  className?: string;
  destination?: string;
  workflowName?: string;
  pipeline?: string;
  dataset?: string;
  dimensions?: number;
  metric?: string;
};

export type CreatedResource = {
  type: ServiceId;
  name: string;
  binding: string;
  resourceId: string;
};

const SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
export const BINDING_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const RESOURCE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PREVIEW_NAME = /^[A-Za-z0-9._-]{1,64}$/;

type BindingRecord = Record<string, unknown>;

export function isServiceId(value: string): value is ServiceId {
  return (SERVICE_IDS as readonly string[]).includes(value);
}

export function bindingVariable(name: string): string {
  const compact = name
    .trim()
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/_+/g, "_")
    .toUpperCase();
  if (!compact) return "";
  return compact[0]?.match(/[A-Z]/) ? compact : `B_${compact}`;
}

export function validateResourceName(type: ServiceId, name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return "Name is required.";
  if (type === "r2") return bucketName(trimmed) ? null : "Use a valid R2 bucket name.";
  if (type === "email" || type === "workers_ai" || type === "browser" || type === "images") {
    return BINDING_NAME.test(bindingVariable(trimmed)) ? null : "Use letters, numbers, and dashes.";
  }
  if (!RESOURCE_NAME.test(trimmed)) return "Use lowercase letters, numbers, and dashes.";
  return null;
}

export function parseHyperdriveOrigin(value: string): {
  scheme: "postgres" | "postgresql" | "mysql";
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
} | null {
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    return null;
  }
  const scheme = parsed.protocol.replace(":", "");
  if (scheme !== "postgres" && scheme !== "postgresql" && scheme !== "mysql") return null;
  const host = parsed.hostname.trim();
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, "")).trim();
  const user = decodeURIComponent(parsed.username);
  const password = decodeURIComponent(parsed.password);
  if (!host || !database || !user) return null;
  const port = parsed.port ? Number(parsed.port) : scheme === "mysql" ? 3306 : 5432;
  if (!Number.isInteger(port) || port < 1) return null;
  return { scheme, host, port, database, user, password };
}

export function workerBinding(type: ServiceId, created: CreatedResource, config: ServiceConfig): BindingRecord {
  const name = created.binding;
  switch (type) {
    case "d1":
      return { type: "d1", name, database_id: created.resourceId };
    case "kv":
      return { type: "kv_namespace", name, namespace_id: created.resourceId };
    case "r2":
      return { type: "r2_bucket", name, bucket_name: created.resourceId };
    case "durable_objects":
      return { type: "durable_object_namespace", name, class_name: config.className || created.name };
    case "hyperdrive":
      return { type: "hyperdrive", name, id: created.resourceId };
    case "analytics_engine":
      return { type: "analytics_engine", name, dataset: config.dataset || created.name };
    case "queues":
      return { type: "queue", name, queue_name: created.resourceId };
    case "workflows":
      return { type: "workflow", name, workflow_name: config.workflowName || created.name };
    case "pipelines":
      return { type: "pipelines", name, pipeline: created.resourceId };
    case "workers_ai":
      return { type: "ai", name };
    case "ai_gateway":
      return { type: "plain_text", name, text: created.resourceId };
    case "vectorize":
      return { type: "vectorize", name, index_name: created.resourceId };
    case "browser":
      return { type: "browser", name };
    case "email": {
      const row: BindingRecord = { type: "send_email", name };
      if (config.destination) row.destination_address = config.destination;
      return row;
    }
    case "images":
      return { type: "images", name };
  }
}

export function readServiceRequest(body: Record<string, unknown>): {
  type: ServiceId;
  name: string;
  binding: string;
  workers: string[];
  previewName: string | null;
  config: ServiceConfig;
} {
  const type = String(body.type ?? "");
  if (!isServiceId(type)) throw new Error("invalid_input");
  const name = String(body.name ?? "").trim();
  const invalid = validateResourceName(type, name);
  if (invalid) throw new Error("invalid_input");
  const binding = bindingVariable(typeof body.binding === "string" && body.binding.trim() ? body.binding : name);
  if (!BINDING_NAME.test(binding)) throw new Error("invalid_input");
  const workers = Array.isArray(body.workers) ? body.workers.map((row) => String(row).trim()).filter(Boolean) : [];
  if (workers.length === 0 || workers.some((script) => !SCRIPT_NAME.test(script))) throw new Error("invalid_input");
  const previewRaw = typeof body.previewName === "string" ? body.previewName.trim() : "";
  if (previewRaw && !PREVIEW_NAME.test(previewRaw)) throw new Error("invalid_input");
  return { type, name, binding, workers, previewName: previewRaw || null, config: readConfig(body) };
}

function readConfig(body: Record<string, unknown>): ServiceConfig {
  const extra = body.config && typeof body.config === "object" && !Array.isArray(body.config) ? (body.config as Record<string, unknown>) : body;
  const dimensions = extra.dimensions === undefined ? undefined : Number(extra.dimensions);
  if (dimensions !== undefined && (!Number.isInteger(dimensions) || dimensions < 2 || dimensions > 1536)) throw new Error("invalid_input");
  const metric = extra.metric === undefined ? undefined : String(extra.metric);
  if (metric && metric !== "cosine" && metric !== "euclidean" && metric !== "dot-product") throw new Error("invalid_input");
  const destination = extra.destination === undefined ? undefined : String(extra.destination).trim();
  if (destination && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(destination)) throw new Error("invalid_input");
  return {
    origin: extra.origin === undefined ? undefined : String(extra.origin).trim(),
    className: extra.className === undefined ? undefined : String(extra.className).trim(),
    destination,
    workflowName: extra.workflowName === undefined ? undefined : String(extra.workflowName).trim(),
    pipeline: extra.pipeline === undefined ? undefined : String(extra.pipeline).trim(),
    dataset: extra.dataset === undefined ? undefined : String(extra.dataset).trim(),
    dimensions,
    metric,
  };
}

export async function checkServiceName(
  token: string,
  accountId: string,
  type: ServiceId,
  name: string,
): Promise<{ available: boolean }> {
  const invalid = validateResourceName(type, name);
  if (invalid) return { available: false };
  const taken = await existingNames(token, accountId, type);
  return { available: !taken.has(name.trim().toLowerCase()) };
}

export async function createAndBindService(
  token: string,
  accountId: string,
  allowedWorkers: Set<string>,
  request: ReturnType<typeof readServiceRequest>,
): Promise<CreatedResource> {
  for (const script of request.workers) {
    if (!allowedWorkers.has(script)) throw new Error("worker_not_in_project");
  }
  if (request.type === "hyperdrive" && !parseHyperdriveOrigin(request.config.origin ?? "")) throw new Error("invalid_input");
  if (request.type === "durable_objects" && !request.config.className) throw new Error("invalid_input");
  const created = await createResource(token, accountId, request);
  const binding = workerBinding(request.type, created, request.config);
  for (const script of request.workers) {
    try {
      if (request.previewName) await bindPreview(token, accountId, script, request.previewName, binding);
      else await bindProduction(token, accountId, script, binding);
    } catch (error) {
      const message = error instanceof Error ? error.message : "bind_failed";
      if (message === "reconnect" || message.endsWith("_unauthorized")) throw new Error(bindError(message));
      console.error("bind_failed", script, bindError(message));
    }
  }
  return created;
}

export function inheritBindings(rows: BindingRecord[]): BindingRecord[] {
  return rows
    .map((row) => ({
      type: String(row.type ?? ""),
      name: String(row.name ?? ""),
    }))
    .filter((row) => row.type && row.name);
}

export function attachCreatedBinding<
  T extends { script: string; bindings: { type: string; variable: string; resourceId: string; resourceName: string }[] },
>(workers: T[], created: CreatedResource, scripts: string[], config: ServiceConfig = {}): T[] {
  const type = String(workerBinding(created.type, created, config).type ?? created.type);
  const next = {
    type,
    variable: created.binding,
    resourceId: created.resourceId,
    resourceName: created.name,
  };
  return workers.map((worker) => {
    if (!scripts.includes(worker.script)) return worker;
    if (worker.bindings.some((row) => row.variable === created.binding && row.type === type)) return worker;
    return { ...worker, bindings: [...worker.bindings, next] };
  });
}

function bindError(message: string): string {
  if (message === "reconnect" || message.endsWith("_unauthorized")) return "reconnect";
  if (message === "binding_exists" || message === "preview_missing" || message === "preview_bind_unavailable") return message;
  return "bind_failed";
}

export async function createResource(
  token: string,
  accountId: string,
  request: ReturnType<typeof readServiceRequest>,
): Promise<CreatedResource> {
  const { type, name, binding } = request;
  const taken = await existingNames(token, accountId, type);
  if (taken.has(name.toLowerCase())) throw new Error("name_taken");
  switch (type) {
    case "d1": {
      const row = await accountJson<{ uuid?: string; id?: string }>(token, "POST", `/accounts/${accountId}/d1/database`, { name }, "d1_write_unauthorized");
      const id = row?.uuid || row?.id;
      if (!id) throw new Error("create_failed");
      return { type, name, binding, resourceId: id };
    }
    case "kv": {
      const row = await accountJson<{ id?: string }>(token, "POST", `/accounts/${accountId}/storage/kv/namespaces`, { title: name }, "kv_write_unauthorized");
      if (!row?.id) throw new Error("create_failed");
      return { type, name, binding, resourceId: row.id };
    }
    case "r2": {
      await accountJson(token, "POST", `/accounts/${accountId}/r2/buckets`, { name }, "r2_write_unauthorized");
      return { type, name, binding, resourceId: name };
    }
    case "queues": {
      await accountJson(token, "POST", `/accounts/${accountId}/queues`, { queue_name: name }, "queues_write_unauthorized");
      return { type, name, binding, resourceId: name };
    }
    case "vectorize": {
      const dimensions = request.config.dimensions ?? 768;
      const metric = request.config.metric ?? "cosine";
      await accountJson(
        token,
        "POST",
        `/accounts/${accountId}/vectorize/v2/indexes`,
        { name, config: { dimensions, metric } },
        "vectorize_write_unauthorized",
      );
      return { type, name, binding, resourceId: name };
    }
    case "hyperdrive": {
      const origin = parseHyperdriveOrigin(request.config.origin ?? "");
      if (!origin) throw new Error("invalid_input");
      const row = await accountJson<{ id?: string }>(
        token,
        "POST",
        `/accounts/${accountId}/hyperdrive/configs`,
        { name, origin },
        "hyperdrive_write_unauthorized",
      );
      if (!row?.id) throw new Error("create_failed");
      return { type, name, binding, resourceId: row.id };
    }
    case "ai_gateway": {
      await accountJson(token, "POST", `/accounts/${accountId}/ai-gateway/gateways`, { id: name }, "aig_write_unauthorized");
      return { type, name, binding, resourceId: `https://gateway.ai.cloudflare.com/v1/${accountId}/${name}` };
    }
    case "pipelines": {
      const pipeline = request.config.pipeline || name;
      return { type, name, binding, resourceId: pipeline };
    }
    case "durable_objects":
    case "analytics_engine":
    case "workflows":
    case "workers_ai":
    case "browser":
    case "email":
    case "images":
      return { type, name, binding, resourceId: name };
  }
}

async function existingNames(token: string, accountId: string, type: ServiceId): Promise<Set<string>> {
  const names = new Set<string>();
  try {
    if (type === "d1") addNames(names, await listResult(token, `/accounts/${accountId}/d1/database?per_page=100`), ["name"]);
    else if (type === "kv") addNames(names, await listResult(token, `/accounts/${accountId}/storage/kv/namespaces?per_page=100`), ["title", "name"]);
    else if (type === "r2") addNames(names, await listResult(token, `/accounts/${accountId}/r2/buckets`), ["name"]);
    else if (type === "queues") addNames(names, await listResult(token, `/accounts/${accountId}/queues?per_page=100`), ["queue_name", "name"]);
    else if (type === "vectorize") addNames(names, await listResult(token, `/accounts/${accountId}/vectorize/v2/indexes`), ["name"]);
    else if (type === "hyperdrive") addNames(names, await listResult(token, `/accounts/${accountId}/hyperdrive/configs`), ["name"]);
    else if (type === "ai_gateway") addNames(names, await listResult(token, `/accounts/${accountId}/ai-gateway/gateways`), ["id", "name"]);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message === "cloudflare_request_failed") return names;
    throw error;
  }
  return names;
}

async function listResult(token: string, path: string): Promise<unknown> {
  const body = await cfGet<{ result?: unknown }>(token, path);
  return body.result;
}

function addNames(into: Set<string>, result: unknown, keys: string[]): void {
  const rows = Array.isArray(result)
    ? result
    : result && typeof result === "object" && Array.isArray((result as { buckets?: unknown }).buckets)
      ? (result as { buckets: unknown[] }).buckets
      : [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const record = row as Record<string, unknown>;
    for (const key of keys) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) {
        into.add(value.trim().toLowerCase());
        break;
      }
    }
  }
}

async function bindProduction(token: string, accountId: string, script: string, binding: BindingRecord): Promise<void> {
  const path = `/accounts/${accountId}/workers/scripts/${encodeURIComponent(script)}/settings`;
  const current = await accountJson<{ bindings?: BindingRecord[] }>(token, "GET", path, undefined, "reconnect");
  const existing = Array.isArray(current?.bindings) ? current.bindings : [];
  const name = String(binding.name ?? "");
  if (existing.some((row) => String(row.name ?? "") === name)) throw new Error("binding_exists");
  await patchScriptSettings(token, path, [...inheritBindings(existing), binding]);
}

async function patchScriptSettings(token: string, path: string, bindings: BindingRecord[]): Promise<void> {
  const form = new FormData();
  form.set("settings", JSON.stringify({ bindings }));
  const response = await accountCall(token, "PATCH", path, form);
  const parsed = (await response.json().catch(() => null)) as {
    success?: boolean;
    errors?: { code?: number; message?: string }[];
  } | null;
  if (response.status === 401 || response.status === 403) throw new Error("reconnect");
  if (!response.ok || parsed?.success === false) {
    const error = parsed?.errors?.[0];
    console.error("bind_settings_failed", response.status, error?.code ?? "", (error?.message ?? "").slice(0, 200));
    throw new Error("bind_failed");
  }
}

async function bindPreview(token: string, accountId: string, script: string, previewName: string, binding: BindingRecord): Promise<void> {
  const listed = await accountCall(token, "GET", `/accounts/${accountId}/workers/workers/${encodeURIComponent(script)}/previews`);
  if (listed.status === 401 || listed.status === 403) throw new Error("reconnect");
  if (listed.status !== 200) throw new Error("preview_bind_unavailable");
  const parsed = (await listed.json().catch(() => null)) as { result?: unknown } | null;
  const previews = previewRows(parsed?.result);
  const preview = previews.find((row) => row.name === previewName || row.slug === previewName || row.id === previewName);
  const id = preview?.id || preview?.name;
  if (!id) throw new Error("preview_missing");
  const deployments = await accountCall(
    token,
    "GET",
    `/accounts/${accountId}/workers/workers/${encodeURIComponent(script)}/previews/${encodeURIComponent(id)}/deployments`,
  );
  if (deployments.status === 401 || deployments.status === 403) throw new Error("reconnect");
  const deployBody = (await deployments.json().catch(() => null)) as { result?: unknown } | null;
  const latest = firstDeployment(deployBody?.result);
  if (!latest) throw new Error("preview_bind_unavailable");
  const env = { ...(latest.env && typeof latest.env === "object" ? latest.env : {}) };
  const name = String(binding.name ?? "");
  if (name in env) throw new Error("binding_exists");
  env[name] = binding;
  const created = await accountCall(
    token,
    "POST",
    `/accounts/${accountId}/workers/workers/${encodeURIComponent(script)}/previews/${encodeURIComponent(id)}/deployments`,
    JSON.stringify({ env }),
    "application/json",
  );
  if (created.status === 401 || created.status === 403) throw new Error("reconnect");
  if (created.ok) return;
  const patched = await accountCall(
    token,
    "PATCH",
    `/accounts/${accountId}/workers/workers/${encodeURIComponent(script)}`,
    JSON.stringify({ preview_defaults: { env: { [name]: binding } } }),
    "application/json",
  );
  if (patched.status === 401 || patched.status === 403) throw new Error("reconnect");
  if (!patched.ok) throw new Error("preview_bind_unavailable");
}

function previewRows(result: unknown): { id?: string; name?: string; slug?: string }[] {
  if (Array.isArray(result)) return result as { id?: string; name?: string; slug?: string }[];
  if (result && typeof result === "object" && Array.isArray((result as { previews?: unknown }).previews)) {
    return (result as { previews: { id?: string; name?: string; slug?: string }[] }).previews;
  }
  return [];
}

function firstDeployment(result: unknown): { env?: Record<string, BindingRecord> } | null {
  const list = Array.isArray(result)
    ? result
    : result && typeof result === "object" && Array.isArray((result as { deployments?: unknown }).deployments)
      ? (result as { deployments: unknown[] }).deployments
      : [];
  const first = list[0];
  return first && typeof first === "object" ? (first as { env?: Record<string, BindingRecord> }) : null;
}
