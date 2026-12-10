import { accountCall } from "./cf-account.ts";
import { cfStatus } from "./cf.ts";
import { previewName, publicHttps } from "./previews.ts";

const CAP = 100;
const VERSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MESSAGE_MAX = 1000;

export type DeploymentLane = "worker" | "preview";

export type DeploymentVersion = {
  versionId: string;
  percentage: number;
  url: string | null;
};

export type DeploymentRow = {
  id: string;
  createdOn: string | null;
  source: string | null;
  message: string | null;
  current: boolean;
  versions: DeploymentVersion[];
  url: string | null;
};

export type VersionUrls = {
  enabled: boolean;
  workersDev: boolean;
  pattern: string | null;
};

export type DeploymentsList = {
  status: "ok" | "unavailable" | "reconnect";
  lane: DeploymentLane;
  deployments: DeploymentRow[];
  versionUrls: VersionUrls | null;
  canRollback: boolean;
};

type RawDeployment = {
  id?: string;
  created_on?: string;
  source?: string;
  urls?: string[];
  annotations?: Record<string, string>;
  versions?: { version_id?: string; percentage?: number }[];
};

export function rawDeploymentList(result: unknown): unknown[] {
  if (Array.isArray(result)) return result;
  if (result && typeof result === "object" && Array.isArray((result as { deployments?: unknown }).deployments)) {
    return (result as { deployments: unknown[] }).deployments;
  }
  return [];
}

export function versionHref(versionId: string, pattern: string | null): string | null {
  if (!pattern?.startsWith("*") || !VERSION_ID.test(versionId)) return null;
  const prefix = versionId.split("-")[0];
  if (!prefix) return null;
  return publicHttps(`https://${prefix}${pattern.slice(1)}`);
}

export function mapDeployments(result: unknown, pattern: string | null): DeploymentRow[] {
  const rows: DeploymentRow[] = [];
  for (const item of rawDeploymentList(result).slice(0, CAP)) {
    if (!item || typeof item !== "object") continue;
    const raw = item as RawDeployment;
    const versions = (Array.isArray(raw.versions) ? raw.versions : [])
      .map((version) => {
        const versionId = String(version.version_id ?? "").trim();
        if (!versionId) return null;
        const percentage = Number(version.percentage);
        return {
          versionId,
          percentage: Number.isFinite(percentage) ? percentage : 0,
          url: versionHref(versionId, pattern),
        };
      })
      .filter((version): version is DeploymentVersion => Boolean(version));
    const id = String(raw.id ?? versions[0]?.versionId ?? "").trim();
    if (!id && versions.length === 0) continue;
    const url = firstHttps(raw.urls) ?? versions.find((version) => version.url)?.url ?? null;
    rows.push({
      id: id || `deploy-${rows.length}`,
      createdOn: raw.created_on ?? null,
      source: raw.annotations?.["workers/repo"] || raw.annotations?.repo || raw.source || null,
      message: raw.annotations?.["workers/message"] || null,
      current: rows.length === 0,
      versions,
      url,
    });
  }
  return rows;
}

export async function listDeployments(token: string, accountId: string, scriptName: string, preview: string | null): Promise<DeploymentsList> {
  if (preview) return listPreviewLane(token, accountId, scriptName, preview);
  return listWorkerLane(token, accountId, scriptName);
}

export async function rollbackDeployment(
  token: string,
  accountId: string,
  scriptName: string,
  versionId: string,
  message: string,
): Promise<{ ok: true } | { error: "reconnect" | "invalid_input" | "rollback_failed"; detail?: string }> {
  const id = versionId.trim();
  if (!VERSION_ID.test(id)) return { error: "invalid_input" };
  const note = message.trim().slice(0, MESSAGE_MAX);
  const annotations: Record<string, string> = { "workers/triggered_by": "rollback" };
  if (note) annotations["workers/message"] = note;
  const response = await accountCall(
    token,
    "POST",
    `/accounts/${accountId}/workers/scripts/${encodeURIComponent(scriptName)}/deployments`,
    JSON.stringify({
      strategy: "percentage",
      versions: [{ version_id: id, percentage: 100 }],
      annotations,
    }),
    "application/json",
  );
  if (response.status === 401 || response.status === 403) return { error: "reconnect" };
  if (response.ok) return { ok: true };
  return { error: "rollback_failed", detail: await cfMessage(response) };
}

export async function setVersionUrls(
  token: string,
  accountId: string,
  scriptName: string,
  enabled: boolean,
): Promise<{ ok: true; versionUrls: VersionUrls } | { error: "reconnect" | "unavailable" | "version_urls_failed"; detail?: string }> {
  const current = await accountCall(token, "GET", subdomainPath(accountId, scriptName));
  if (current.status === 401 || current.status === 403) return { error: "reconnect" };
  if (current.status !== 200) return { error: "unavailable" };
  const body = (await current.json().catch(() => null)) as { result?: { enabled?: boolean; previews_enabled?: boolean } } | null;
  const workersDev = body?.result?.enabled;
  if (typeof workersDev !== "boolean") return { error: "unavailable" };
  const response = await accountCall(
    token,
    "POST",
    subdomainPath(accountId, scriptName),
    JSON.stringify({ enabled: workersDev, previews_enabled: enabled }),
    "application/json",
  );
  if (response.status === 401 || response.status === 403) return { error: "reconnect" };
  if (!response.ok) return { error: "version_urls_failed", detail: await cfMessage(response) };
  const versionUrls = await readVersionUrls(token, accountId, scriptName);
  return { ok: true, versionUrls };
}

async function listWorkerLane(token: string, accountId: string, scriptName: string): Promise<DeploymentsList> {
  const [deployments, versionUrls] = await Promise.all([
    cfStatus<{ result?: unknown }>(token, "GET", `/accounts/${accountId}/workers/scripts/${encodeURIComponent(scriptName)}/deployments?per_page=${CAP}`),
    readVersionUrls(token, accountId, scriptName),
  ]);
  if (deployments.status === 401 || deployments.status === 403) {
    return { status: "reconnect", lane: "worker", deployments: [], versionUrls: null, canRollback: false };
  }
  if (deployments.status !== 200) {
    return { status: "unavailable", lane: "worker", deployments: [], versionUrls, canRollback: true };
  }
  const pattern = versionUrls.enabled ? versionUrls.pattern : null;
  return {
    status: "ok",
    lane: "worker",
    deployments: mapDeployments(deployments.body?.result, pattern),
    versionUrls,
    canRollback: true,
  };
}

async function listPreviewLane(token: string, accountId: string, scriptName: string, name: string): Promise<DeploymentsList> {
  const empty = (status: DeploymentsList["status"]): DeploymentsList => ({
    status,
    lane: "preview",
    deployments: [],
    versionUrls: null,
    canRollback: false,
  });
  const id = await resolvePreviewId(token, accountId, scriptName, name);
  if (id === "reconnect") return empty("reconnect");
  if (!id) return empty("unavailable");
  const deployments = await cfStatus<{ result?: unknown }>(
    token,
    "GET",
    `/accounts/${accountId}/workers/workers/${encodeURIComponent(scriptName)}/previews/${encodeURIComponent(id)}/deployments`,
  );
  if (deployments.status === 401 || deployments.status === 403) return empty("reconnect");
  if (deployments.status !== 200) return empty("unavailable");
  return {
    status: "ok",
    lane: "preview",
    deployments: mapDeployments(deployments.body?.result, null),
    versionUrls: null,
    canRollback: false,
  };
}

async function resolvePreviewId(token: string, accountId: string, scriptName: string, name: string): Promise<string | null | "reconnect"> {
  const listed = await cfStatus<{ result?: unknown }>(token, "GET", `/accounts/${accountId}/workers/workers/${encodeURIComponent(scriptName)}/previews`);
  if (listed.status === 401 || listed.status === 403) return "reconnect";
  const rows = previewRows(listed.status === 200 ? listed.body?.result : null);
  const hit = rows.find((row) => row.name === name || row.slug === name || row.id === name);
  if (hit?.id || hit?.name) return hit.id || hit.name || null;
  const direct = await cfStatus<{ result?: { id?: string; name?: string } }>(
    token,
    "GET",
    `/accounts/${accountId}/workers/workers/${encodeURIComponent(scriptName)}/previews/${encodeURIComponent(name)}`,
  );
  if (direct.status === 401 || direct.status === 403) return "reconnect";
  if (direct.status !== 200) return null;
  return direct.body?.result?.id || direct.body?.result?.name || name;
}

function previewRows(result: unknown): { id?: string; name?: string; slug?: string }[] {
  if (Array.isArray(result)) return result as { id?: string; name?: string; slug?: string }[];
  if (result && typeof result === "object" && Array.isArray((result as { previews?: unknown }).previews)) {
    return (result as { previews: { id?: string; name?: string; slug?: string }[] }).previews;
  }
  return [];
}

async function readVersionUrls(token: string, accountId: string, scriptName: string): Promise<VersionUrls> {
  const [subdomain, worker] = await Promise.all([
    cfStatus<{ result?: { enabled?: boolean; previews_enabled?: boolean } }>(token, "GET", subdomainPath(accountId, scriptName)),
    cfStatus<{ result?: { subdomain?: { previews_enabled?: boolean; preview_url_suffix?: string } } }>(
      token,
      "GET",
      `/accounts/${accountId}/workers/workers/${encodeURIComponent(scriptName)}`,
    ),
  ]);
  const workersDev = subdomain.body?.result?.enabled === true;
  const enabled = subdomain.body?.result?.previews_enabled === true || worker.body?.result?.subdomain?.previews_enabled === true;
  const suffix = worker.body?.result?.subdomain?.preview_url_suffix?.trim() ?? "";
  const pattern = enabled && suffix && !suffix.includes("*") && !suffix.includes(" ") ? `*${suffix}` : null;
  return { enabled, workersDev, pattern };
}

function subdomainPath(accountId: string, scriptName: string): string {
  return `/accounts/${accountId}/workers/scripts/${encodeURIComponent(scriptName)}/subdomain`;
}

function firstHttps(urls: string[] | undefined): string | null {
  for (const href of urls ?? []) {
    const safe = publicHttps(href);
    if (safe) return safe;
  }
  return null;
}

async function cfMessage(response: Response): Promise<string> {
  const parsed = (await response.json().catch(() => null)) as { errors?: { message?: string }[] } | null;
  const message = parsed?.errors?.[0]?.message?.trim() ?? "";
  return message.slice(0, 300);
}

export function previewQuery(value: string | null): string | null {
  if (!value) return null;
  return previewName(value);
}
