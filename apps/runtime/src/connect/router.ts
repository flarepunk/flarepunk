// The dashboard's backend, ported from apps/cloud/src/connect.ts. Every handler runs on the runtime's own grant:
// `authenticate` in index.ts has already checked the bearer token, and `openGrant` supplies the Cloudflare access token.
// Removed with the org model: login/callback/disconnect, orgs and invites, feedback, the ProjectLive Durable Object and
// its live socket. The dashboard polls /connect/activity instead.
import { accountCall } from "./cf-account.ts";
import { cfGet } from "./cf.ts";
import { attachAiStats } from "./workers-ai.ts";
import { countTables, databaseQuery, databaseWrites, readDatabaseView, writeDatabase } from "./d1.ts";
import { kvWrites, namespaceId, readKvView, writeKv } from "./kv.ts";
import { readR2Bucket, readR2Catalog, readR2Objects, readR2ObjectResponse } from "./r2.ts";
import { indexName, readVectorView } from "./vectorize.ts";
import type { Env } from "../env.ts";
import { equal, randomToken, sha256 } from "../crypto.ts";
import { allowedOrigin } from "../http.ts";
import { BOOKMARK_KEY } from "../migrations.ts";
import { allow } from "../rate-limit.ts";
import { activityFeedResponse, cloudProjectsResponse } from "./activity-feed.ts";
import { F, sealField } from "./fields.ts";
import {
  acquireRefreshLease,
  deleteInfraScript,
  isHealthStale,
  isMapStale,
  loadInfraCache,
  matchesConnection,
  parseInfraDocument,
  setInfraError,
  stripScan,
  writeInfraDocument,
  writeInfraHealth,
  type InfraDocument,
} from "./infra-cache.ts";
import { listEnvironments } from "./environments.ts";
import { currentBuild, latestBuild } from "./builds.ts";
import { loadSiteIcon, productionSiteUrl } from "./icon.ts";
import { previewScreenshot } from "./screenshot.ts";
import { listDeployments, previewQuery, rollbackDeployment, setVersionUrls } from "./deployments.ts";
import { listPreviews, previewName, primaryProductionUrl, probePublic, readPreview, readPreviewStatus, resolvePreviewUrl } from "./previews.ts";
import { eligibleDefaultZones, readBotProducts, readCanonicalHosts, readManagedWafZones, writeEdgeDefault } from "./edge-defaults.ts";
import { handleRepo, listAccountRepos, siblingProjects } from "./repo.ts";
import {
  assertLaunchNamesFree,
  createLaunchResources,
  LAUNCH_COMPATIBILITY_DATE,
  launchMetadata,
  NamesTakenError,
  readLaunchServices,
  rollbackLaunchResources,
  type LaunchService,
} from "./launch-services.ts";
import { attachCreatedBinding, checkServiceName, createAndBindService, isServiceId, readServiceRequest } from "./services.ts";
import { readDatabaseDetails, readDatabaseReads, scanConnectionLive, scanConnectionMap, type DatabaseReads, type LiveZone, type Scan } from "./scan.ts";
import { readWorkerMetrics } from "./worker-metrics.ts";
import { readFreeTier } from "./free-tier.ts";
import { parseLogFilter, proxyWorkerLogsLive, readWorkerLogs } from "./worker-logs.ts";
import { applyWorkerConfig, parseConfigRequest, readWorkerVars } from "./worker-config.ts";
import { executeTeardown, parseExecute, planTeardown } from "./teardown.ts";
import {
  ACCOUNT_NAME,
  connectRow,
  openGrant,
  readSetting,
  SELECTED_SCRIPT,
  writeSetting,
  WS_TICKET,
  type Row,
} from "./session.ts";

export { openGrant };
export type { Row };

const SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
const CREATE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const WS_TICKET_MS = 30_000;

const mapScans = new Map<string, Promise<Scan>>();
const REFRESH_LEASE_MS = 300_000;

async function scanMapFill(token: string, accountId: string, scriptName: string): Promise<Scan> {
  const key = `${accountId}:${scriptName}`;
  const pending = mapScans.get(key);
  if (pending) return pending;
  const promise = scanConnectionMap(token, accountId, scriptName).finally(() => mapScans.delete(key));
  mapScans.set(key, promise);
  return promise;
}

function liveZones(document: InfraDocument): { zones: LiveZone[]; partial: boolean } {
  const zones = new Map<string, LiveZone>();
  let partial = false;
  for (const route of document.routes) {
    if (route.env.toLowerCase() !== "production" || route.type === "workers.dev") continue;
    const addressHost = route.address.split("/")[0]?.trim().toLowerCase().replace(/\.$/, "") ?? "";
    if (!addressHost || addressHost.endsWith(".workers.dev")) continue;
    if (!route.zoneId) {
      partial = true;
      continue;
    }
    const zone = zones.get(route.zoneId) ?? { zoneId: route.zoneId, zoneName: route.zoneName, hosts: [], wildcards: [] };
    if (!zone.zoneName && route.zoneName) zone.zoneName = route.zoneName;
    if (addressHost === "*") zone.wildcards.push("*");
    else if (addressHost.startsWith("*")) zone.wildcards.push(addressHost.slice(1));
    else if (!zone.hosts.includes(addressHost)) zone.hosts.push(addressHost);
    zones.set(route.zoneId, zone);
  }
  return { zones: [...zones.values()], partial };
}

function liveHosts(document: InfraDocument): string[] {
  const hosts = new Set<string>();
  for (const url of document.urls) {
    if (url.href) {
      try {
        const parsed = new URL(url.href);
        const host = parsed.hostname.replace(/^\*\./, "");
        if (host && !host.endsWith(".workers.dev")) hosts.add(host.toLowerCase());
      } catch {
        // ignore malformed href
      }
    }
  }
  for (const route of document.routes) {
    const host = route.address.split("/")[0]?.replace(/^\*\./, "").replace(/\*$/, "").toLowerCase();
    if (host && !host.endsWith(".workers.dev")) hosts.add(host);
  }
  return [...hosts];
}

/** Dispatches every `/connect/*` route. The bearer token was checked in index.ts; a grant that cannot refresh is a 401. */
export async function connectRoute(
  request: Request,
  path: string,
  env: Env,
  body: Record<string, unknown>,
  ctx?: ExecutionContext,
  subject?: string | null,
): Promise<Response> {
  if (path === "/connect/status") return status(env);
  if (path === "/connect/ws-ticket") return wsTicket(request, env, subject);
  if (path === "/connect/workers") return workers(env);
  if (path === "/connect/worker") return selectWorker(env, body);
  if (path === "/connect/worker/create") return createWorker(env, body);
  if (path === "/connect/worker/clear") return clearWorker(env);
  if (path === "/connect/activity") return activity(request, env);
  // The live socket was the cloud ProjectLive Durable Object; the dashboard polls /connect/activity now.
  if (path === "/connect/live") return Response.json({ error: "not_found" }, { status: 404 });
  if (path === "/connect/projects") return projects(env);
  if (path.startsWith("/connect/projects/")) return dashboardProjects(request, path, env, body);
  if (path === "/connect/architecture") return architecture(request, env, ctx);
  if (path === "/connect/architecture/live") return architectureLive(env);
  if (path === "/connect/workers/metrics") return workerMetrics(request, env);
  if (path === "/connect/free-tier") return freeTier(env);
  if (path === "/connect/workers/config") return workerConfig(request, env, body);
  if (path === "/connect/workers/logs") return workerLogs(request, env);
  if (path === "/connect/workers/logs/live") return workerLogsLive(request, env);
  if (path === "/connect/icon") return siteIcon(request, env);
  if (path === "/connect/preview") return previewShot(request, env, ctx);
  if (path === "/connect/defaults") return defaultsWrite(env, body);
  if (path === "/connect/previews") return previews(env);
  if (path === "/connect/deployments") return deployments(request, env);
  if (path === "/connect/deployments/rollback") return deploymentsRollback(env, body);
  if (path === "/connect/deployments/version-urls") return deploymentsVersionUrls(env, body);
  if (path === "/connect/builds/current") return buildsCurrent(env);
  if (path === "/connect/builds/latest") return buildsLatest(request, env);
  if (path === "/connect/environments") return environmentsHandler(env);
  if (path === "/connect/previews/read") return previewRead(request, env);
  if (path === "/connect/previews/status") return previewStatus(request, env);
  if (path === "/connect/previews/resolve") return previewResolve(request, env);
  if (path === "/connect/databases/activity") return databaseActivity(env);
  if (path === "/connect/database") return databaseView(env, body);
  if (path === "/connect/database/update") return databaseUpdate(env, body);
  if (path === "/connect/kv") return kvView(env, body);
  if (path === "/connect/kv/update") return kvUpdate(env, body);
  if (path === "/connect/vectorize") return vectorView(env, body);
  if (path === "/connect/ai") return aiBindings(env);
  if (path === "/connect/services") return createService(env, body);
  if (path === "/connect/services/check") return checkService(env, body);
  if (path.startsWith("/connect/services/")) {
    const { serviceRoute } = await import("./service-routes/registry.ts");
    return serviceRoute(request, path, env, body);
  }
  if (path === "/connect/r2/buckets") return r2Buckets(env);
  if (path === "/connect/r2") return r2Objects(env, body);
  if (path === "/connect/r2/bucket") return r2Bucket(request, env);
  if (path === "/connect/r2/object") return r2Object(request, env);
  if (path === "/connect/teardown/plan") return teardownPlan(request, env, body);
  if (path === "/connect/teardown") return teardownRun(request, env, body);
  if (path === "/connect/repos") return accountRepos(env);
  if (path === "/connect/repo" || path.startsWith("/connect/repo/")) return repo(request, path, env, body, ctx);
  if (path === "/connect/settings/backup") return settingsBackup(env);
  return Response.json({ error: "not_found" }, { status: 404 });
}

/**
 * The D1 Time Travel bookmark the migrator took before the last upgrade (settings `last_premigration_bookmark`), so the
 * user can quote it to support. `{ bookmark: null }` until this installation has upgraded once.
 */
async function settingsBackup(env: Env): Promise<Response> {
  const stored = await readSetting(env, BOOKMARK_KEY);
  if (!stored) return Response.json({ bookmark: null });
  try {
    const parsed = JSON.parse(stored) as { bookmark?: unknown; at?: unknown; fromSchema?: unknown };
    if (typeof parsed.bookmark !== "string" || !parsed.bookmark) return Response.json({ bookmark: null });
    return Response.json({
      bookmark: parsed.bookmark,
      at: typeof parsed.at === "string" ? parsed.at : "",
      fromSchema: typeof parsed.fromSchema === "number" ? parsed.fromSchema : 0,
    });
  } catch {
    return Response.json({ bookmark: null });
  }
}

// The Cloudflare account name is read once and cached in `settings`, sealed like other labels. Names and email are the
// only personal values Flarepunk ever shows; nothing else about the person is stored.
async function accountName(env: Env, row: Row, token?: string): Promise<string | null> {
  if (row.account_name) return row.account_name;
  if (!row.account_id || !token) return null;
  try {
    const body = await cfGet<{ result?: { name?: unknown } }>(token, `/accounts/${row.account_id}`);
    const name = typeof body.result?.name === "string" ? body.result.name.trim() : "";
    if (!name) return null;
    await writeSetting(env, ACCOUNT_NAME, (await sealField(env.FIELD_KEY, F.accountName, name)) ?? name);
    return name;
  } catch {
    return null;
  }
}

async function status(env: Env): Promise<Response> {
  const row = await connectRow(env);
  if (!row) return Response.json({ status: "disconnected" });
  const reconnect = (await readSetting(env, "reconnect_required")) === "1";
  let name = row.account_name;
  // The account name is read from the API once and kept in settings; a grant that cannot refresh only costs the name.
  if (!reconnect && !name) {
    const open = await openGrant(env);
    if (!(open instanceof Response)) name = await accountName(env, row, open.token);
  }
  return Response.json({
    status: reconnect ? "reconnect_required" : "connected",
    linked: true,
    agent_reconnect: false,
    accountId: row.account_id,
    accountName: name,
    zoneName: null,
    scriptName: row.script_name,
    email: null,
  });
}

/**
 * A WebSocket upgrade cannot carry an Authorization header from a browser, so the dashboard trades its bearer for a
 * single-use ticket here and puts it in the query string. Only the sha256 is stored, and only for 30 s.
 */
async function wsTicket(request: Request, env: Env, subject?: string | null): Promise<Response> {
  if (request.method !== "POST") return Response.json({ error: "not_found" }, { status: 404 });
  if (!(await allow(env, "wsTicket", request, subject))) return Response.json({ error: "rate_limited" }, { status: 429 });
  const ticket = randomToken();
  await writeSetting(env, WS_TICKET, `${await sha256(ticket)}:${new Date(Date.now() + WS_TICKET_MS).toISOString()}`);
  return Response.json({ ticket });
}

/** Single use: the row is deleted as it is checked, so a replayed ticket finds nothing. */
async function consumeTicket(env: Env, request: Request): Promise<boolean> {
  const ticket = new URL(request.url).searchParams.get("ticket") ?? "";
  if (!ticket) return false;
  const stored = await readSetting(env, WS_TICKET);
  if (!stored) return false;
  // `<hash>:<ISO timestamp>`; split on the first colon only, the timestamp has colons of its own.
  const separator = stored.indexOf(":");
  if (separator < 0) return false;
  const hash = stored.slice(0, separator);
  const expires = stored.slice(separator + 1);
  if (!hash || Date.parse(expires) < Date.now()) return false;
  if (!equal(hash, await sha256(ticket))) return false;
  const deleted = await env.DB.prepare("DELETE FROM settings WHERE key = ? AND value = ?").bind(WS_TICKET, stored).run();
  return Number(deleted.meta?.changes ?? 0) === 1;
}

async function accountRepos(env: Env): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.account_id) return Response.json({ error: "not_connected" }, { status: 401 });
  const listed = await listAccountRepos(open.token, open.row.account_id);
  if (listed === "reconnect") return Response.json({ status: "reconnect", repos: [] });
  if (listed === "unavailable") return Response.json({ status: "unavailable", repos: [] });
  return Response.json({ status: "ok", repos: listed });
}

async function repo(request: Request, path: string, env: Env, body: Record<string, unknown>, ctx?: ExecutionContext): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  return handleRepo(request, path, env, body, {
    token: open.token,
    accountId: open.row.account_id,
    scriptName: open.row.script_name,
    projectIds: await siblingProjects(env.DB, env.FIELD_KEY, open.row.script_name),
  });
}

async function workers(env: Env): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  const workers = await accountWorkers(open.token, open.row.account_id);
  let subdomain: string | null = null;
  try {
    const sub = await cfGet<{ result?: { subdomain?: string } }>(open.token, `/accounts/${open.row.account_id}/workers/subdomain`);
    const name = sub.result?.subdomain?.trim() ?? "";
    subdomain = name || null;
  } catch {
    subdomain = null;
  }
  return Response.json({ workers, subdomain });
}

type AccountWorker = { name: string; modifiedOn: string | null; previewOnly: boolean };

// /workers/scripts omits Workers with no versions (branch previews only). /workers/workers lists them with
// deployed_on: null. Merge both so preview-only Workers can be picked; the scripts list stays authoritative.
async function accountWorkers(token: string, accountId: string | null): Promise<AccountWorker[]> {
  const [scripts, all] = await Promise.all([
    cfGet<{ result?: { id?: string; name?: string; modified_on?: string }[] }>(token, `/accounts/${accountId}/workers/scripts?per_page=100`),
    cfGet<{ result?: { name?: string; updated_on?: string; deployed_on?: string | null }[] }>(
      token,
      `/accounts/${accountId}/workers/workers?per_page=100`,
    ).catch(() => null),
  ]);
  const rows: AccountWorker[] = (scripts.result ?? [])
    .map((script) => ({ name: script.id || script.name || "", modifiedOn: script.modified_on ?? null, previewOnly: false }))
    .filter((script) => script.name);
  const known = new Set(rows.map((row) => row.name));
  for (const worker of all?.result ?? []) {
    const name = worker.name ?? "";
    if (!name || known.has(name) || worker.deployed_on) continue;
    rows.push({ name, modifiedOn: worker.updated_on ?? null, previewOnly: true });
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

async function createWorker(env: Env, body: Record<string, unknown>): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.account_id) return Response.json({ error: "not_connected" }, { status: 401 });
  const scriptName = String(body.scriptName ?? "").trim().toLowerCase();
  if (!CREATE_NAME.test(scriptName)) return Response.json({ error: "invalid_input" }, { status: 400 });
  const listed = await accountWorkers(open.token, open.row.account_id);
  if (listed.some((worker) => worker.name === scriptName)) {
    return Response.json({ error: "worker_exists" }, { status: 409 });
  }
  let services: LaunchService[];
  try {
    services = readLaunchServices(body, scriptName);
  } catch {
    return Response.json({ error: "invalid_input" }, { status: 400 });
  }
  const accountId = open.row.account_id;
  try {
    await assertLaunchNamesFree(open.token, accountId, services);
  } catch (error) {
    if (error instanceof NamesTakenError) return Response.json({ error: "name_taken", names: error.names }, { status: 409 });
    return serviceError(error);
  }
  const made = await createLaunchResources(open.token, accountId, services);
  if (made.error) {
    const leftover = await rollbackLaunchResources(open.token, accountId, made.created);
    if (leftover.length) return Response.json({ error: "rollback_partial", leftover }, { status: 502 });
    return serviceError(new Error(made.error));
  }
  const created = made.created;
  const source = 'export default {\n  async fetch() {\n    return new Response("Hello World!");\n  },\n};\n';
  const form = new FormData();
  form.set(
    "metadata",
    new File([JSON.stringify(launchMetadata(created))], "metadata.json", { type: "application/json" }),
  );
  form.set("worker.js", new File([source], "worker.js", { type: "application/javascript+module" }));
  const uploaded = await accountCall(
    open.token,
    "PUT",
    `/accounts/${open.row.account_id}/workers/scripts/${encodeURIComponent(scriptName)}`,
    form,
  );
  const parsed = (await uploaded.json().catch(() => null)) as { errors?: { code?: number; message?: string }[] } | null;
  if (!uploaded.ok) {
    const detail = parsed?.errors?.[0]?.message ?? "";
    console.error("oauth_worker_create_failed", uploaded.status, parsed?.errors?.[0]?.code ?? "", detail.slice(0, 200));
    const leftover = await rollbackLaunchResources(open.token, accountId, created);
    if (leftover.length) return Response.json({ error: "rollback_partial", leftover }, { status: 502 });
    if (uploaded.status === 401) return Response.json({ error: "reconnect" }, { status: 403 });
    if (/already exists|duplicate/i.test(detail)) return Response.json({ error: "worker_exists" }, { status: 409 });
    if (uploaded.status === 403) return Response.json({ error: "worker_create_denied" }, { status: 403 });
    return Response.json({ error: "worker_create_failed" }, { status: 502 });
  }
  await accountCall(
    open.token,
    "POST",
    `/accounts/${open.row.account_id}/workers/scripts/${encodeURIComponent(scriptName)}/subdomain`,
    JSON.stringify({ enabled: true }),
    "application/json",
  ).catch(() => null);
  await writeSetting(env, SELECTED_SCRIPT, scriptName);
  return Response.json({
    scriptName,
    compatibilityDate: LAUNCH_COMPATIBILITY_DATE,
    resources: created.map(({ type, name, binding, resourceId }) => ({ type, name, binding, resourceId })),
  });
}

async function selectWorker(env: Env, body: Record<string, unknown>): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (body.scriptName === null || body.scriptName === "") {
    await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(SELECTED_SCRIPT).run();
    return Response.json({ scriptName: null });
  }
  const scriptName = String(body.scriptName ?? "");
  if (!SCRIPT_NAME.test(scriptName)) return Response.json({ error: "invalid_input" }, { status: 400 });
  const listed = await accountWorkers(open.token, open.row.account_id);
  if (!listed.some((worker) => worker.name === scriptName)) {
    return Response.json({ error: "worker_not_found" }, { status: 404 });
  }
  await writeSetting(env, SELECTED_SCRIPT, scriptName);
  return Response.json({ scriptName });
}

const TEARDOWN_ERRORS: Record<string, number> = { invalid_input: 400, not_found: 404, production_environment: 409, confirm_mismatch: 409, reconnect: 403 };

function teardownError(error: unknown): Response {
  const errorCode = error instanceof Error ? error.message : "request_failed";
  const status = TEARDOWN_ERRORS[errorCode];
  if (status) return Response.json({ error: errorCode }, { status });
  console.error("teardown_failed", errorCode);
  return Response.json({ error: "request_failed" }, { status: 500 });
}

async function teardownPlan(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  if (request.method !== "POST") return Response.json({ error: "not_found" }, { status: 404 });
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  try {
    const input = parseExecute({ ...body, confirm: "" });
    return Response.json(await planTeardown(open.token, open.row.account_id, open.row.script_name, input));
  } catch (error) {
    return teardownError(error);
  }
}

async function teardownRun(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  if (request.method !== "POST") return Response.json({ error: "not_found" }, { status: 404 });
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  try {
    const input = parseExecute(body);
    const result = await executeTeardown(open.token, open.row.account_id, open.row.script_name, input);
    for (const row of input.workers) {
      if (!row.preview) await deleteInfraScript(env, row.script);
    }
    if (input.preview) await deleteInfraScript(env, open.row.script_name);
    return Response.json(result);
  } catch (error) {
    return teardownError(error);
  }
}

async function clearWorker(env: Env): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (open.row.script_name) await deleteInfraScript(env, open.row.script_name);
  await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(SELECTED_SCRIPT).run();
  return Response.json({ scriptName: null });
}

// Activity and Projects are read from the runtime's own D1: no Cloudflare call and no token refresh.
async function activity(request: Request, env: Env): Promise<Response> {
  return activityFeedResponse(env, new URL(request.url));
}

async function projects(env: Env): Promise<Response> {
  return cloudProjectsResponse(env);
}

async function dashboardProjects(request: Request, path: string, env: Env, body: Record<string, unknown>): Promise<Response> {
  const { dashboardProjectRoute } = await import("./dashboard-projects.ts");
  return dashboardProjectRoute(path, env, body);
}

export const FRESH_MAP_MS = 30_000;

export async function architecture(request: Request, env: Env, ctx?: ExecutionContext, now = Date.now()): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const connectionId = open.row.id;
  const accountId = open.row.account_id;
  const scriptName = open.row.script_name;
  const cached = await loadInfraCache(env, scriptName);
  const matched = cached && matchesConnection(cached, connectionId, accountId, scriptName);
  // fresh=1: the dashboard saw an agent change, so rescan now unless the map is under 30 s old (one rescan per 30 s per session).
  const fetchedAt = cached?.map_fetched_at ? Date.parse(cached.map_fetched_at) : NaN;
  const wantsFresh = new URL(request.url).searchParams.get("fresh") === "1" && (Number.isNaN(fetchedAt) || now - fetchedAt > FRESH_MAP_MS);

  if (!matched || !cached.document_json || wantsFresh) {
    const document = await scanMapFill(open.token, accountId, scriptName);
    const stripped = stripScan(document);
    await writeInfraDocument(env, accountId, scriptName, stripped);
    return Response.json({ ...stripped, fetchedAt: new Date().toISOString(), mapStale: false, healthStale: true });
  }

  const document = parseInfraDocument(cached);
  const mapStale = isMapStale(cached, now);
  const healthStale = isHealthStale(cached, now);

  if (mapStale && ctx) {
    const acquired = await acquireRefreshLease(env, accountId, scriptName, new Date(now + REFRESH_LEASE_MS), new Date(now));
    if (acquired) {
      ctx.waitUntil(
        (async () => {
          try {
            const refreshed = await scanMapFill(open.token, accountId, scriptName);
            const latest = await loadInfraCache(env, scriptName);
            if (latest?.map_fetched_at && Date.parse(latest.map_fetched_at) > now) return;
            await writeInfraDocument(env, accountId, scriptName, stripScan(refreshed));
          } catch (error) {
            console.error("map_refresh_failed", error instanceof Error ? error.message : "error");
            await setInfraError(env, scriptName, new Date());
          }
        })(),
      );
    }
  }

  return Response.json({ ...document, fetchedAt: cached.map_fetched_at, mapStale, healthStale });
}

async function architectureLive(env: Env): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const connectionId = open.row.id;
  const accountId = open.row.account_id;
  const scriptName = open.row.script_name;

  let cached = await loadInfraCache(env, scriptName);
  let matched = cached && matchesConnection(cached, connectionId, accountId, scriptName);
  if (!matched || !cached?.document_json) {
    const document = await scanMapFill(open.token, accountId, scriptName);
    const stripped = stripScan(document);
    await writeInfraDocument(env, accountId, scriptName, stripped);
    cached = await loadInfraCache(env, scriptName);
    matched = cached && matchesConnection(cached, connectionId, accountId, scriptName);
  }
  if (!cached?.document_json || !matched) return Response.json({ error: "not_found" }, { status: 404 });

  const document = parseInfraDocument(cached);
  const hosts = liveHosts(document);
  const scripts = document.workers.map((worker) => worker.script);
  const includeHealth = isHealthStale(cached, Date.now());
  const zones = liveZones(document);
  const eligible = eligibleDefaultZones(document);
  const [live, bots, canonical, waf] = await Promise.all([
    scanConnectionLive(
      open.token,
      accountId,
      scriptName,
      scripts,
      hosts,
      includeHealth,
      zones.zones,
      document.partial === true || zones.partial,
    ),
    readBotProducts(open.token, eligible.map((zone) => zone.zoneId)),
    readCanonicalHosts(open.token, document, eligible),
    readManagedWafZones(open.token, eligible),
  ]);
  const defaults = { ...bots, canonical: canonical.zones, canonicalReconnect: canonical.reconnect, waf: waf.zones, wafReconnect: waf.reconnect };
  if (live.health) {
    await writeInfraHealth(env, scriptName, live.health);
  }

  const response: Record<string, unknown> = { source: live.source, zeroTrust: live.zeroTrust, rules: live.rules, defaults };
  if (live.health) {
    response.health = Object.fromEntries(live.health);
  }
  const site = primaryProductionUrl(document.urls, scriptName);
  response.siteStatus = site ? await probePublic(site) : null;
  return Response.json(response);
}

async function workerMetrics(request: Request, env: Env): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const requested = new URL(request.url).searchParams.get("script") ?? "";
  if (requested && !SCRIPT_NAME.test(requested)) return Response.json({ error: "invalid_input" }, { status: 400 });
  const scriptName = requested || open.row.script_name;
  if (!SCRIPT_NAME.test(scriptName)) return Response.json({ error: "invalid_input" }, { status: 400 });
  return Response.json(await readWorkerMetrics(open.token, open.row.account_id, scriptName));
}

async function freeTier(env: Env): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const accountId = open.row.account_id;
  const scriptName = open.row.script_name;
  try {
    const document = await loadConnectionDocument(env, open.token, open.row, accountId, scriptName);
    return Response.json(await readFreeTier(open.token, accountId, `${open.row.id}:${accountId}:${scriptName}`, document));
  } catch {
    return Response.json({ status: "unavailable" });
  }
}

async function workerLogs(request: Request, env: Env): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const params = new URL(request.url).searchParams;
  const requested = params.get("script") ?? "";
  if (requested && !SCRIPT_NAME.test(requested)) return Response.json({ error: "invalid_input" }, { status: 400 });
  const scriptName = requested || open.row.script_name;
  if (!SCRIPT_NAME.test(scriptName)) return Response.json({ error: "invalid_input" }, { status: 400 });
  const from = Number(params.get("from") ?? "");
  const to = Number(params.get("to") ?? "");
  const offset = (params.get("offset") ?? "").trim().slice(0, 200);
  return Response.json(
    await readWorkerLogs(open.token, open.row.account_id, scriptName, parseLogFilter(params), {
      from: Number.isFinite(from) ? from : undefined,
      to: Number.isFinite(to) ? to : undefined,
      offset: offset || undefined,
    }),
  );
}

// The tail socket: the ticket from /connect/ws-ticket is the credential (browsers cannot send headers on an upgrade).
// The ticket is checked before the origin so an unauthenticated upgrade is a 401 and not an origin verdict.
async function workerLogsLive(request: Request, env: Env): Promise<Response> {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return Response.json({ error: "upgrade_required" }, { status: 426 });
  if (!(await consumeTicket(env, request))) return Response.json({ error: "unauthorized" }, { status: 401 });
  if (!allowedOrigin(request, env)) return Response.json({ error: "invalid_origin" }, { status: 403 });
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const params = new URL(request.url).searchParams;
  const requested = params.get("script") ?? "";
  if (requested && !SCRIPT_NAME.test(requested)) return Response.json({ error: "invalid_input" }, { status: 400 });
  const scriptName = requested || open.row.script_name;
  if (!SCRIPT_NAME.test(scriptName)) return Response.json({ error: "invalid_input" }, { status: 400 });
  return proxyWorkerLogsLive({
    token: open.token,
    accountId: open.row.account_id,
    scriptName,
    filter: parseLogFilter(params),
  });
}

async function siteIcon(request: Request, env: Env): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const requested = new URL(request.url).searchParams.get("script") ?? "";
  if (requested && !SCRIPT_NAME.test(requested)) return Response.json({ error: "invalid_input" }, { status: 400 });
  const scriptName = requested || open.row.script_name;
  if (!SCRIPT_NAME.test(scriptName)) return Response.json({ error: "invalid_input" }, { status: 400 });
  const selected = scriptName === open.row.script_name;
  let document: InfraDocument | null = null;
  if (selected) {
    document = await connectionDocument(env, open.token, open.row, open.row.account_id, scriptName);
  } else {
    const cached = await loadInfraCache(env, scriptName);
    if (cached?.document_json && matchesConnection(cached, open.row.id, open.row.account_id, scriptName)) {
      document = parseInfraDocument(cached);
    }
  }
  if (!document) return new Response(null, { status: 404 });
  const site = productionSiteUrl(document, scriptName);
  if (!site) return new Response(null, { status: 404 });
  const icon = await loadSiteIcon(env, scriptName, site);
  if (!icon) return new Response(null, { status: 404 });
  return new Response(icon.bytes, {
    headers: {
      "content-type": icon.type,
      "cache-control": "private, max-age=86400",
      "x-content-type-options": "nosniff",
    },
  });
}

/**
 * The dashboard's preview card image (`/connect/preview?preview=<slug>`). The capture URL is resolved from the infra map
 * for production and from the preview resolver for a slug — never from the request. Cache rules: connect/screenshot.ts.
 */
async function previewShot(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const raw = new URL(request.url).searchParams.get("preview") ?? "";
  const slug = raw ? (previewName(raw) ?? "") : "";
  if (raw && !slug) return Response.json({ error: "invalid_input" }, { status: 400 });
  const row = await connectRow(env);
  if (!row?.script_name) return Response.json({ error: "no_screenshot" }, { status: 404 });
  // `script` only names which Worker the dashboard is showing; the capture still follows the selected Worker. A request
  // sent before a project switch landed gets a 409 instead of the other project's frame.
  const script = new URL(request.url).searchParams.get("script");
  if (script !== null && script !== row.script_name) {
    return Response.json({ error: "worker_changed" }, { status: 409, headers: { "cache-control": "private, no-store" } });
  }
  return previewScreenshot(env, row.script_name, slug, () => shotHref(env, row, slug), ctx);
}

/** Server-side only: production comes from the infra map, a slug from the preview resolver. */
async function shotHref(env: Env, row: Row, slug: string): Promise<string | null> {
  const open = await openGrant(env);
  if (open instanceof Response) return null;
  if (!open.row.script_name || !open.row.account_id) return null;
  if (slug) {
    const href = await resolvePreviewUrl(open.token, open.row.account_id, open.row.script_name, slug);
    return typeof href === "string" ? href : null;
  }
  const document = await connectionDocument(env, open.token, row, open.row.account_id, open.row.script_name);
  return document ? productionSiteUrl(document, open.row.script_name) : null;
}

async function workerConfig(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const document = await connectionDocument(env, open.token, open.row, open.row.account_id, open.row.script_name);
  if (!document) return Response.json({ error: "not_found" }, { status: 404 });
  const script = request.method === "GET" ? String(new URL(request.url).searchParams.get("script") ?? "").trim() : String(body.script ?? "").trim();
  if (!script || !document.workers.some((worker) => worker.script === script)) return Response.json({ error: "invalid_input" }, { status: 400 });
  if (request.method === "GET") {
    try {
      return Response.json({ vars: await readWorkerVars(open.token, open.row.account_id, script) });
    } catch (error) {
      const message = error instanceof Error ? error.message : "unavailable";
      if (message === "reconnect") return Response.json({ error: "reconnect" }, { status: 403 });
      return Response.json({ error: "unavailable" }, { status: 502 });
    }
  }
  if (request.method !== "POST") return Response.json({ error: "not_found" }, { status: 404 });
  try {
    await applyWorkerConfig(open.token, open.row.account_id, parseConfigRequest({ ...body, script }));
  } catch (error) {
    const message = error instanceof Error ? error.message : "write_failed";
    if (message === "invalid_input") return Response.json({ error: "invalid_input" }, { status: 400 });
    if (message === "reconnect") return Response.json({ error: "reconnect" }, { status: 403 });
    if (message === "conflict") return Response.json({ error: "conflict" }, { status: 409 });
    return Response.json({ error: "write_failed" }, { status: 502 });
  }
  await deleteInfraScript(env, open.row.script_name);
  return Response.json({ ok: true });
}

async function defaultsWrite(env: Env, body: Record<string, unknown>): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const document = await connectionDocument(env, open.token, open.row, open.row.account_id, open.row.script_name);
  if (!document) return Response.json({ error: "not_found" }, { status: 404 });
  const result = await writeEdgeDefault(open.token, document, body);
  if (!result.ok) {
    if (result.error === "invalid_input") return Response.json({ error: "invalid_input" }, { status: 400 });
    if (result.error === "reconnect") return Response.json({ error: "reconnect" }, { status: 403 });
    if (result.error === "not_eligible" || result.error === "zone_paused" || result.error === "paid_bot" || result.error === "dns_missing") {
      return Response.json(result, { status: 409 });
    }
    return Response.json({ error: result.error }, { status: 502 });
  }
  await deleteInfraScript(env, open.row.script_name);
  return Response.json(result);
}

export async function connectionDocument(env: Env, token: string, session: { id: string }, accountId: string, scriptName: string): Promise<InfraDocument | null> {
  const connectionId = session.id;
  const cached = await loadInfraCache(env, scriptName);
  if (cached?.document_json && matchesConnection(cached, connectionId, accountId, scriptName)) return parseInfraDocument(cached);
  const scanned = stripScan(await scanMapFill(token, accountId, scriptName));
  // The scan is the answer; caching it is best effort (KV allows one write per key per second).
  await writeInfraDocument(env, accountId, scriptName, scanned).catch((error) => {
    console.error("infra_cache_write_failed", error instanceof Error ? error.message : "unknown");
  });
  return scanned;
}

async function previews(env: Env): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  return Response.json(await listPreviews(open.token, open.row.account_id, open.row.script_name));
}

async function deployments(request: Request, env: Env): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const previewParam = new URL(request.url).searchParams.get("preview");
  const preview = previewParam === null || previewParam === "" ? null : previewQuery(previewParam);
  if (previewParam && !preview) return Response.json({ error: "invalid_input" }, { status: 400 });
  return Response.json(await listDeployments(open.token, open.row.account_id, open.row.script_name, preview));
}

async function deploymentsRollback(env: Env, body: Record<string, unknown>): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  if (body.preview) return Response.json({ error: "preview_readonly" }, { status: 409 });
  const result = await rollbackDeployment(open.token, open.row.account_id, open.row.script_name, String(body.versionId ?? ""), String(body.message ?? ""));
  if ("error" in result) {
    if (result.error === "invalid_input") return Response.json({ error: "invalid_input" }, { status: 400 });
    if (result.error === "reconnect") return Response.json({ error: "reconnect" }, { status: 403 });
    return Response.json({ error: result.error, detail: result.detail || "" }, { status: 502 });
  }
  await deleteInfraScript(env, open.row.script_name);
  return Response.json(result);
}

async function deploymentsVersionUrls(env: Env, body: Record<string, unknown>): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  if (typeof body.enabled !== "boolean") return Response.json({ error: "invalid_input" }, { status: 400 });
  const result = await setVersionUrls(open.token, open.row.account_id, open.row.script_name, body.enabled);
  if ("error" in result) {
    if (result.error === "reconnect") return Response.json({ error: "reconnect" }, { status: 403 });
    if (result.error === "unavailable") return Response.json({ error: "unavailable" }, { status: 502 });
    return Response.json({ error: result.error, detail: result.detail || "" }, { status: 502 });
  }
  return Response.json(result);
}

async function buildsCurrent(env: Env): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  return Response.json(await currentBuild(open.token, open.row.account_id, open.row.script_name));
}

async function buildsLatest(request: Request, env: Env): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const requested = new URL(request.url).searchParams.get("script") ?? "";
  if (requested && !SCRIPT_NAME.test(requested)) return Response.json({ error: "invalid_input" }, { status: 400 });
  const scriptName = requested || open.row.script_name;
  if (!SCRIPT_NAME.test(scriptName)) return Response.json({ error: "invalid_input" }, { status: 400 });
  return Response.json(await latestBuild(open.token, open.row.account_id, scriptName));
}

async function environmentsHandler(env: Env): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  return Response.json(await listEnvironments(open.token, open.row.account_id, open.row.script_name));
}

async function previewRead(request: Request, env: Env): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const name = previewName(new URL(request.url).searchParams.get("name") ?? "");
  if (!name) return Response.json({ error: "invalid_input" }, { status: 400 });
  const read = await readPreview(open.token, open.row.account_id, open.row.script_name, name);
  if (read === "missing") return Response.json({ error: "not_found" }, { status: 404 });
  if (read === "reconnect") return Response.json({ status: "reconnect" });
  if (read === "unavailable") return Response.json({ status: "unavailable" });
  return Response.json({ status: "ok", preview: read });
}

async function previewStatus(request: Request, env: Env): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const name = previewName(new URL(request.url).searchParams.get("name") ?? "");
  if (!name) return Response.json({ error: "invalid_input" }, { status: 400 });
  const read = await readPreviewStatus(open.token, open.row.account_id, open.row.script_name, name);
  if (read === "missing") return Response.json({ error: "not_found" }, { status: 404 });
  if (read === "reconnect") return Response.json({ status: "reconnect" });
  if (read === "unavailable") return Response.json({ status: "unavailable" });
  return Response.json({ status: "ok", ...read });
}

async function previewResolve(request: Request, env: Env): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const name = previewName(new URL(request.url).searchParams.get("name") ?? "");
  if (!name) return Response.json({ error: "invalid_input" }, { status: 400 });
  const href = await resolvePreviewUrl(open.token, open.row.account_id, open.row.script_name, name);
  if (href === "reconnect") return Response.json({ error: "reconnect" }, { status: 403 });
  if (href === "unavailable") return Response.json({ error: "unavailable" }, { status: 502 });
  if (!href) return Response.json({ error: "not_found" }, { status: 404 });
  return Response.json({ href });
}

const activityHits = new Map<string, { at: number; body: { rows: ActivityRow[] } }>();
const ACTIVITY_TTL_MS = 120_000;

type ActivityRow = {
  id: string;
  tables: number | null;
  reads: DatabaseReads | null;
  fileSize: number | null;
  region: string | null;
  jurisdiction: string | null;
  meta: "ok" | "failed";
};

async function databaseActivity(env: Env): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const cached = await loadInfraCache(env, open.row.script_name);
  const matched = cached && matchesConnection(cached, open.row.id, open.row.account_id, open.row.script_name);
  if (!matched || !cached?.document_json) return Response.json({ error: "not_found" }, { status: 404 });
  const databases = scannedDatabases(parseInfraDocument(cached));
  const key = `${open.row.id}:${databases.map((item) => item.id).join(",")}`;
  const hit = activityHits.get(key);
  if (hit && Date.now() - hit.at < ACTIVITY_TTL_MS) return Response.json(hit.body);

  const ids = databases.map((item) => item.id);
  const [tables, reads, details] = await Promise.all([
    tableCounts(open.token, open.row.account_id, ids),
    readDatabaseReads(open.token, open.row.account_id, ids).catch(() => new Map(ids.map((id) => [id, null]))),
    readDatabaseDetails(open.token, open.row.account_id, databases).catch(() => []),
  ]);
  const detailById = new Map(details.map((item) => [item.id, item]));
  const rows = databases.map((item) => {
    const detail = detailById.get(item.id);
    return {
      id: item.id,
      tables: tables.get(item.id) ?? null,
      reads: reads.get(item.id) ?? null,
      fileSize: detail?.ok ? detail.fileSize : null,
      region: detail?.ok ? detail.region : null,
      jurisdiction: detail?.ok ? detail.jurisdiction : null,
      meta: detail?.ok ? "ok" as const : "failed" as const,
    };
  });
  const body = { rows };
  activityHits.set(key, { at: Date.now(), body });
  return Response.json(body);
}

async function tableCounts(token: string, accountId: string, ids: string[]): Promise<Map<string, number | null>> {
  const counts = new Map<string, number | null>();
  for (let i = 0; i < ids.length; i += 5) {
    const rows = await Promise.all(
      ids.slice(i, i + 5).map(async (id) => {
        try {
          return [id, await countTables(token, accountId, id)] as const;
        } catch {
          return [id, null] as const;
        }
      }),
    );
    for (const [id, count] of rows) counts.set(id, count);
  }
  return counts;
}

async function databaseView(env: Env, body: Record<string, unknown>): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const id = String(body.id ?? "");
  if (!id || id.includes("/") || id.includes("?")) return Response.json({ error: "invalid_input" }, { status: 400 });

  const cached = await loadInfraCache(env, open.row.script_name);
  const matched = cached && matchesConnection(cached, open.row.id, open.row.account_id, open.row.script_name);
  if (!matched || !cached?.document_json) return Response.json({ error: "not_found" }, { status: 404 });
  const document = parseInfraDocument(cached);
  const database = scannedDatabases(document).find((item) => item.id === id);
  if (!database) return Response.json({ error: "not_found" }, { status: 404 });

  const table = typeof body.table === "string" && body.table ? body.table : undefined;
  try {
    return Response.json(await readDatabaseView(open.token, open.row.account_id, database, table, databaseQuery(body)));
  } catch (error) {
    const message = error instanceof Error ? error.message : "cloudflare_request_failed";
    if (message === "d1_unauthorized") return Response.json({ error: "d1_unauthorized" }, { status: 403 });
    if (message === "table_not_found") return Response.json({ error: "table_not_found" }, { status: 404 });
    return Response.json({ error: "cloudflare_request_failed" }, { status: 502 });
  }
}

async function databaseUpdate(env: Env, body: Record<string, unknown>): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const id = String(body.id ?? "");
  if (!id || id.includes("/") || id.includes("?")) return Response.json({ error: "invalid_input" }, { status: 400 });

  const cached = await loadInfraCache(env, open.row.script_name);
  const matched = cached && matchesConnection(cached, open.row.id, open.row.account_id, open.row.script_name);
  if (!matched || !cached?.document_json) return Response.json({ error: "not_found" }, { status: 404 });
  const database = scannedDatabases(parseInfraDocument(cached)).find((item) => item.id === id);
  if (!database) return Response.json({ error: "not_found" }, { status: 404 });

  let write: ReturnType<typeof databaseWrites>;
  try {
    write = databaseWrites(body);
  } catch {
    return Response.json({ error: "invalid_input" }, { status: 400 });
  }
  try {
    await writeDatabase(open.token, open.row.account_id, database.id, write.table, write.updates, write.deletes);
    return Response.json({ ok: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : "cloudflare_request_failed";
    if (message === "d1_write_unauthorized" || message === "d1_unauthorized") return Response.json({ error: "d1_write_unauthorized" }, { status: 403 });
    if (message === "table_not_found") return Response.json({ error: "table_not_found" }, { status: 404 });
    if (message === "invalid_value" || message === "invalid_input") return Response.json({ error: message }, { status: 400 });
    return Response.json({ error: "cloudflare_request_failed" }, { status: 502 });
  }
}

async function kvView(env: Env, body: Record<string, unknown>): Promise<Response> {
  const open = await openBound(env, "kv_namespace", namespaceId(body.id));
  if (open instanceof Response) return open;
  const prefix = typeof body.prefix === "string" ? body.prefix : "";
  const cursor = typeof body.cursor === "string" ? body.cursor : "";
  try {
    return Response.json(await readKvView(open.token, open.accountId, open.resource, prefix, cursor));
  } catch (error) {
    return dataError(error, "kv_unauthorized");
  }
}

async function kvUpdate(env: Env, body: Record<string, unknown>): Promise<Response> {
  const open = await openBound(env, "kv_namespace", namespaceId(body.id));
  if (open instanceof Response) return open;
  let write: ReturnType<typeof kvWrites>;
  try {
    write = kvWrites(body);
  } catch {
    return Response.json({ error: "invalid_input" }, { status: 400 });
  }
  try {
    await writeKv(open.token, open.accountId, open.resource.id, write.updates, write.deletes);
    return Response.json({ ok: true });
  } catch (error) {
    return dataError(error, "kv_write_unauthorized");
  }
}

const AI_BIND_CAP = 40;

async function aiBindings(env: Env): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.account_id) return Response.json({ error: "not_connected" }, { status: 401 });
  if (!open.row.script_name) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const document = await loadConnectionDocument(env, open.token, open.row, open.row.account_id, open.row.script_name);
  const listed = projectAiBindings(document);
  if (listed.length === 0) return Response.json({ source: "no_ai_binding", metrics: "unavailable", bindings: [] });
  const catalog = await attachAiStats(open.token, open.row.account_id, listed);
  return Response.json({ source: "bindings", ...catalog });
}

// `{ type: "ai" }` is Workers AI. There is no gateway id on settings.
function projectAiBindings(document: InfraDocument): { script: string; variable: string }[] {
  const primary = document.primary;
  const rows: { script: string; variable: string }[] = [];
  for (const worker of document.workers) {
    if (!worker.script) continue;
    for (const binding of worker.bindings) {
      if (binding.type !== "ai") continue;
      rows.push({ script: worker.script, variable: binding.variable || binding.resourceName || "AI" });
    }
  }
  return rows
    .sort((left, right) => {
      if (left.script === primary && right.script !== primary) return -1;
      if (right.script === primary && left.script !== primary) return 1;
      return left.script.localeCompare(right.script) || left.variable.localeCompare(right.variable);
    })
    .slice(0, AI_BIND_CAP);
}

async function r2Buckets(env: Env): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.account_id) return Response.json({ error: "not_connected" }, { status: 401 });
  const names = await primaryBindingIds(env, open, "r2_bucket");
  if (names instanceof Response) return names;
  try {
    const catalog = await readR2Catalog(open.token, open.row.account_id);
    return Response.json({ ...catalog, buckets: catalog.buckets.filter((bucket) => names.has(bucket.name)) });
  } catch (error) {
    return dataError(error, "r2_unauthorized");
  }
}

async function r2Objects(env: Env, body: Record<string, unknown>): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.account_id) return Response.json({ error: "not_connected" }, { status: 401 });
  const denied = await rejectUnboundR2(env, open, typeof body.bucket === "string" ? body.bucket : "");
  if (denied) return denied;
  try {
    return Response.json(await readR2Objects(open.token, open.row.account_id, body));
  } catch (error) {
    return dataError(error, "r2_unauthorized");
  }
}

async function r2Bucket(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") return Response.json({ error: "not_found" }, { status: 404 });
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.account_id) return Response.json({ error: "not_connected" }, { status: 401 });
  const url = new URL(request.url);
  const denied = await rejectUnboundR2(env, open, url.searchParams.get("bucket") ?? "");
  if (denied) return denied;
  try {
    return Response.json(await readR2Bucket(open.token, open.row.account_id, url.searchParams.get("bucket") ?? "", url.searchParams.get("jurisdiction") ?? ""));
  } catch (error) {
    return dataError(error, "r2_unauthorized");
  }
}

// The object body streams straight through: the router only adds CORS headers, it never reads the body.
async function r2Object(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") return Response.json({ error: "not_found" }, { status: 404 });
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.account_id) return Response.json({ error: "not_connected" }, { status: 401 });
  const url = new URL(request.url);
  const denied = await rejectUnboundR2(env, open, url.searchParams.get("bucket") ?? "");
  if (denied) return denied;
  try {
    return await readR2ObjectResponse(open.token, open.row.account_id, url.searchParams, request.headers);
  } catch (error) {
    return dataError(error, "r2_unauthorized");
  }
}

export async function rejectUnboundR2(env: Env, open: { token: string; row: Row }, name: string): Promise<Response | null> {
  if (!name) return null;
  const names = await primaryBindingIds(env, open, "r2_bucket");
  if (names instanceof Response) return names;
  return names.has(name) ? null : Response.json({ error: "not_found" }, { status: 404 });
}

export async function primaryBindingIds(env: Env, open: { token: string; row: Row }, type: string): Promise<Set<string> | Response> {
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const document = await loadConnectionDocument(env, open.token, open.row, open.row.account_id, open.row.script_name);
  const primary = document.primary || open.row.script_name;
  const ids = new Set<string>();
  for (const worker of document.workers) {
    if (worker.script !== primary) continue;
    for (const binding of worker.bindings) {
      if (binding.type !== type || !binding.resourceId) continue;
      ids.add(binding.resourceId);
    }
  }
  return ids;
}

async function checkService(env: Env, body: Record<string, unknown>): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.account_id) return Response.json({ error: "not_connected" }, { status: 401 });
  const type = String(body.type ?? "");
  const name = String(body.name ?? "").trim();
  if (!isServiceId(type) || !name) return Response.json({ error: "invalid_input" }, { status: 400 });
  try {
    return Response.json(await checkServiceName(open.token, open.row.account_id, type, name));
  } catch (error) {
    return serviceError(error);
  }
}

async function createService(env: Env, body: Record<string, unknown>): Promise<Response> {
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  let parsed: ReturnType<typeof readServiceRequest>;
  try {
    parsed = readServiceRequest(body);
  } catch {
    return Response.json({ error: "invalid_input" }, { status: 400 });
  }
  try {
    const document = await loadConnectionDocument(env, open.token, open.row, open.row.account_id, open.row.script_name);
    const allowed = new Set(document.workers.map((worker) => worker.script).filter(Boolean));
    const created = await createAndBindService(open.token, open.row.account_id, allowed, parsed);
    const next = {
      ...document,
      workers: attachCreatedBinding(document.workers, created, parsed.workers, parsed.config),
    };
    try {
      await writeInfraDocument(env, open.row.account_id, open.row.script_name, next);
    } catch (error) {
      console.error("cache_patch_failed", error instanceof Error ? error.message : "error");
    }
    return Response.json({ ...created, workers: parsed.workers });
  } catch (error) {
    return serviceError(error);
  }
}

export function serviceError(error: unknown): Response {
  const message = error instanceof Error ? error.message : "request_failed";
  if (message === "invalid_input") return Response.json({ error: "invalid_input" }, { status: 400 });
  if (message === "name_taken") return Response.json({ error: "name_taken" }, { status: 409 });
  if (message === "binding_exists") return Response.json({ error: "binding_exists" }, { status: 409 });
  if (message === "worker_not_in_project") return Response.json({ error: "worker_not_in_project" }, { status: 400 });
  if (message === "preview_missing") return Response.json({ error: "preview_missing" }, { status: 404 });
  if (message === "preview_bind_unavailable") return Response.json({ error: "preview_bind_unavailable" }, { status: 409 });
  if (message === "reconnect" || message.endsWith("_unauthorized")) return Response.json({ error: "reconnect" }, { status: 403 });
  return Response.json({ error: "create_failed" }, { status: 502 });
}

export async function loadConnectionDocument(env: Env, token: string, session: { id: string }, accountId: string, scriptName: string): Promise<InfraDocument> {
  const connectionId = session.id;
  const cached = await loadInfraCache(env, scriptName);
  if (cached && matchesConnection(cached, connectionId, accountId, scriptName) && cached.document_json) return parseInfraDocument(cached);
  const document = stripScan(await scanMapFill(token, accountId, scriptName));
  await writeInfraDocument(env, accountId, scriptName, document);
  return document;
}

async function vectorView(env: Env, body: Record<string, unknown>): Promise<Response> {
  const open = await openBound(env, "vectorize", indexName(body.id));
  if (open instanceof Response) return open;
  const cursor = typeof body.cursor === "string" ? body.cursor : "";
  try {
    return Response.json(await readVectorView(open.token, open.accountId, open.resource, cursor));
  } catch (error) {
    return dataError(error, "vectorize_unauthorized");
  }
}

export async function openBound(
  env: Env,
  type: string,
  id: string | null,
): Promise<{ token: string; accountId: string; resource: { id: string; name: string } } | Response> {
  if (!id) return Response.json({ error: "invalid_input" }, { status: 400 });
  const open = await openGrant(env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const cached = await loadInfraCache(env, open.row.script_name);
  const matched = cached && matchesConnection(cached, open.row.id, open.row.account_id, open.row.script_name);
  if (!matched || !cached?.document_json) return Response.json({ error: "not_found" }, { status: 404 });
  const resource = boundResource(parseInfraDocument(cached), type, id);
  if (!resource) return Response.json({ error: "not_found" }, { status: 404 });
  return { token: open.token, accountId: open.row.account_id, resource };
}

export function boundResource(document: InfraDocument, type: string, id: string): { id: string; name: string } | null {
  for (const worker of document.workers) {
    for (const binding of worker.bindings) {
      if (binding.type === type && binding.resourceId === id) return { id, name: binding.resourceName || binding.variable || id };
    }
  }
  return null;
}

export function dataError(error: unknown, denied: string): Response {
  const message = error instanceof Error ? error.message : "cloudflare_request_failed";
  if (message === denied || message === "kv_unauthorized" || message === "kv_write_unauthorized" || message === "vectorize_unauthorized" || message === "r2_unauthorized") {
    return Response.json({ error: message }, { status: 403 });
  }
  if (message === "cursor_expired") return Response.json({ error: "cursor_expired" }, { status: 409 });
  if (message === "not_found") return Response.json({ error: "not_found" }, { status: 404 });
  if (message === "invalid_input" || message === "invalid_value" || message === "value_not_text" || message === "expires_soon") {
    return Response.json({ error: message }, { status: 400 });
  }
  return Response.json({ error: "cloudflare_request_failed" }, { status: 502 });
}

export function scannedDatabases(document: InfraDocument): { id: string; name: string; script: string }[] {
  const seen = new Set<string>();
  const rows: { id: string; name: string; script: string }[] = [];
  for (const worker of document.workers) {
    for (const binding of worker.bindings) {
      if (binding.type !== "d1" || !binding.resourceId || seen.has(binding.resourceId)) continue;
      seen.add(binding.resourceId);
      rows.push({ id: binding.resourceId, name: binding.resourceName || binding.variable, script: worker.script });
    }
  }
  return rows;
}
