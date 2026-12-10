// Services that can be created alongside a brand-new Worker on /new.
// Each binds to the hello-world Worker without code changes, so the first upload carries the bindings
// and the Worker plus its links appear in one step. Anything needing a class, origin, or index config
// stays in the overview Add service flow.
import { accountCall } from "./cf-account.ts";
import { cfGet } from "./cf.ts";
import { checkServiceName, createResource, validateResourceName, workerBinding, type CreatedResource } from "./services.ts";

export const LAUNCH_SERVICES = ["d1", "r2", "kv", "queues", "workers_ai"] as const;
export type LaunchServiceId = (typeof LAUNCH_SERVICES)[number];
export type LaunchService = { type: LaunchServiceId; name: string; binding: string };

// One constant for the upload and the snippet shown to the user.
export const LAUNCH_COMPATIBILITY_DATE = "2025-09-01";

export function isLaunchService(value: string): value is LaunchServiceId {
  return (LAUNCH_SERVICES as readonly string[]).includes(value);
}

// Resource names come from the Worker name: shop → shop-db, shop-files, shop-kv, shop-jobs.
// Bindings are fixed per type. The client only picks which types to create.
const TEMPLATE: Record<LaunchServiceId, { suffix: string | null; binding: string }> = {
  d1: { suffix: "db", binding: "DB" },
  r2: { suffix: "files", binding: "BUCKET" },
  kv: { suffix: "kv", binding: "KV" },
  queues: { suffix: "jobs", binding: "QUEUE" },
  workers_ai: { suffix: null, binding: "AI" },
};

export function launchResourceName(scriptName: string, type: LaunchServiceId): string {
  const suffix = TEMPLATE[type].suffix;
  if (!suffix) return "ai";
  const base = scriptName.slice(0, 62 - suffix.length).replace(/-+$/g, "");
  return `${base}-${suffix}`;
}

export function readLaunchServices(body: Record<string, unknown>, scriptName: string): LaunchService[] {
  const raw = body.services;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > LAUNCH_SERVICES.length) throw new Error("invalid_input");
  const seen = new Set<string>();
  const rows: LaunchService[] = [];
  for (const item of raw) {
    const type = typeof item === "string" ? item : item && typeof item === "object" ? String((item as Record<string, unknown>).type ?? "") : "";
    if (!isLaunchService(type) || seen.has(type)) throw new Error("invalid_input");
    const name = launchResourceName(scriptName, type);
    if (validateResourceName(type, name)) throw new Error("invalid_input");
    seen.add(type);
    rows.push({ type, name, binding: TEMPLATE[type].binding });
  }
  return rows;
}

export function launchMetadata(created: CreatedResource[]): Record<string, unknown> {
  return {
    main_module: "worker.js",
    compatibility_date: LAUNCH_COMPATIBILITY_DATE,
    bindings: created.map((row) => workerBinding(row.type, row, {})),
  };
}

export class NamesTakenError extends Error {
  readonly names: string[];
  constructor(names: string[]) {
    super("name_taken");
    this.names = names;
  }
}

// Check every name before creating anything, so a taken name costs no rollback.
export async function assertLaunchNamesFree(token: string, accountId: string, services: LaunchService[]): Promise<void> {
  const taken: string[] = [];
  for (const service of services) {
    if (service.type === "workers_ai") continue;
    const { available } = await checkServiceName(token, accountId, service.type, service.name);
    if (!available) taken.push(service.name);
  }
  if (taken.length) throw new NamesTakenError(taken);
}

export async function createLaunchResources(token: string, accountId: string, services: LaunchService[]): Promise<{ created: CreatedResource[]; error: string | null }> {
  const created: CreatedResource[] = [];
  for (const service of services) {
    try {
      created.push(await createResource(token, accountId, { ...service, workers: [], previewName: null, config: {} }));
    } catch (error) {
      return { created, error: error instanceof Error ? error.message : "create_failed" };
    }
  }
  return { created, error: null };
}

// Best effort. Returns the resources that could not be deleted so the user can clean them up.
export async function rollbackLaunchResources(token: string, accountId: string, created: CreatedResource[]): Promise<string[]> {
  const leftover: string[] = [];
  const account = `/accounts/${encodeURIComponent(accountId)}`;
  for (const row of [...created].reverse()) {
    let path: string | null = null;
    if (row.type === "d1") path = `${account}/d1/database/${encodeURIComponent(row.resourceId)}`;
    else if (row.type === "kv") path = `${account}/storage/kv/namespaces/${encodeURIComponent(row.resourceId)}`;
    else if (row.type === "r2") path = `${account}/r2/buckets/${encodeURIComponent(row.resourceId)}`;
    else if (row.type === "queues") path = await queuePath(token, account, row.resourceId);
    if (!path) {
      if (row.type !== "workers_ai") leftover.push(`${row.type}:${row.name}`);
      continue;
    }
    const response = await accountCall(token, "DELETE", path).catch(() => null);
    if (!response || (!response.ok && response.status !== 404)) leftover.push(`${row.type}:${row.name}`);
  }
  return leftover;
}

async function queuePath(token: string, account: string, queueName: string): Promise<string | null> {
  try {
    const body = await cfGet<{ result?: { queue_id?: string; queue_name?: string }[] }>(token, `${account}/queues?per_page=100`);
    const id = body.result?.find((row) => row.queue_name === queueName)?.queue_id;
    return id ? `${account}/queues/${encodeURIComponent(id)}` : null;
  } catch {
    return null;
  }
}
