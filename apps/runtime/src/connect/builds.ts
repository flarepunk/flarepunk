import { cfStatus } from "./cf.ts";

const PAGE = 100;
const PAGE_CAP = 5;
const TAG = /^[A-Za-z0-9_-]{1,128}$/;
const IN_PROGRESS = new Set(["queued", "running", "initializing"]);

export type CurrentBuild = {
  status: "idle" | "running" | "reconnect" | "unavailable";
  source: "builds" | "preview" | null;
  branch: string | null;
  phase: string | null;
  updatedAt: string | null;
};

type ScriptRow = {
  id?: string;
  name?: string;
  tag?: string;
  external_script_id?: string;
  worker_tag?: string;
};

type BuildBody = {
  status?: string;
  build_outcome?: string;
  branch?: string;
  phase?: string;
  startedAt?: string;
  started_at?: string;
  created_on?: string;
  initializing_on?: string;
  running_on?: string;
  stopped_on?: string;
  modified_on?: string;
  preview_url?: string;
  build_uuid?: string;
  build_trigger_metadata?: {
    branch?: string;
    deploy_command?: string;
    commit_hash?: string;
    commit_message?: string;
    author?: string;
    build_trigger_source?: string;
  };
  trigger?: { branch?: string; deploy_command?: string; trigger_name?: string; branch_includes?: string[]; branch_excludes?: string[] };
};

type ActiveBuild = {
  branch: string | null;
  phase: string;
  updatedAt: string | null;
};

export async function currentBuild(token: string, accountId: string, scriptName: string): Promise<CurrentBuild> {
  const tag = await workerTag(token, accountId, scriptName);
  if (tag === "reconnect" || tag === "unavailable") return none(tag);
  const response = await cfStatus<{ result?: unknown }>(token, "GET", `/accounts/${accountId}/builds/workers/${encodeURIComponent(tag)}/builds`);
  if (response.status === 401 || response.status === 403) return none("reconnect");
  if (response.status !== 200) return none("unavailable");
  const active = buildRows(response.body?.result)
    .map(toActive)
    .filter((row): row is ActiveBuild => Boolean(row))
    .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
  const latest = active[0];
  if (!latest) return none("idle");
  return { status: "running", source: "builds", branch: latest.branch, phase: latest.phase, updatedAt: latest.updatedAt };
}

function none(status: "idle" | "reconnect" | "unavailable"): CurrentBuild {
  return { status, source: null, branch: null, phase: null, updatedAt: null };
}

export type LatestBuild = {
  status: "ok" | "none" | "reconnect" | "unavailable";
  outcome: "success" | "fail" | "skipped" | "cancelled" | "terminated" | "running" | "queued" | null;
  durationMs: number | null;
  commit: string | null;
  commitMessage: string | null;
  author: string | null;
  trigger: string | null;
};

const latestCache = new Map<string, { at: number; body: LatestBuild }>();
const LATEST_TTL_MS = 60_000;

export async function latestBuild(token: string, accountId: string, scriptName: string): Promise<LatestBuild> {
  const key = `${accountId}:${scriptName}`;
  const hit = latestCache.get(key);
  if (hit && Date.now() - hit.at < LATEST_TTL_MS) return hit.body;
  const empty: LatestBuild = { status: "unavailable", outcome: null, durationMs: null, commit: null, commitMessage: null, author: null, trigger: null };
  const tag = await workerTag(token, accountId, scriptName);
  if (tag === "reconnect" || tag === "unavailable") {
    const body: LatestBuild = { ...empty, status: tag };
    latestCache.set(key, { at: Date.now(), body });
    return body;
  }
  const listed = await cfStatus<{ result?: unknown }>(token, "GET", `/accounts/${accountId}/builds/workers/${encodeURIComponent(tag)}/builds`);
  if (listed.status === 401 || listed.status === 403) {
    const body = { ...empty, status: "reconnect" as const };
    latestCache.set(key, { at: Date.now(), body });
    return body;
  }
  if (listed.status === 404) {
    const body = { ...empty, status: "none" as const };
    latestCache.set(key, { at: Date.now(), body });
    return body;
  }
  if (listed.status !== 200) {
    latestCache.set(key, { at: Date.now(), body: empty });
    return empty;
  }
  const rows = buildRows(listed.body?.result).slice().sort((a, b) => (startedAtOf(b) ?? "").localeCompare(startedAtOf(a) ?? ""));
  const first = rows[0];
  if (!first) {
    const body = { ...empty, status: "none" as const };
    latestCache.set(key, { at: Date.now(), body });
    return body;
  }
  let row = first;
  const uuid = (first.build_uuid || "").trim();
  if (UUID.test(uuid)) {
    const detail = await cfStatus<{ result?: BuildBody }>(token, "GET", `/accounts/${accountId}/builds/builds/${encodeURIComponent(uuid)}`);
    if (detail.status === 200 && detail.body?.result) row = { ...first, ...detail.body.result };
  }
  const body = toLatest(row);
  latestCache.set(key, { at: Date.now(), body });
  return body;
}

function toLatest(row: BuildBody): LatestBuild {
  const status = (row.status || "").trim().toLowerCase();
  const outcomeRaw = (row.build_outcome || "").trim().toLowerCase();
  let outcome: LatestBuild["outcome"] = null;
  if (status === "queued") outcome = "queued";
  else if (IN_PROGRESS.has(status)) outcome = "running";
  else if (outcomeRaw === "success" || outcomeRaw === "fail" || outcomeRaw === "skipped" || outcomeRaw === "cancelled" || outcomeRaw === "terminated") {
    outcome = outcomeRaw;
  } else if (status === "stopped" && !outcomeRaw) outcome = "success";
  const meta = row.build_trigger_metadata;
  const commit = (meta?.commit_hash || "").trim() || null;
  const commitMessage = (meta?.commit_message || "").trim() || null;
  const author = (meta?.author || "").trim() || null;
  const trigger = (meta?.build_trigger_source || "").trim() || null;
  const start = Date.parse(row.running_on || row.initializing_on || row.created_on || "");
  const stopRaw = row.stopped_on || (IN_PROGRESS.has(status) ? new Date().toISOString() : "");
  const stop = Date.parse(stopRaw);
  const durationMs = Number.isFinite(start) && Number.isFinite(stop) && stop >= start ? stop - start : null;
  return { status: "ok", outcome, durationMs, commit, commitMessage, author, trigger };
}

export type BuildGitRepository = {
  provider: "github" | "artifacts";
  namespace: string | null;
  repoName: string;
  repoFullName: string;
  productionBranch: string;
};

export type WorkerGitBinding = {
  scriptName: string;
  repo: BuildGitRepository;
};

// GET /accounts/{id}/builds/workers/{tag} — same git_repository Cloudflare dashboard Settings > Builds shows.
export async function readWorkerGitRepository(
  token: string,
  accountId: string,
  scriptName: string,
): Promise<BuildGitRepository | "reconnect" | "unavailable" | null> {
  const tag = await workerTag(token, accountId, scriptName);
  if (tag === "reconnect" || tag === "unavailable") return tag;
  const response = await cfStatus<{ result?: unknown }>(token, "GET", `/accounts/${accountId}/builds/workers/${encodeURIComponent(tag)}`);
  if (response.status === 401 || response.status === 403) return "reconnect";
  if (response.status === 404) return null;
  if (response.status !== 200) return "unavailable";
  return parseGitRepository(response.body?.result ?? response.body);
}

const OCCUPANCY_CAP = 50;
const OCCUPANCY_CHUNK = 6;

// Account-wide reverse index: Worker -> git_repository. N+1 on Builds; cap and chunk so launch stays usable.
export async function listWorkerGitRepositories(
  token: string,
  accountId: string,
): Promise<WorkerGitBinding[] | "reconnect" | "unavailable"> {
  const scripts: { name: string; tag: string }[] = [];
  for (let page = 1; page <= PAGE_CAP && scripts.length < OCCUPANCY_CAP; page += 1) {
    const response = await cfStatus<{ result?: ScriptRow[]; result_info?: { total_count?: number } }>(
      token,
      "GET",
      `/accounts/${accountId}/workers/scripts?per_page=${PAGE}&page=${page}`,
    );
    if (response.status === 401 || response.status === 403) return "reconnect";
    if (response.status !== 200) return "unavailable";
    const rows = response.body?.result ?? [];
    for (const row of rows) {
      if (scripts.length >= OCCUPANCY_CAP) break;
      const name = (row.id || row.name || "").trim();
      const tag = (row.tag || row.external_script_id || row.worker_tag || "").trim();
      if (!name || !TAG.test(tag)) continue;
      scripts.push({ name, tag });
    }
    const total = response.body?.result_info?.total_count;
    if (rows.length < PAGE || (typeof total === "number" && page * PAGE >= total)) break;
  }
  const bindings: WorkerGitBinding[] = [];
  for (let index = 0; index < scripts.length; index += OCCUPANCY_CHUNK) {
    const chunk = scripts.slice(index, index + OCCUPANCY_CHUNK);
    const rows = await Promise.all(
      chunk.map(async (script) => {
        const response = await cfStatus<{ result?: unknown }>(token, "GET", `/accounts/${accountId}/builds/workers/${encodeURIComponent(script.tag)}`);
        return { script, response };
      }),
    );
    for (const row of rows) {
      if (row.response.status === 401 || row.response.status === 403) return "reconnect";
      if (row.response.status !== 200) continue;
      const repo = parseGitRepository(row.response.body?.result ?? row.response.body);
      if (repo) bindings.push({ scriptName: row.script.name, repo });
    }
  }
  return bindings;
}

function parseGitRepository(result: unknown): BuildGitRepository | null {
  if (!result || typeof result !== "object") return null;
  const record = result as Record<string, unknown>;
  const git = record.git_repository && typeof record.git_repository === "object" ? (record.git_repository as Record<string, unknown>) : record.provider_type ? record : null;
  if (!git) return null;
  const kind = text(git.provider_type).toLowerCase();
  if (kind === "gitlab" || kind === "gitlab_internal") return null;
  const provider: "github" | "artifacts" | null = kind === "github" ? "github" : kind === "origin" ? "artifacts" : null;
  if (!provider) return null;
  const repoName = text(git.repo_name);
  if (!repoName) return null;
  const account = text(git.provider_account_name) || text(git.provider_account_id);
  const repoFullName = repoName.includes("/") ? repoName : provider === "github" && account ? `${account}/${repoName}` : repoName;
  const shortName = repoFullName.includes("/") ? (repoFullName.split("/").pop() ?? repoName) : repoName;
  const productionBranch = text(git.branch) || "main";
  return {
    provider,
    namespace: account || null,
    repoName: shortName,
    repoFullName,
    productionBranch,
  };
}

export async function workerTag(token: string, accountId: string, scriptName: string): Promise<string | "reconnect" | "unavailable"> {
  for (let page = 1; page <= PAGE_CAP; page += 1) {
    const response = await cfStatus<{ result?: ScriptRow[]; result_info?: { total_count?: number } }>(
      token,
      "GET",
      `/accounts/${accountId}/workers/scripts?per_page=${PAGE}&page=${page}`,
    );
    if (response.status === 401 || response.status === 403) return "reconnect";
    if (response.status !== 200) return "unavailable";
    const rows = response.body?.result ?? [];
    const match = rows.find((row) => (row.id || row.name) === scriptName);
    if (match) {
      const tag = (match.tag || match.external_script_id || match.worker_tag || "").trim();
      return TAG.test(tag) ? tag : "unavailable";
    }
    const total = response.body?.result_info?.total_count;
    if (rows.length < PAGE || (typeof total === "number" && page * PAGE >= total)) return "unavailable";
  }
  return "unavailable";
}

function buildRows(result: unknown): BuildBody[] {
  if (Array.isArray(result)) return result as BuildBody[];
  if (result && typeof result === "object" && Array.isArray((result as { builds?: unknown }).builds)) {
    return (result as { builds: BuildBody[] }).builds;
  }
  return [];
}

function toActive(row: BuildBody): ActiveBuild | null {
  const status = (row.status || "").trim().toLowerCase();
  if (!IN_PROGRESS.has(status)) return null;
  return { branch: branchOf(row), phase: phaseOf(status, row.phase), updatedAt: startedAtOf(row) };
}

function branchOf(row: BuildBody): string | null {
  const branch = (row.branch || row.build_trigger_metadata?.branch || row.trigger?.branch || "").trim();
  return branch || null;
}

function startedAtOf(row: BuildBody): string | null {
  const at = (row.startedAt || row.started_at || row.running_on || row.initializing_on || row.created_on || "").trim();
  return at || null;
}

function phaseOf(status: string, phase: string | undefined): string {
  const explicit = (phase || "").trim();
  if (explicit && explicit.toLowerCase() !== status) return explicit;
  if (status === "queued") return "Queued";
  if (status === "initializing") return "Initializing";
  return "Running";
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type WorkerTrigger = {
  uuid: string;
  name: string;
  branchIncludes: string[];
  branchExcludes: string[];
  deployCommand: string;
  buildCommand: string;
  buildTokenUuid: string | null;
  repoConnectionUuid: string | null;
};

export type BuildBranch = {
  name: string;
  url: string | null;
  updatedAt: string | null;
};

export async function listWorkerTriggers(token: string, accountId: string, tag: string): Promise<WorkerTrigger[] | "reconnect" | "unavailable"> {
  const response = await cfStatus<{ result?: unknown }>(token, "GET", `/accounts/${accountId}/builds/workers/${encodeURIComponent(tag)}/triggers`);
  if (response.status === 401 || response.status === 403) return "reconnect";
  // A worker with no Builds config 404s. Callers can create a trigger; that is not an outage.
  if (response.status === 404) return [];
  if (response.status !== 200) return "unavailable";
  return triggerRows(response.body?.result).map(toTrigger).filter((row): row is WorkerTrigger => Boolean(row));
}

// Branch names and preview URLs from Workers Builds. List responses often omit preview_url
// (Get build by UUID is the documented place it appears). Unverified against a live account.
export async function listBuildBranches(token: string, accountId: string, scriptName: string): Promise<BuildBranch[] | "reconnect" | "unavailable"> {
  const tag = await workerTag(token, accountId, scriptName);
  if (tag === "reconnect" || tag === "unavailable") return tag;
  const [history, named] = await Promise.all([
    cfStatus<{ result?: unknown }>(token, "GET", `/accounts/${accountId}/builds/workers/${encodeURIComponent(tag)}/builds`),
    cfStatus<{ result?: unknown }>(token, "GET", `/accounts/${accountId}/builds/workers/${encodeURIComponent(tag)}/previews`),
  ]);
  if (history.status === 401 || history.status === 403 || named.status === 401 || named.status === 403) return "reconnect";
  const historyOk = history.status === 200 || history.status === 404;
  const namedOk = named.status === 200 || named.status === 404;
  if (!historyOk && !namedOk) return "unavailable";
  const byBranch = new Map<string, BuildBranch>();
  if (named.status === 200) {
    for (const row of objectRows(named.body?.result)) {
      const name = text(row.branch || row.name);
      if (!name) continue;
      byBranch.set(name, { name, url: https(row.preview_url || row.url), updatedAt: text(row.modified_on || row.created_on) });
    }
  }
  const enrich: { name: string; uuid: string }[] = [];
  if (history.status === 200) {
    for (const row of buildRows(history.body?.result)) {
      if (!previewBuild(row)) continue;
      const name = branchOf(row);
      if (!name) continue;
      const url = https(row.preview_url);
      const updatedAt = startedAtOf(row);
      const current = byBranch.get(name);
      if (!current || (url && !current.url) || (updatedAt && updatedAt > (current.updatedAt ?? ""))) {
        byBranch.set(name, { name, url: url || current?.url || null, updatedAt: updatedAt || current?.updatedAt || null });
      }
      const uuid = text(row.build_uuid);
      if (!byBranch.get(name)?.url && uuid && UUID.test(uuid)) enrich.push({ name, uuid });
    }
  }
  await enrichUrls(token, accountId, byBranch, enrich.slice(0, 5));
  return [...byBranch.values()];
}

async function enrichUrls(token: string, accountId: string, byBranch: Map<string, BuildBranch>, pending: { name: string; uuid: string }[]): Promise<void> {
  await Promise.all(
    pending.map(async ({ name, uuid }) => {
      const current = byBranch.get(name);
      if (!current || current.url) return;
      const response = await cfStatus<{ result?: { preview_url?: string } }>(token, "GET", `/accounts/${accountId}/builds/builds/${encodeURIComponent(uuid)}`);
      if (response.status !== 200) return;
      const url = https(response.body?.result?.preview_url);
      if (url) byBranch.set(name, { ...current, url });
    }),
  );
}

function previewBuild(row: BuildBody): boolean {
  const deploy = (row.trigger?.deploy_command || row.build_trigger_metadata?.deploy_command || "").toLowerCase();
  if (deploy.includes("preview")) return true;
  const name = (row.trigger?.trigger_name || "").toLowerCase();
  if (name.includes("preview")) return true;
  if (text(row.preview_url)) return true;
  const includes = row.trigger?.branch_includes ?? [];
  const excludes = row.trigger?.branch_excludes ?? [];
  return includes.some((pattern) => pattern === "*" || pattern === "**") && excludes.length > 0;
}

function triggerRows(result: unknown): Record<string, unknown>[] {
  if (Array.isArray(result)) return result.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object");
  if (!result || typeof result !== "object") return [];
  const record = result as Record<string, unknown>;
  if (Array.isArray(record.triggers)) return record.triggers.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object");
  return Object.values(record).filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object" && !Array.isArray(row));
}

function toTrigger(row: Record<string, unknown>): WorkerTrigger | null {
  const uuid = text(row.trigger_uuid || row.uuid);
  if (!uuid || !TAG.test(uuid) && !UUID.test(uuid)) return null;
  const connection = row.repo_connection;
  const connectionUuid = connection && typeof connection === "object" ? text((connection as { repo_connection_uuid?: string }).repo_connection_uuid) : "";
  return {
    uuid,
    name: text(row.trigger_name || row.name),
    branchIncludes: stringList(row.branch_includes),
    branchExcludes: stringList(row.branch_excludes),
    deployCommand: text(row.deploy_command),
    buildCommand: text(row.build_command),
    buildTokenUuid: uuidOf(row.build_token_uuid),
    repoConnectionUuid: uuidOf(connectionUuid || row.repo_connection_uuid),
  };
}

function objectRows(result: unknown): Record<string, unknown>[] {
  if (Array.isArray(result)) return result.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object");
  if (result && typeof result === "object" && Array.isArray((result as { previews?: unknown }).previews)) {
    return ((result as { previews: unknown[] }).previews).filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object");
  }
  return [];
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim());
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function uuidOf(value: unknown): string | null {
  const uuid = text(value);
  return UUID.test(uuid) ? uuid : null;
}

function https(value: unknown): string | null {
  const raw = text(value);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}
