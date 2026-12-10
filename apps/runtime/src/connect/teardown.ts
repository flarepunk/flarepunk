import { accountCall } from "./cf-account.ts";
import { cfStatus } from "./cf.ts";
import { listEnvironments } from "./environments.ts";

// Delete a project, one environment, or one branch preview, plus the services only they use.
// Verified against the live API: DELETE /workers/workers/:w/previews/:p returns 200,
// a repeat returns 404 code 10025, and it never cascades to D1/queues. Resources are deleted explicitly here.

const PAGE = 100;
const PAGE_CAP = 10;
const CONCURRENCY = 8;
const R2_LIST = 1000;
// Object deletes per request. A bucket that is not empty after this reports partial_empty and Retry continues it.
const R2_DELETE_BUDGET = 400;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;

export type TeardownScope = "project" | "environment";
export type Target = { script: string; preview?: string; kind: "primary" | "environment" | "attached" | "preview" };
export type Holder = { script: string; preview?: string };
export type ResourceKind = "d1" | "kv" | "r2" | "queue" | "hyperdrive" | "vectorize";
export type BoundResource = { kind: ResourceKind; id: string; label: string; jurisdiction?: string };

export type PlanResource = {
  key: string;
  kind: ResourceKind;
  id: string;
  name: string;
  jurisdiction?: string;
  status: "delete" | "in_use" | "unverified" | "not_empty";
  usedBy?: Holder[];
  objects?: number;
  objectsMore?: boolean;
};

export type PlanAccount = { type: string; label: string };
export type PlanWorker = { script: string; preview?: string; kind: Target["kind"]; previews: number; calledBy: string[]; domains: string[] };
export type TeardownPlan = {
  scope: TeardownScope;
  confirm: string;
  workers: PlanWorker[];
  resources: PlanResource[];
  account: PlanAccount[];
  outbound: string[];
  partial: boolean;
};

export type TeardownResult = { key: string; label: string; ok: boolean; error?: string; remaining?: number };

type RawBinding = Record<string, unknown> & { type?: string; name?: string };
type Inventory = {
  holders: Map<string, { holder: Holder; bindings: RawBinding[] }>;
  previews: Map<string, { id: string; name: string }[]>;
  deployed: Set<string>;
  all: Set<string>;
  ids: Map<string, string>;
  queueConsumers: Map<string, string[]>;
  queueIds: Map<string, string>;
  partial: boolean;
};

const ACCOUNT_LABELS: Record<string, string> = {
  ai: "Workers AI",
  browser: "Browser Rendering",
  images: "Images",
  analytics_engine: "Analytics Engine",
  send_email: "Email sending",
  pipelines: "Pipeline",
  secrets_store_secret: "Secrets Store",
  dispatch_namespace: "Dispatch namespace",
  vpc_service: "VPC service",
  mtls_certificate: "mTLS certificate",
  ratelimit: "Rate limit namespace",
};

export function holderKey(holder: Holder): string {
  return holder.preview ? `${holder.script}#${holder.preview}` : holder.script;
}

export function resourceKey(kind: ResourceKind, id: string): string {
  return `${kind}:${id}`;
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function boundResources(bindings: RawBinding[]): BoundResource[] {
  const out: BoundResource[] = [];
  for (const binding of bindings) {
    const label = str(binding.name);
    switch (binding.type) {
      case "d1": {
        const id = str(binding.database_id) || str(binding.id);
        if (id) out.push({ kind: "d1", id, label });
        break;
      }
      case "kv_namespace": {
        const id = str(binding.namespace_id);
        if (id) out.push({ kind: "kv", id, label });
        break;
      }
      case "r2_bucket": {
        const id = str(binding.bucket_name);
        const jurisdiction = str(binding.jurisdiction);
        if (id) out.push({ kind: "r2", id, label, ...(jurisdiction ? { jurisdiction } : {}) });
        break;
      }
      case "queue": {
        const id = str(binding.queue_name);
        if (id) out.push({ kind: "queue", id, label });
        break;
      }
      case "hyperdrive": {
        const id = str(binding.id);
        if (id) out.push({ kind: "hyperdrive", id, label });
        break;
      }
      case "vectorize": {
        const id = str(binding.index_name);
        if (id) out.push({ kind: "vectorize", id, label });
        break;
      }
      default:
        break;
    }
  }
  return out;
}

function serviceTargets(bindings: RawBinding[]): string[] {
  const out: string[] = [];
  for (const binding of bindings) {
    if (binding.type === "service" && str(binding.service)) out.push(str(binding.service));
    if (binding.type === "durable_object_namespace" && str(binding.script_name)) out.push(str(binding.script_name));
  }
  return out;
}

function accountServices(bindings: RawBinding[]): PlanAccount[] {
  const out: PlanAccount[] = [];
  for (const binding of bindings) {
    const type = binding.type ?? "";
    const noun = ACCOUNT_LABELS[type];
    if (!noun) continue;
    out.push({ type, label: `${noun}${binding.name ? ` (${binding.name})` : ""}` });
  }
  return out;
}

export function isTarget(holder: Holder, targets: Target[]): boolean {
  return targets.some((target) => target.script === holder.script && (!target.preview || target.preview === holder.preview));
}

// Pure: decide every resource bound by the targets. Anything bound by a holder outside the targets is kept.
export function classifyResources(input: {
  targets: Target[];
  holders: { holder: Holder; bindings: RawBinding[] }[];
  queueConsumers?: Map<string, string[]>;
  partial: boolean;
}): PlanResource[] {
  const inTarget = new Map<string, BoundResource>();
  const usedBy = new Map<string, Holder[]>();
  for (const { holder, bindings } of input.holders) {
    const mine = isTarget(holder, input.targets);
    for (const resource of boundResources(bindings)) {
      const key = resourceKey(resource.kind, resource.id);
      if (mine) {
        if (!inTarget.has(key)) inTarget.set(key, resource);
        continue;
      }
      const list = usedBy.get(key) ?? [];
      if (!list.some((row) => holderKey(row) === holderKey(holder))) list.push(holder);
      usedBy.set(key, list);
    }
  }
  for (const [queue, consumers] of input.queueConsumers ?? []) {
    const key = resourceKey("queue", queue);
    if (!inTarget.has(key)) continue;
    for (const script of consumers) {
      const holder = { script };
      if (isTarget(holder, input.targets)) continue;
      const list = usedBy.get(key) ?? [];
      if (!list.some((row) => holderKey(row) === script)) list.push(holder);
      usedBy.set(key, list);
    }
  }
  const out: PlanResource[] = [];
  for (const [key, resource] of inTarget) {
    const users = usedBy.get(key) ?? [];
    const status: PlanResource["status"] = users.length > 0 ? "in_use" : input.partial ? "unverified" : "delete";
    out.push({
      key,
      kind: resource.kind,
      id: resource.id,
      name: resource.id,
      ...(resource.jurisdiction ? { jurisdiction: resource.jurisdiction } : {}),
      status,
      ...(users.length > 0 ? { usedBy: users } : {}),
    });
  }
  const order: Record<PlanResource["status"], number> = { delete: 0, not_empty: 1, in_use: 2, unverified: 3 };
  return out.sort((a, b) => order[a.status] - order[b.status] || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
}

async function pool<T, R>(items: T[], run: (item: T) => Promise<R>, limit = CONCURRENCY): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        out[index] = await run(items[index]!);
      }
    }),
  );
  return out;
}

function listOf<T>(result: unknown, key: string): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === "object" && Array.isArray((result as Record<string, unknown>)[key])) {
    return (result as Record<string, T[]>)[key] ?? [];
  }
  return [];
}

function settingsBindings(result: unknown): RawBinding[] {
  const settings = (result ?? {}) as {
    bindings?: RawBinding[];
    queues?: { producers?: { binding?: string; queue?: string }[]; consumers?: { queue?: string }[] };
  };
  const fromQueues: RawBinding[] = [
    ...(settings.queues?.producers ?? []).map((row) => ({ type: "queue", name: row.binding, queue_name: row.queue })),
    ...(settings.queues?.consumers ?? []).map((row) => ({ type: "queue", name: row.queue, queue_name: row.queue })),
  ];
  return [...(settings.bindings ?? []), ...fromQueues].filter((binding) => binding.type);
}

function envBindings(env: unknown): RawBinding[] {
  if (!env || typeof env !== "object") return [];
  return Object.entries(env as Record<string, RawBinding>).map(([name, binding]) => ({ ...binding, name: binding?.name || name }));
}

async function readInventory(token: string, accountId: string): Promise<Inventory> {
  let partial = false;
  const all = new Set<string>();
  const ids = new Map<string, string>();
  const deployed = new Set<string>();

  const scripts = await cfStatus<{ result?: { id?: string; name?: string }[] }>(token, "GET", `/accounts/${accountId}/workers/scripts`);
  if (scripts.status === 401 || scripts.status === 403) throw new Error("reconnect");
  if (scripts.status !== 200) partial = true;
  for (const row of scripts.body?.result ?? []) {
    const name = row.id || row.name;
    if (!name) continue;
    all.add(name);
    deployed.add(name);
  }
  let seen = 0;
  for (let page = 1; page <= PAGE_CAP; page += 1) {
    const listed = await cfStatus<{ result?: { id?: string; name?: string; deployed_on?: string | null }[]; result_info?: { total_count?: number } }>(
      token,
      "GET",
      `/accounts/${accountId}/workers/workers?per_page=${PAGE}&page=${page}`,
    );
    if (listed.status !== 200) {
      partial = true;
      break;
    }
    const rows = listed.body?.result ?? [];
    for (const row of rows) {
      if (!row.name) continue;
      all.add(row.name);
      if (row.id) ids.set(row.name, row.id);
      if (row.deployed_on) deployed.add(row.name);
    }
    seen += rows.length;
    const total = listed.body?.result_info?.total_count ?? seen;
    if (rows.length < PAGE || seen >= total) break;
    if (page === PAGE_CAP) partial = true;
  }

  const holders = new Map<string, { holder: Holder; bindings: RawBinding[] }>();
  const previews = new Map<string, { id: string; name: string }[]>();
  await pool([...all], async (script) => {
    if (deployed.has(script)) {
      const settings = await cfStatus<{ result?: unknown }>(token, "GET", `/accounts/${accountId}/workers/scripts/${encodeURIComponent(script)}/settings`);
      if (settings.status === 200) holders.set(script, { holder: { script }, bindings: settingsBindings(settings.body?.result) });
      else if (settings.status !== 404) partial = true;
    }
    const base = `/accounts/${accountId}/workers/workers/${encodeURIComponent(script)}/previews`;
    const listed = await cfStatus<{ result?: unknown }>(token, "GET", `${base}?per_page=${PAGE}`);
    if (listed.status === 404) return;
    if (listed.status !== 200) {
      partial = true;
      return;
    }
    const rows = listOf<{ id?: string; name?: string; slug?: string }>(listed.body?.result, "previews")
      .map((row) => ({ id: row.id || row.name || "", name: row.name || row.slug || row.id || "" }))
      .filter((row) => row.id && row.name);
    previews.set(script, rows);
    for (const row of rows) {
      const latest = await cfStatus<{ result?: { env?: unknown } }>(token, "GET", `${base}/${encodeURIComponent(row.id)}/deployments/latest`);
      if (latest.status === 200) {
        holders.set(holderKey({ script, preview: row.name }), { holder: { script, preview: row.name }, bindings: envBindings(latest.body?.result?.env) });
      } else if (latest.status !== 404) {
        partial = true;
      }
    }
  });

  const queueConsumers = new Map<string, string[]>();
  const queueIds = new Map<string, string>();
  for (let page = 1; page <= PAGE_CAP; page += 1) {
    const listed = await cfStatus<{ result?: { queue_id?: string; queue_name?: string; consumers?: { script?: string; service?: string }[] }[]; result_info?: { total_pages?: number } }>(
      token,
      "GET",
      `/accounts/${accountId}/queues?per_page=${PAGE}&page=${page}`,
    );
    if (listed.status !== 200) {
      partial = true;
      break;
    }
    for (const row of listed.body?.result ?? []) {
      if (!row.queue_name) continue;
      if (row.queue_id) queueIds.set(row.queue_name, row.queue_id);
      const consumers = (row.consumers ?? []).map((consumer) => consumer.script || consumer.service || "").filter(Boolean);
      if (consumers.length) queueConsumers.set(row.queue_name, consumers);
    }
    if (page >= (listed.body?.result_info?.total_pages ?? 1)) break;
  }

  return { holders, previews, deployed, all, ids, queueConsumers, queueIds, partial };
}

async function resolveTargets(
  token: string,
  accountId: string,
  selected: string,
  input: { scope: TeardownScope; preview?: string; attached?: string[] },
  inventory: Inventory,
): Promise<{ targets: Target[]; confirm: string }> {
  if (input.scope === "environment") {
    if (input.preview) {
      if (!NAME.test(input.preview)) throw new Error("invalid_input");
      const known = inventory.previews.get(selected) ?? [];
      const match = known.find((row) => row.name === input.preview || row.id === input.preview);
      if (!match) throw new Error("not_found");
      return { targets: [{ script: selected, preview: match.name, kind: "preview" }], confirm: match.name };
    }
    const environments = await listEnvironments(token, accountId, selected);
    const row = environments.environments.find((item) => item.scriptName === selected);
    if (!row || row.isDefault) throw new Error("production_environment");
    return { targets: [{ script: selected, kind: "environment" }], confirm: selected };
  }

  const environments = await listEnvironments(token, accountId, selected);
  if (environments.status === "reconnect") throw new Error("reconnect");
  const rows = environments.environments.length ? environments.environments : [{ scriptName: selected, isDefault: true, environmentName: "production" }];
  const primary = rows.find((row) => row.isDefault)?.scriptName ?? selected;
  const targets: Target[] = rows.map((row) => ({ script: row.scriptName, kind: row.scriptName === primary ? "primary" : "environment" }));
  if (!targets.some((target) => target.script === selected)) targets.push({ script: selected, kind: "environment" });
  for (const name of input.attached ?? []) {
    if (!NAME.test(name) || targets.some((target) => target.script === name)) continue;
    if (!inventory.all.has(name)) continue;
    targets.push({ script: name, kind: "attached" });
  }
  return { targets, confirm: primary };
}

async function readDomains(token: string, accountId: string, scripts: Set<string>): Promise<{ id: string; hostname: string; service: string }[]> {
  const listed = await cfStatus<{ result?: { id?: string; hostname?: string; service?: string }[] }>(token, "GET", `/accounts/${accountId}/workers/domains`);
  if (listed.status !== 200) return [];
  return (listed.body?.result ?? [])
    .filter((row): row is { id: string; hostname: string; service: string } => Boolean(row.id && row.hostname && row.service && scripts.has(row.service)));
}

async function resourceName(token: string, accountId: string, resource: PlanResource): Promise<string> {
  const path =
    resource.kind === "d1"
      ? `/accounts/${accountId}/d1/database/${encodeURIComponent(resource.id)}`
      : resource.kind === "kv"
        ? `/accounts/${accountId}/storage/kv/namespaces/${encodeURIComponent(resource.id)}`
        : resource.kind === "hyperdrive"
          ? `/accounts/${accountId}/hyperdrive/configs/${encodeURIComponent(resource.id)}`
          : "";
  if (!path) return resource.id;
  const body = await cfStatus<{ result?: { name?: string; title?: string } }>(token, "GET", path).catch(() => null);
  return body?.body?.result?.name || body?.body?.result?.title || resource.id;
}

async function r2List(token: string, accountId: string, bucket: string, jurisdiction: string, cursor = ""): Promise<{ keys: string[]; cursor: string; truncated: boolean } | null> {
  const params = new URLSearchParams({ per_page: String(R2_LIST) });
  if (cursor) params.set("cursor", cursor);
  const response = await accountCall(token, "GET", `/accounts/${encodeURIComponent(accountId)}/r2/buckets/${encodeURIComponent(bucket)}/objects?${params}`, undefined, undefined, {
    "cf-r2-jurisdiction": jurisdiction || "default",
  });
  const parsed = (await response.json().catch(() => null)) as { result?: { key?: string }[]; result_info?: { cursor?: string; is_truncated?: boolean } } | null;
  if (!response.ok || !parsed) return null;
  const keys = (parsed.result ?? []).map((row) => row.key ?? "").filter(Boolean);
  const next = parsed.result_info?.cursor ?? "";
  return { keys, cursor: next, truncated: Boolean(parsed.result_info?.is_truncated && next) };
}

export async function planTeardown(
  token: string,
  accountId: string,
  selected: string,
  input: { scope: TeardownScope; preview?: string; attached?: string[] },
): Promise<TeardownPlan> {
  const inventory = await readInventory(token, accountId);
  const { targets, confirm } = await resolveTargets(token, accountId, selected, input, inventory);
  const targetHolders = [...inventory.holders.values()].filter(({ holder }) => isTarget(holder, targets));
  const resources = classifyResources({
    targets,
    holders: [...inventory.holders.values()],
    queueConsumers: inventory.queueConsumers,
    partial: inventory.partial,
  });

  await pool(resources, async (resource) => {
    resource.name = await resourceName(token, accountId, resource);
    if (resource.kind !== "r2" || resource.status !== "delete") return;
    const listed = await r2List(token, accountId, resource.id, resource.jurisdiction ?? "");
    if (!listed) return;
    if (listed.keys.length === 0) return;
    resource.status = "not_empty";
    resource.objects = listed.keys.length;
    resource.objectsMore = listed.truncated;
  });

  const scriptTargets = new Set(targets.filter((target) => !target.preview).map((target) => target.script));
  const domains = scriptTargets.size ? await readDomains(token, accountId, scriptTargets) : [];
  const workers: PlanWorker[] = targets.map((target) => {
    const calledBy = new Set<string>();
    if (!target.preview) {
      for (const { holder, bindings } of inventory.holders.values()) {
        if (isTarget(holder, targets)) continue;
        if (serviceTargets(bindings).includes(target.script)) calledBy.add(holderKey(holder).replace("#", " · preview "));
      }
    }
    return {
      script: target.script,
      ...(target.preview ? { preview: target.preview } : {}),
      kind: target.kind,
      previews: target.preview ? 0 : (inventory.previews.get(target.script)?.length ?? 0),
      calledBy: [...calledBy],
      domains: domains.filter((domain) => domain.service === target.script).map((domain) => domain.hostname),
    };
  });

  const account = new Map<string, PlanAccount>();
  const outbound = new Set<string>();
  for (const { bindings } of targetHolders) {
    for (const row of accountServices(bindings)) account.set(row.label, row);
    for (const service of serviceTargets(bindings)) {
      if (!targets.some((target) => !target.preview && target.script === service)) outbound.add(service);
    }
  }

  return {
    scope: input.scope,
    confirm,
    workers,
    resources,
    account: [...account.values()],
    outbound: [...outbound],
    partial: inventory.partial,
  };
}

async function cfDelete(token: string, path: string, extra?: HeadersInit): Promise<{ ok: boolean; status: number; error?: string }> {
  const response = await accountCall(token, "DELETE", path, undefined, undefined, extra);
  const parsed = (await response.json().catch(() => null)) as { success?: boolean; errors?: { code?: number; message?: string }[] } | null;
  if (response.status === 404) return { ok: true, status: 404 };
  if (response.ok && parsed?.success !== false) return { ok: true, status: response.status };
  if (response.status === 401 || response.status === 403) return { ok: false, status: response.status, error: "reconnect" };
  const message = parsed?.errors?.[0]?.message?.slice(0, 200) || `cloudflare_${response.status}`;
  return { ok: false, status: response.status, error: message };
}

async function emptyBucket(token: string, accountId: string, bucket: string, jurisdiction: string): Promise<{ ok: boolean; remaining?: number; error?: string }> {
  let budget = R2_DELETE_BUDGET;
  while (budget > 0) {
    const listed = await r2List(token, accountId, bucket, jurisdiction);
    if (!listed) return { ok: false, error: "list_failed" };
    if (listed.keys.length === 0) return { ok: true };
    const batch = listed.keys.slice(0, budget);
    const results = await pool(batch, (key) =>
      cfDelete(
        token,
        `/accounts/${encodeURIComponent(accountId)}/r2/buckets/${encodeURIComponent(bucket)}/objects/${key.split("/").map(encodeURIComponent).join("/")}`,
        { "cf-r2-jurisdiction": jurisdiction || "default" },
      ),
    10);
    budget -= batch.length;
    const failed = results.find((result) => !result.ok);
    if (failed) return { ok: false, error: failed.error ?? "delete_failed" };
  }
  const after = await r2List(token, accountId, bucket, jurisdiction);
  if (after && after.keys.length === 0) return { ok: true };
  return { ok: false, error: "partial_empty", remaining: after?.keys.length };
}

async function deleteResource(token: string, accountId: string, resource: { kind: ResourceKind; id: string; jurisdiction?: string }, inventory: Inventory) {
  const account = `/accounts/${encodeURIComponent(accountId)}`;
  switch (resource.kind) {
    case "d1":
      return cfDelete(token, `${account}/d1/database/${encodeURIComponent(resource.id)}`);
    case "kv":
      return cfDelete(token, `${account}/storage/kv/namespaces/${encodeURIComponent(resource.id)}`);
    case "r2":
      return cfDelete(token, `${account}/r2/buckets/${encodeURIComponent(resource.id)}`, { "cf-r2-jurisdiction": resource.jurisdiction || "default" });
    case "queue": {
      const id = inventory.queueIds.get(resource.id);
      if (!id) return { ok: true, status: 404 };
      return cfDelete(token, `${account}/queues/${encodeURIComponent(id)}`);
    }
    case "hyperdrive":
      return cfDelete(token, `${account}/hyperdrive/configs/${encodeURIComponent(resource.id)}`);
    case "vectorize":
      return cfDelete(token, `${account}/vectorize/v2/indexes/${encodeURIComponent(resource.id)}`);
  }
}

export type ExecuteInput = {
  scope: TeardownScope;
  preview?: string;
  attached?: string[];
  confirm: string;
  workers: { script: string; preview?: string }[];
  resources: { kind: ResourceKind; id: string; jurisdiction?: string }[];
  emptyBuckets: string[];
};

const KINDS = new Set<ResourceKind>(["d1", "kv", "r2", "queue", "hyperdrive", "vectorize"]);

export function parseExecute(body: Record<string, unknown>): ExecuteInput {
  const scope = body.scope === "project" || body.scope === "environment" ? body.scope : null;
  if (!scope) throw new Error("invalid_input");
  const preview = typeof body.preview === "string" && body.preview ? body.preview : undefined;
  if (preview && !NAME.test(preview)) throw new Error("invalid_input");
  const confirm = typeof body.confirm === "string" ? body.confirm : "";
  const attached = Array.isArray(body.attached) ? body.attached.filter((item): item is string => typeof item === "string" && NAME.test(item)).slice(0, 50) : [];
  const workers = (Array.isArray(body.workers) ? body.workers : []).slice(0, 100).flatMap((item) => {
    const row = item as { script?: unknown; preview?: unknown };
    const script = typeof row?.script === "string" && NAME.test(row.script) ? row.script : "";
    const p = typeof row?.preview === "string" && NAME.test(row.preview) ? row.preview : undefined;
    return script ? [{ script, ...(p ? { preview: p } : {}) }] : [];
  });
  const resources = (Array.isArray(body.resources) ? body.resources : []).slice(0, 200).flatMap((item) => {
    const row = item as { kind?: unknown; id?: unknown; jurisdiction?: unknown };
    const kind = typeof row?.kind === "string" && KINDS.has(row.kind as ResourceKind) ? (row.kind as ResourceKind) : null;
    const id = typeof row?.id === "string" && row.id.length > 0 && row.id.length <= 256 ? row.id : "";
    const jurisdiction = typeof row?.jurisdiction === "string" ? row.jurisdiction : undefined;
    return kind && id ? [{ kind, id, ...(jurisdiction ? { jurisdiction } : {}) }] : [];
  });
  const emptyBuckets = Array.isArray(body.emptyBuckets) ? body.emptyBuckets.filter((item): item is string => typeof item === "string").slice(0, 50) : [];
  return { scope, preview, attached, confirm, workers, resources, emptyBuckets };
}

// The client sends exactly what the user confirmed. Workers must be inside the resolved targets; each resource is
// re-checked against a fresh inventory and refused if anything outside the targets binds it. Already-gone items count
// as done, so Retry is safe after a partial run.
export async function executeTeardown(token: string, accountId: string, selected: string, input: ExecuteInput): Promise<{ results: TeardownResult[] }> {
  const inventory = await readInventory(token, accountId);
  let resolved: { targets: Target[]; confirm: string } | null = null;
  try {
    resolved = await resolveTargets(token, accountId, selected, input, inventory);
  } catch (error) {
    // Retry after the target itself is already gone: fall back to what the client confirmed.
    if (!(error instanceof Error) || (error.message !== "not_found" && error.message !== "production_environment")) throw error;
  }
  const targets: Target[] = resolved?.targets ?? input.workers.map((row) => ({ ...row, kind: row.preview ? "preview" : "environment" }));
  const confirm = resolved?.confirm ?? (input.preview || selected);
  if (input.confirm !== confirm) throw new Error("confirm_mismatch");

  const results: TeardownResult[] = [];
  const allowed = input.workers.filter((row) => targets.some((target) => target.script === row.script && (target.preview ?? "") === (row.preview ?? "")));

  const scriptTargets = new Set(allowed.filter((row) => !row.preview).map((row) => row.script));
  if (scriptTargets.size) {
    for (const domain of await readDomains(token, accountId, scriptTargets)) {
      const done = await cfDelete(token, `/accounts/${encodeURIComponent(accountId)}/workers/domains/${encodeURIComponent(domain.id)}`);
      results.push({ key: `domain:${domain.hostname}`, label: domain.hostname, ok: done.ok, ...(done.error ? { error: done.error } : {}) });
    }
  }

  for (const row of allowed) {
    const base = `/accounts/${encodeURIComponent(accountId)}/workers/workers/${encodeURIComponent(row.script)}/previews`;
    if (row.preview) {
      const id = inventory.previews.get(row.script)?.find((item) => item.name === row.preview)?.id ?? row.preview;
      const done = await cfDelete(token, `${base}/${encodeURIComponent(id)}`);
      results.push({ key: `preview:${row.script}#${row.preview}`, label: `${row.preview} preview`, ok: done.ok, ...(done.error ? { error: done.error } : {}) });
      continue;
    }
    // Previews first so a preview-only Worker (absent from /workers/scripts) is empty before its record goes.
    for (const item of inventory.previews.get(row.script) ?? []) await cfDelete(token, `${base}/${encodeURIComponent(item.id)}`);
    let done = await cfDelete(token, `/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(row.script)}?force=true`);
    const id = inventory.ids.get(row.script);
    if (done.ok && id && !inventory.deployed.has(row.script)) {
      done = await cfDelete(token, `/accounts/${encodeURIComponent(accountId)}/workers/workers/${encodeURIComponent(id)}`);
    }
    results.push({ key: `worker:${row.script}`, label: row.script, ok: done.ok, ...(done.error ? { error: done.error } : {}) });
  }

  const holders = [...inventory.holders.values()];
  const targetKeys = new Set(
    holders.filter(({ holder }) => isTarget(holder, targets)).flatMap(({ bindings }) => boundResources(bindings).map((item) => resourceKey(item.kind, item.id))),
  );
  const targetsGone = !holders.some(({ holder }) => isTarget(holder, targets));
  const deletedWorkers = new Set(results.filter((row) => row.ok && row.key.startsWith("worker:")).map((row) => row.key.slice(7)));
  const deletedPreviews = new Set(results.filter((row) => row.ok && row.key.startsWith("preview:")).map((row) => row.key.slice(8)));
  for (const resource of input.resources) {
    const key = resourceKey(resource.kind, resource.id);
    const label = `${resource.kind.toUpperCase()} ${resource.id}`;
    const users = holders.filter(({ holder, bindings }) => {
      if (isTarget(holder, targets)) return false;
      if (deletedWorkers.has(holder.script) || deletedPreviews.has(holderKey(holder))) return false;
      return boundResources(bindings).some((item) => resourceKey(item.kind, item.id) === key);
    });
    const consumers = resource.kind === "queue" ? (inventory.queueConsumers.get(resource.id) ?? []).filter((script) => !isTarget({ script }, targets) && !deletedWorkers.has(script)) : [];
    // Only resources the targets bind. On a retry after the targets are already gone, an orphan with no users is allowed.
    if (!targetKeys.has(key) && !targetsGone) {
      results.push({ key, label, ok: false, error: "not_in_plan" });
      continue;
    }
    if (users.length || consumers.length) {
      results.push({ key, label, ok: false, error: "in_use" });
      continue;
    }
    if (inventory.partial) {
      results.push({ key, label, ok: false, error: "unverified" });
      continue;
    }
    if (resource.kind === "r2" && input.emptyBuckets.includes(resource.id)) {
      const emptied = await emptyBucket(token, accountId, resource.id, resource.jurisdiction ?? "");
      if (!emptied.ok) {
        results.push({ key, label, ok: false, error: emptied.error, ...(emptied.remaining !== undefined ? { remaining: emptied.remaining } : {}) });
        continue;
      }
    }
    const done = await deleteResource(token, accountId, resource, inventory);
    results.push({ key, label, ok: done.ok, ...(done.error ? { error: done.error } : {}) });
  }
  return { results };
}
