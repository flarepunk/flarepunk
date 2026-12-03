import { accountCall, accountJson } from "./cf-account.ts";
import { inheritBindings } from "./services.ts";

const SCRIPT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
const BINDING = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const COMPAT = /^\d{4}-\d{2}-\d{2}$/;
const VALUE_CAP = 32_768;

type BindingRecord = Record<string, unknown>;

export type RateLimitInput = { name: string; limit: number; period: number; namespaceId?: string };

export type WorkerConfigRequest =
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
  | { script: string; op: "ratelimit.set"; limits: RateLimitInput[] };

export function parseConfigRequest(body: Record<string, unknown>): WorkerConfigRequest {
  const script = String(body.script ?? "").trim();
  if (!SCRIPT.test(script)) throw new Error("invalid_input");
  const op = String(body.op ?? "");
  if (op === "variable.put") return { script, op, name: bindingName(body.name), value: textValue(body.value, true) };
  if (op === "variable.delete") return { script, op, name: bindingName(body.name) };
  if (op === "secret.put") return { script, op, name: bindingName(body.name), value: textValue(body.value, false) };
  if (op === "secret.delete") return { script, op, name: bindingName(body.name) };
  if (op === "cron.set") return { script, op, crons: cronList(body.crons) };
  if (op === "logs") return { script, op, enabled: flag(body.enabled) };
  if (op === "placement") return { script, op, enabled: flag(body.enabled) };
  if (op === "nodejs") return { script, op, enabled: flag(body.enabled) };
  if (op === "cpu") return { script, op, cpuMs: cpuMsOf(body.cpuMs) };
  if (op === "compat") return { script, op, date: compatDate(body.date) };
  if (op === "ratelimit.set") return { script, op, limits: rateLimitsOf(body.limits) };
  throw new Error("invalid_input");
}

export function bindingNameOk(name: string): boolean {
  return BINDING.test(name);
}

export function cronOk(expression: string): boolean {
  const parts = expression.trim().split(/\s+/);
  return parts.length === 5 && parts.every((part) => /^[\x21-\x7E]+$/.test(part));
}

export function placementSettings(enabled: boolean): { placement: { mode: "smart" } | Record<string, never> } {
  return enabled ? { placement: { mode: "smart" } } : { placement: {} };
}

export function flagsWithNodejs(flags: string[] | undefined, enabled: boolean): string[] {
  const next = (flags ?? []).filter((flag) => flag !== "nodejs_compat" && flag !== "nodejs_compat_v2");
  if (enabled) next.push("nodejs_compat");
  return next;
}

export function nextNamespaceId(used: Iterable<string>): string {
  const taken = new Set([...used].map(String));
  for (let id = 1001; id <= 9999; id += 1) {
    const value = String(id);
    if (!taken.has(value)) return value;
  }
  return String(Date.now() % 1_000_000_000);
}

export function mergeVariable(existing: BindingRecord[], name: string, value: string): BindingRecord[] {
  return replaceNamed(existing, name, { type: "plain_text", name, text: value });
}

export function dropNamedBinding(existing: BindingRecord[], name: string): BindingRecord[] {
  return inheritBindings(existing.filter((row) => String(row.name ?? "") !== name));
}

export function mergeRateLimits(existing: BindingRecord[], limits: RateLimitInput[]): BindingRecord[] {
  const without = existing.filter((row) => !isRateLimitType(row.type));
  const used = new Set<string>();
  const rows: BindingRecord[] = [];
  for (const limit of limits) {
    const namespaceId = limit.namespaceId && !used.has(limit.namespaceId) ? limit.namespaceId : nextNamespaceId(used);
    used.add(namespaceId);
    rows.push({
      type: "ratelimit",
      name: limit.name,
      namespace_id: namespaceId,
      simple: { limit: limit.limit, period: limit.period },
    });
  }
  return [...inheritBindings(without), ...rows];
}

export async function readWorkerVars(token: string, accountId: string, script: string): Promise<{ name: string; value: string }[]> {
  const settings = await readSettings(token, accountId, script);
  const vars: { name: string; value: string }[] = [];
  for (const row of settings.bindings) {
    const type = String(row.type ?? "");
    const name = String(row.name ?? "").trim();
    if (!name || (type !== "plain_text" && type !== "json")) continue;
    vars.push({ name, value: varValue(row) });
  }
  return vars;
}

export async function applyWorkerConfig(token: string, accountId: string, request: WorkerConfigRequest): Promise<void> {
  const path = settingsPath(accountId, request.script);
  if (request.op === "variable.put") {
    const settings = await readSettings(token, accountId, request.script);
    assertUnbound(settings.bindings, request.name, "secret");
    await patchSettings(token, path, { bindings: mergeVariable(settings.bindings, request.name, request.value) });
    return;
  }
  if (request.op === "variable.delete") {
    const settings = await readSettings(token, accountId, request.script);
    await patchSettings(token, path, { bindings: dropNamedBinding(settings.bindings, request.name) });
    return;
  }
  if (request.op === "secret.put") {
    const settings = await readSettings(token, accountId, request.script);
    assertUnbound(settings.bindings, request.name, "variable");
    await writeSecret(token, accountId, request.script, request.name, request.value);
    return;
  }
  if (request.op === "secret.delete") {
    await deleteSecret(token, accountId, request.script, request.name);
    return;
  }
  if (request.op === "cron.set") {
    await writeCrons(token, accountId, request.script, request.crons);
    return;
  }
  if (request.op === "logs") {
    await patchSettings(token, path, {
      observability: { enabled: request.enabled, logs: { enabled: request.enabled, invocation_logs: request.enabled } },
    });
    return;
  }
  if (request.op === "placement") {
    await patchSettings(token, path, placementSettings(request.enabled));
    return;
  }
  if (request.op === "nodejs") {
    const settings = await readSettings(token, accountId, request.script);
    await patchSettings(token, path, { compatibility_flags: flagsWithNodejs(settings.compatibility_flags, request.enabled) });
    return;
  }
  if (request.op === "cpu") {
    await patchSettings(token, path, { limits: { cpu_ms: request.cpuMs } });
    return;
  }
  if (request.op === "compat") {
    await patchSettings(token, path, { compatibility_date: request.date });
    return;
  }
  const settings = await readSettings(token, accountId, request.script);
  await patchSettings(token, path, { bindings: mergeRateLimits(settings.bindings, request.limits) });
}

type ScriptSettings = { bindings: BindingRecord[]; compatibility_flags?: string[] };

async function readSettings(token: string, accountId: string, script: string): Promise<ScriptSettings> {
  const current = await accountJson<ScriptSettings>(token, "GET", settingsPath(accountId, script), undefined, "reconnect");
  return {
    bindings: Array.isArray(current?.bindings) ? current.bindings : [],
    compatibility_flags: Array.isArray(current?.compatibility_flags) ? current.compatibility_flags.map(String) : [],
  };
}

async function patchSettings(token: string, path: string, settings: Record<string, unknown>): Promise<void> {
  const form = new FormData();
  form.set("settings", JSON.stringify(settings));
  const response = await accountCall(token, "PATCH", path, form);
  await readCf(response, "bind_failed");
}

async function writeSecret(token: string, accountId: string, script: string, name: string, value: string): Promise<void> {
  const response = await accountCall(
    token,
    "PUT",
    `/accounts/${accountId}/workers/scripts/${encodeURIComponent(script)}/secrets`,
    JSON.stringify({ name, text: value, type: "secret_text" }),
    "application/json",
  );
  await readCf(response, "bind_failed");
}

async function deleteSecret(token: string, accountId: string, script: string, name: string): Promise<void> {
  const response = await accountCall(
    token,
    "DELETE",
    `/accounts/${accountId}/workers/scripts/${encodeURIComponent(script)}/secrets/${encodeURIComponent(name)}`,
  );
  if (response.status === 404) return;
  await readCf(response, "bind_failed");
}

async function writeCrons(token: string, accountId: string, script: string, crons: string[]): Promise<void> {
  const path = `/accounts/${accountId}/workers/scripts/${encodeURIComponent(script)}/schedules`;
  const body = crons.map((cron) => ({ cron }));
  try {
    await accountJson(token, "PUT", path, body, "reconnect");
  } catch (error) {
    if (error instanceof Error && error.message === "reconnect") throw error;
    await accountJson(token, "PUT", path, { schedules: body }, "reconnect");
  }
}

async function readCf(response: Response, failed: string): Promise<void> {
  const parsed = (await response.json().catch(() => null)) as { success?: boolean; errors?: { code?: number; message?: string }[] } | null;
  if (response.status === 401 || response.status === 403) throw new Error("reconnect");
  if (response.status === 400) throw new Error("invalid_input");
  if (!response.ok || parsed?.success === false) {
    const error = parsed?.errors?.[0];
    console.error("worker_config_failed", response.status, error?.code ?? "", (error?.message ?? "").slice(0, 200));
    throw new Error(failed);
  }
}

function settingsPath(accountId: string, script: string): string {
  return `/accounts/${accountId}/workers/scripts/${encodeURIComponent(script)}/settings`;
}

function replaceNamed(existing: BindingRecord[], name: string, next: BindingRecord): BindingRecord[] {
  return [...inheritBindings(existing.filter((row) => String(row.name ?? "") !== name)), next];
}

function assertUnbound(bindings: BindingRecord[], name: string, kind: "secret" | "variable"): void {
  const row = bindings.find((item) => String(item.name ?? "") === name);
  if (!row) return;
  const type = String(row.type ?? "");
  const secret = type === "secret_text" || type === "secret_key" || type === "secrets_store_secret";
  if (kind === "secret" && secret) throw new Error("conflict");
  if (kind === "variable" && (type === "plain_text" || type === "json")) throw new Error("conflict");
}

function isRateLimitType(type: unknown): boolean {
  return String(type ?? "").toLowerCase().replace(/[_-]/g, "") === "ratelimit";
}

function varValue(row: BindingRecord): string {
  if (String(row.type ?? "") === "json") {
    if (row.json == null) return "";
    return typeof row.json === "string" ? row.json : JSON.stringify(row.json);
  }
  return typeof row.text === "string" ? row.text : "";
}

function bindingName(value: unknown): string {
  const name = String(value ?? "").trim();
  if (!BINDING.test(name)) throw new Error("invalid_input");
  return name;
}

function textValue(value: unknown, allowEmpty: boolean): string {
  if (typeof value !== "string") throw new Error("invalid_input");
  if (value.length > VALUE_CAP) throw new Error("invalid_input");
  if (!allowEmpty && !value) throw new Error("invalid_input");
  return value;
}

function flag(value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error("invalid_input");
  return value;
}

function cpuMsOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 5 || value > 30_000) throw new Error("invalid_input");
  return value;
}

function compatDate(value: unknown): string {
  const date = String(value ?? "").trim();
  if (!COMPAT.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) throw new Error("invalid_input");
  return date;
}

function cronList(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error("invalid_input");
  const crons: string[] = [];
  const seen = new Set<string>();
  for (const row of value) {
    const cron = String(row ?? "").trim();
    if (!cronOk(cron) || seen.has(cron)) throw new Error("invalid_input");
    seen.add(cron);
    crons.push(cron);
  }
  return crons;
}

function rateLimitsOf(value: unknown): RateLimitInput[] {
  if (!Array.isArray(value)) throw new Error("invalid_input");
  if (value.length > 8) throw new Error("invalid_input");
  const seen = new Set<string>();
  const limits: RateLimitInput[] = [];
  for (const row of value) {
    if (!row || typeof row !== "object") throw new Error("invalid_input");
    const item = row as Record<string, unknown>;
    const name = bindingName(item.name);
    if (seen.has(name)) throw new Error("invalid_input");
    seen.add(name);
    const limit = item.limit;
    const period = item.period;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 1_000_000_000) throw new Error("invalid_input");
    if (period !== 10 && period !== 60) throw new Error("invalid_input");
    const namespaceId = typeof item.namespaceId === "string" && item.namespaceId.trim() ? item.namespaceId.trim() : undefined;
    limits.push({ name, limit, period, namespaceId });
  }
  return limits;
}
