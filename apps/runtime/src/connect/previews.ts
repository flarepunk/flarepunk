import { listBuildBranches } from "./builds.ts";
import { cfStatus } from "./cf.ts";
import type { Health, ScanBinding } from "./scan.ts";

const NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;

export type PreviewRow = {
  id: string;
  name: string;
  slug: string;
  updatedOn: string | null;
  url: string | null;
  source?: "preview" | "build";
};

export type VersionUrl = {
  enabled: boolean;
  pattern: string | null;
};

export type PreviewList = {
  status: "ok" | "unavailable" | "reconnect";
  previews: PreviewRow[];
  versionUrl: VersionUrl;
};

export type PreviewBinding = ScanBinding & { note: string; productionTarget: string | null };

export type PreviewRead = {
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

type EnvBinding = {
  type?: string;
  name?: string;
  namespace_id?: string;
  id?: string;
  database_id?: string;
  bucket_name?: string;
  queue_name?: string;
  service?: string;
  class_name?: string;
  script_name?: string;
  namespace?: string;
  instance_name?: string;
  dataset?: string;
  pipeline?: string;
  stream?: string;
  index_name?: string;
  workflow_name?: string;
  certificate_id?: string;
  secret_name?: string;
  store_id?: string;
  app_id?: string;
  service_id?: string;
};

type PreviewBody = {
  id?: string;
  name?: string;
  slug?: string;
  urls?: string[];
  updated_on?: string;
  created_on?: string;
};

type DeploymentBody = {
  id?: string;
  urls?: string[];
  created_on?: string;
  source?: string;
  annotations?: Record<string, string>;
  env?: Record<string, EnvBinding>;
};

export function previewName(value: string): string | null {
  const name = value.trim();
  return NAME.test(name) ? name : null;
}

// Detail and status reads re-resolve a preview by name. Reuse a fresh list for a short window instead of
// re-listing previews and Builds on every switch. listPreviews (the picker) always refreshes this cache.
const LIST_TTL_MS = 30_000;
const listCache = new Map<string, { at: number; list: PreviewList }>();

async function cachedPreviews(token: string, accountId: string, scriptName: string): Promise<PreviewList> {
  const hit = listCache.get(`${accountId}:${scriptName}`);
  if (hit && Date.now() - hit.at < LIST_TTL_MS) return hit.list;
  return listPreviews(token, accountId, scriptName);
}

export async function listPreviews(token: string, accountId: string, scriptName: string): Promise<PreviewList> {
  const list = await listPreviewsFresh(token, accountId, scriptName);
  const key = `${accountId}:${scriptName}`;
  if (list.status === "ok") listCache.set(key, { at: Date.now(), list });
  else listCache.delete(key);
  return list;
}

async function listPreviewsFresh(token: string, accountId: string, scriptName: string): Promise<PreviewList> {
  const [response, versionUrl] = await Promise.all([
    cfStatus<{ result?: unknown }>(token, "GET", previewPath(accountId, scriptName)),
    readVersionUrl(token, accountId, scriptName),
  ]);
  if (response.status === 401 || response.status === 403) return { status: "reconnect", previews: [], versionUrl };
  const wranglerOk = response.status === 200;
  const wrangler = wranglerOk
    ? rows(response.body?.result)
        .map(toRow)
        .filter((row): row is PreviewRow => Boolean(row))
        .map((row) => ({ ...row, source: "preview" as const }))
    : [];
  const builds = await listBuildBranches(token, accountId, scriptName);
  if (builds === "reconnect") return { status: "reconnect", previews: [], versionUrl };
  const fromBuilds = builds === "unavailable" ? [] : builds.map(buildRow);
  // A failed wrangler list is not an empty picker unless Builds actually returned rows.
  if (!wranglerOk && fromBuilds.length === 0) return { status: "unavailable", previews: [], versionUrl };
  return { status: "ok", previews: mergePreviewRows(wrangler, fromBuilds), versionUrl };
}

export function mergePreviewRows(primary: PreviewRow[], extra: PreviewRow[]): PreviewRow[] {
  const merged: PreviewRow[] = [];
  const index = new Map<string, number>();
  const add = (row: PreviewRow) => {
    const keys = previewKeys(row);
    const hit = keys.map((key) => index.get(key)).find((value) => value !== undefined);
    if (hit === undefined) {
      const at = merged.length;
      merged.push(row);
      for (const key of keys) index.set(key, at);
      return;
    }
    const current = merged[hit];
    if (!current) return;
    merged[hit] = { ...current, url: current.url || row.url, updatedOn: current.updatedOn || row.updatedOn };
    for (const key of keys) index.set(key, hit);
  };
  for (const row of primary) add(row);
  for (const row of extra) add(row);
  return merged.sort((a, b) => (b.updatedOn ?? "").localeCompare(a.updatedOn ?? ""));
}

function buildRow(row: { name: string; url: string | null; updatedAt: string | null }): PreviewRow {
  return { id: row.name, name: row.name, slug: row.name, updatedOn: row.updatedAt, url: row.url, source: "build" };
}

function previewKeys(row: PreviewRow): string[] {
  const keys = [row.name, row.slug, row.id].map((value) => value.trim().toLowerCase()).filter(Boolean);
  if (row.url) {
    try {
      const url = new URL(row.url);
      url.hash = "";
      keys.push(`url:${url.toString().replace(/\/$/, "")}`);
    } catch {
      keys.push(`url:${row.url.toLowerCase()}`);
    }
  }
  return keys;
}

export type PreviewStatus = { siteStatus: number | null; health: { health: Health; healthDetail: string } };

// Fast detail read: preview, deployment bindings, and URLs. The public probe and error-rate query are slow
// (up to ~8s), so they are served separately by readPreviewStatus and merged in by the dashboard.
export async function readPreview(token: string, accountId: string, scriptName: string, name: string): Promise<PreviewRead | "missing" | "reconnect" | "unavailable"> {
  const listed = await cachedPreviews(token, accountId, scriptName);
  if (listed.status !== "ok") return listed.status;
  const row = listed.previews.find((item) => item.name === name || item.slug === name || item.id === name);
  if (!row) return "missing";
  const key = row.id || row.name;
  const [preview, deployment, production] = await Promise.all([
    cfStatus<{ result?: PreviewBody }>(token, "GET", `${previewPath(accountId, scriptName)}/${encodeURIComponent(key)}`),
    latestDeployment(token, accountId, scriptName, key),
    productionIds(token, accountId, scriptName),
  ]);
  if (row.source === "build" && preview.status !== 200) return buildOnlyRead(row);
  if (preview.status === 404) return "missing";
  if (preview.status === 401 || preview.status === 403) return "reconnect";
  if (preview.status !== 200) return "unavailable";
  const body = preview.body?.result ?? {};
  const bindings = deployment ? await enrichNames(token, accountId, notesFor(envBindings(deployment.env), production)) : [];
  const url = firstPublic(body.urls) ?? row.url;
  const deploymentUrl = deployment ? firstPublic(deployment.urls) : null;
  return {
    id: body.id || row.id,
    name: body.name || row.name,
    slug: body.slug || row.slug,
    url,
    deploymentUrl: deploymentUrl && deploymentUrl !== url ? deploymentUrl : null,
    deploymentId: deployment?.id ?? null,
    deployedOn: deployment?.created_on ?? body.updated_on ?? row.updatedOn,
    source: deploymentSource(deployment),
    siteStatus: null,
    health: { health: "unknown", healthDetail: "No error data" },
    bindings,
  };
}

export async function readPreviewStatus(token: string, accountId: string, scriptName: string, name: string): Promise<PreviewStatus | "missing" | "reconnect" | "unavailable"> {
  const listed = await cachedPreviews(token, accountId, scriptName);
  if (listed.status !== "ok") return listed.status;
  const row = listed.previews.find((item) => item.name === name || item.slug === name || item.id === name);
  if (!row) return "missing";
  const url = row.url ?? (await resolvePreviewUrl(token, accountId, scriptName, name));
  const href = typeof url === "string" && url !== "reconnect" && url !== "unavailable" ? url : null;
  const [siteStatus, health] = await Promise.all([
    href ? probePublic(href) : Promise.resolve(null),
    row.source === "build" ? Promise.resolve({ health: "unknown" as const, healthDetail: "No error data" }) : previewHealth(token, accountId, scriptName, row.slug || row.name),
  ]);
  return { siteStatus, health };
}

export async function resolvePreviewUrl(token: string, accountId: string, scriptName: string, name: string): Promise<string | null | "reconnect" | "unavailable"> {
  const listed = await cachedPreviews(token, accountId, scriptName);
  if (listed.status !== "ok") return listed.status;
  const row = listed.previews.find((item) => item.name === name || item.slug === name || item.id === name);
  if (!row) return null;
  if (row.url) return row.url;
  const preview = await cfStatus<{ result?: PreviewBody }>(token, "GET", `${previewPath(accountId, scriptName)}/${encodeURIComponent(row.id || row.name)}`);
  if (preview.status === 401 || preview.status === 403) return "reconnect";
  if (preview.status === 404) return null;
  if (preview.status !== 200) return "unavailable";
  return firstPublic(preview.body?.result?.urls);
}

export async function probePublic(href: string): Promise<number | null> {
  const url = publicHttps(href);
  if (!url) return null;
  try {
    const response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(8000) });
    await response.body?.cancel();
    return response.status;
  } catch {
    return null;
  }
}

export function primaryProductionUrl(urls: { href?: string; env?: string; enabled?: boolean; script?: string }[], scriptName: string): string | null {
  const match = urls.find((url) => url.script === scriptName && (!url.env || url.env === "Production") && url.enabled !== false && url.href?.startsWith("https://"));
  return match?.href ? publicHttps(match.href) : null;
}

function previewPath(accountId: string, scriptName: string): string {
  return `/accounts/${accountId}/workers/workers/${encodeURIComponent(scriptName)}/previews`;
}

async function readVersionUrl(token: string, accountId: string, scriptName: string): Promise<VersionUrl> {
  const response = await cfStatus<{ result?: { subdomain?: { previews_enabled?: boolean; preview_url_suffix?: string } } }>(
    token,
    "GET",
    `/accounts/${accountId}/workers/workers/${encodeURIComponent(scriptName)}`,
  );
  if (response.status !== 200) return { enabled: false, pattern: null };
  const subdomain = response.body?.result?.subdomain;
  const suffix = subdomain?.preview_url_suffix?.trim() ?? "";
  if (subdomain?.previews_enabled !== true || !suffix || suffix.includes("*") || suffix.includes(" ")) {
    return { enabled: false, pattern: null };
  }
  return { enabled: true, pattern: `*${suffix}` };
}

function rows(result: unknown): PreviewBody[] {
  if (Array.isArray(result)) return result as PreviewBody[];
  if (result && typeof result === "object" && Array.isArray((result as { previews?: unknown }).previews)) {
    return (result as { previews: PreviewBody[] }).previews;
  }
  return [];
}

function toRow(row: PreviewBody): PreviewRow | null {
  const name = row.name || row.slug || "";
  if (!name) return null;
  return {
    id: row.id || name,
    name,
    slug: row.slug || name,
    updatedOn: row.updated_on || row.created_on || null,
    url: firstPublic(row.urls),
  };
}

// Status (probe) is served by readPreviewStatus.
function buildOnlyRead(row: PreviewRow): PreviewRead {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    url: row.url,
    deploymentUrl: null,
    deploymentId: null,
    deployedOn: row.updatedOn,
    source: row.name,
    siteStatus: null,
    health: { health: "unknown", healthDetail: "No error data" },
    bindings: [],
  };
}

async function latestDeployment(token: string, accountId: string, scriptName: string, id: string): Promise<DeploymentBody | null> {
  const response = await cfStatus<{ result?: unknown }>(
    token,
    "GET",
    `${previewPath(accountId, scriptName)}/${encodeURIComponent(id)}/deployments`,
  );
  if (response.status !== 200) return null;
  const result = response.body?.result;
  const list = Array.isArray(result) ? (result as DeploymentBody[]) : result && typeof result === "object" && Array.isArray((result as { deployments?: unknown }).deployments) ? (result as { deployments: DeploymentBody[] }).deployments : [];
  return list[0] ?? null;
}

function deploymentSource(deployment: DeploymentBody | null): string | null {
  if (!deployment) return null;
  return deployment.annotations?.["workers/repo"] || deployment.annotations?.repo || deployment.source || null;
}

function envBindings(env: Record<string, EnvBinding> | undefined): EnvBinding[] {
  if (!env) return [];
  return Object.entries(env).map(([name, binding]) => ({ ...binding, name: binding.name || name, type: binding.type }));
}

async function productionIds(token: string, accountId: string, scriptName: string): Promise<Map<string, string>> {
  const response = await cfStatus<{ result?: { bindings?: EnvBinding[] } }>(
    token,
    "GET",
    `/accounts/${accountId}/workers/scripts/${encodeURIComponent(scriptName)}/settings`,
  );
  const ids = new Map<string, string>();
  if (response.status !== 200) return ids;
  for (const binding of response.body?.result?.bindings ?? []) {
    const variable = binding.name || "";
    const id = resourceId(binding);
    if (variable && id) ids.set(variable, id);
  }
  return ids;
}

function notesFor(bindings: EnvBinding[], production: Map<string, string>): PreviewBinding[] {
  return bindings
    .filter((binding) => binding.type && binding.name)
    .map((binding) => {
      const id = resourceId(binding);
      const variable = binding.name || "";
      return {
        type: binding.type || "unknown",
        variable,
        resourceId: id || variable,
        resourceName: resourceName(binding) || variable,
        productionTarget: production.get(variable) || null,
        note: bindingNote(binding.type || "", id, production.get(variable)),
      };
    });
}

function bindingNote(type: string, id: string, productionId: string | undefined): string {
  if (type === "durable_object_namespace" || type === "container" || type.includes("container")) return "Created for this preview";
  if (type === "workflow") return "Bound to existing";
  if (id && productionId === id) return "Bound to existing";
  if (!productionId) return "Created for this preview";
  if (id && productionId !== id) return "Preview target";
  return "";
}

async function enrichNames(token: string, accountId: string, bindings: PreviewBinding[]): Promise<PreviewBinding[]> {
  const names = new Map<string, string>();
  await Promise.all(
    bindings.map(async (binding) => {
      const id = binding.resourceId;
      if (!id || names.has(id) || id.includes("/") || id.includes("?")) return;
      const path =
        binding.type === "d1"
          ? `/accounts/${accountId}/d1/database/${id}`
          : binding.type === "kv_namespace"
            ? `/accounts/${accountId}/storage/kv/namespaces/${id}`
            : binding.type === "hyperdrive"
              ? `/accounts/${accountId}/hyperdrive/configs/${id}`
              : "";
      if (!path) return;
      const response = await cfStatus<{ result?: { name?: string; title?: string } }>(token, "GET", path);
      const name = response.body?.result?.name || response.body?.result?.title;
      if (response.status === 200 && name && name !== id) names.set(id, name);
    }),
  );
  return bindings.map((binding) => {
    const name = names.get(binding.resourceId);
    return name ? { ...binding, resourceName: name } : binding;
  });
}

function resourceId(binding: EnvBinding): string {
  return (
    binding.database_id ||
    binding.namespace_id ||
    binding.bucket_name ||
    binding.queue_name ||
    binding.service ||
    binding.class_name ||
    binding.workflow_name ||
    binding.index_name ||
    binding.id ||
    ""
  );
}

function resourceName(binding: EnvBinding): string {
  return binding.bucket_name || binding.queue_name || binding.service || binding.class_name || binding.workflow_name || binding.index_name || binding.name || "";
}

async function previewHealth(token: string, accountId: string, scriptName: string, slug: string): Promise<{ health: Health; healthDetail: string }> {
  const unknown = { health: "unknown" as const, healthDetail: "No error data" };
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(slug) || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(scriptName)) return unknown;
  const end = new Date();
  const recentStart = new Date(end.getTime() - 15 * 60 * 1000).toISOString();
  const dayStart = new Date(end.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const [recent, day] = await Promise.all([
    previewErrors(token, accountId, scriptName, slug, recentStart, end.toISOString()),
    previewErrors(token, accountId, scriptName, slug, dayStart, end.toISOString()),
  ]);
  if (recent === null || day === null) return unknown;
  if (recent > 0) return { health: "error", healthDetail: `${recent} errors in 15m · ${day} in 24h` };
  if (day > 0) return { health: "stale", healthDetail: `${day} errors in 24h, none in 15m` };
  return { health: "ok", healthDetail: "No errors in 24h" };
}

async function previewErrors(token: string, accountId: string, scriptName: string, slug: string, start: string, end: string): Promise<number | null> {
  const query = `query PreviewHealth($account: string!, $start: Time!, $end: Time!) {
    viewer { accounts(filter: { accountTag: $account }) {
      preview: workersInvocationsAdaptive(limit: 20, filter: { datetime_geq: $start, datetime_leq: $end, scriptName: "${scriptName}", isPreview: 1, previewSlug: "${slug}" }) { sum { errors } }
    } }
  }`;
  const response = await cfStatus<{ errors?: unknown[]; data?: { viewer?: { accounts?: { preview?: { sum?: { errors?: number } }[] }[] } } }>(
    token,
    "POST",
    "/graphql",
    JSON.stringify({ query, variables: { account: accountId, start, end } }),
  );
  if (response.status !== 200 || response.body?.errors) return null;
  const rows = response.body?.data?.viewer?.accounts?.[0]?.preview;
  if (!Array.isArray(rows)) return null;
  return rows.reduce((sum, row) => sum + (row.sum?.errors ?? 0), 0);
}

function firstPublic(urls: string[] | undefined): string | null {
  for (const href of urls ?? []) {
    const safe = publicHttps(href);
    if (safe) return safe;
  }
  return null;
}

export function publicHttps(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return null;
  const host = url.hostname.toLowerCase();
  if (!host || host.includes("*") || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return null;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return null;
  url.hash = "";
  return url.toString();
}
