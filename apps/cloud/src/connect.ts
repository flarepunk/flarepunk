import { accountCall } from "./cf-account.ts";
import { cfGet } from "./cf.ts";
import { attachAiStats } from "./workers-ai.ts";
import { countTables, databaseQuery, databaseWrites, readDatabaseView, writeDatabase } from "./d1.ts";
import { kvWrites, namespaceId, readKvView, writeKv } from "./kv.ts";
import { readR2Bucket, readR2Catalog, readR2Objects, readR2ObjectResponse } from "./r2.ts";
import { indexName, readVectorView } from "./vectorize.ts";
import { oauthConfig, type Env } from "./env.ts";
import { agentReconnectNeeded } from "./mcp/connection-tokens.ts";
import { activityFeedResponse, cloudProjectsResponse, listSessionOrgs, sessionOrg, sessionScope, setActiveOrg } from "./mcp/activity-feed.ts";
import { HEADER_CONNECTION, HEADER_ORG, HEADER_SESSION } from "./mcp/project-live-core.ts";
import { signInWithCloudflare } from "./mcp/identity.ts";
import { acceptInvite, createInvite, leaveOrg, listMembers, peekInvite, removeMember, renameOrg, revokeInvite } from "./mcp/members.ts";
import {
  acquireRefreshLease,
  deleteInfraCache,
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
import { F, openField } from "./project-crypto.ts";
import { openForSession, SEAL_CODE_VERIFIER, SEAL_REFRESH_TOKEN, sealForSession, sealInfraPurpose } from "./session-crypto.ts";
import { listEnvironments } from "./environments.ts";
import { currentBuild, latestBuild } from "./builds.ts";
import { fetchSiteIcon, productionSiteUrl } from "./icon.ts";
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

const COOKIE = "fp_connect";
const IDLE_MS = 12 * 60 * 60 * 1000;
const ABSOLUTE_MS = 7 * 24 * 60 * 60 * 1000;
const STATE_MS = 10 * 60 * 1000;
const SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
const CREATE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export type SessionKey = { id: string; secret: string };

export type Row = {
  id: string;
  account_id: string | null;
  account_name: string | null;
  zone_name: string | null;
  refresh_token: string | null;
  script_name: string | null;
  user_email: string | null;
  code_verifier: string | null;
  oauth_state: string | null;
  state_expires_at: string | null;
  cf_connection_id: string | null;
  created_at: string;
  updated_at: string;
  /** The raw fp_connect cookie, never stored. It is the key for every sealed column on this row. */
  secret: string;
};

const callbackHits = new Map<string, { count: number; reset: number }>();
const accessTokens = new Map<string, { token: string; until: number }>();

function logGrantScopes(scope: unknown) {
  const granted = String(scope ?? "")
    .split(" ")
    .map((item) => item.trim())
    .filter(Boolean);
  console.info("oauth_grant_scopes", granted.sort().join(" "));
  if (!granted.includes("artifacts.write")) console.error("oauth_scope_missing", "artifacts.write");
  if (!granted.includes("workers-scripts.edit")) console.error("oauth_scope_missing", "workers-scripts.edit");
  if (!granted.includes("workers-scripts.admin")) console.error("oauth_scope_missing", "workers-scripts.admin");
  if (!granted.includes("dynamic-redirect.read")) console.error("oauth_scope_missing", "dynamic-redirect.read");
  if (!granted.includes("d1.write")) console.error("oauth_scope_missing", "d1.write");
  if (!granted.includes("workers-kv-storage.write")) console.error("oauth_scope_missing", "workers-kv-storage.write");
  if (!granted.includes("workers-r2.write")) console.error("oauth_scope_missing", "workers-r2.write");
}
const refreshing = new Map<string, Promise<string | null>>();
const mapScans = new Map<string, Promise<Scan>>();
const REFRESH_LEASE_MS = 300_000;
// The infra_cache.refreshing_until column is written before a map scan and checked so
// another isolate skips while the lease is unexpired. acquireRefreshLease handles it.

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

export async function handleConnect(
  request: Request,
  path: string,
  env: Env,
  body: Record<string, unknown>,
  ctx?: ExecutionContext,
): Promise<Response> {
  if (path === "/cloud/v1/connect/login") return login(request, env);
  if (path === "/cloud/v1/connect/callback") return callback(request, env);
  if (path === "/cloud/v1/connect/status") return status(request, env);
  if (path === "/cloud/v1/connect/workers") return workers(request, env);
  if (path === "/cloud/v1/connect/worker") return selectWorker(request, env, body);
  if (path === "/cloud/v1/connect/worker/create") return createWorker(request, env, body);
  if (path === "/cloud/v1/connect/worker/clear") return clearWorker(request, env);
  if (path === "/cloud/v1/connect/activity") return activityFeed(request, env);
  if (path === "/cloud/v1/connect/live") return projectLive(request, env);
  if (path === "/cloud/v1/connect/projects") return cloudProjects(request, env);
  if (path.startsWith("/cloud/v1/connect/projects/")) return dashboardProjects(request, path, env, body, ctx);
  if (path === "/cloud/v1/connect/orgs") return orgs(request, env);
  if (path === "/cloud/v1/connect/orgs/active") return activeOrg(request, env, body);
  if (path === "/cloud/v1/connect/invites/peek") return peekInvite(env, new URL(request.url));
  if (path.startsWith("/cloud/v1/connect/org/") || path === "/cloud/v1/connect/invites/accept") return memberRoute(request, path, env, body, ctx);
  if (path === "/cloud/v1/connect/architecture") return architecture(request, env, ctx);
  if (path === "/cloud/v1/connect/architecture/live") return architectureLive(request, env);
  if (path === "/cloud/v1/connect/workers/metrics") return workerMetrics(request, env);
  if (path === "/cloud/v1/connect/free-tier") return freeTier(request, env);
  if (path === "/cloud/v1/connect/workers/config") return workerConfig(request, env, body);
  if (path === "/cloud/v1/connect/workers/logs") return workerLogs(request, env);
  if (path === "/cloud/v1/connect/workers/logs/live") return workerLogsLive(request, env);
  if (path === "/cloud/v1/connect/icon") return siteIcon(request, env);
  if (path === "/cloud/v1/connect/defaults") return defaultsWrite(request, env, body);
  if (path === "/cloud/v1/connect/previews") return previews(request, env);
  if (path === "/cloud/v1/connect/deployments") return deployments(request, env);
  if (path === "/cloud/v1/connect/deployments/rollback") return deploymentsRollback(request, env, body);
  if (path === "/cloud/v1/connect/deployments/version-urls") return deploymentsVersionUrls(request, env, body);
  if (path === "/cloud/v1/connect/builds/current") return buildsCurrent(request, env);
  if (path === "/cloud/v1/connect/builds/latest") return buildsLatest(request, env);
  if (path === "/cloud/v1/connect/environments") return environmentsHandler(request, env);
  if (path === "/cloud/v1/connect/previews/read") return previewRead(request, env);
  if (path === "/cloud/v1/connect/previews/status") return previewStatus(request, env);
  if (path === "/cloud/v1/connect/previews/resolve") return previewResolve(request, env);
  if (path === "/cloud/v1/connect/databases/activity") return databaseActivity(request, env);
  if (path === "/cloud/v1/connect/database") return databaseView(request, env, body);
  if (path === "/cloud/v1/connect/database/update") return databaseUpdate(request, env, body);
  if (path === "/cloud/v1/connect/kv") return kvView(request, env, body);
  if (path === "/cloud/v1/connect/kv/update") return kvUpdate(request, env, body);
  if (path === "/cloud/v1/connect/vectorize") return vectorView(request, env, body);
  if (path === "/cloud/v1/connect/ai") return aiBindings(request, env);
  if (path === "/cloud/v1/connect/services") return createService(request, env, body);
  if (path === "/cloud/v1/connect/services/check") return checkService(request, env, body);
  if (path.startsWith("/cloud/v1/connect/services/")) {
    const { serviceRoute } = await import("./service-routes/registry.ts");
    return serviceRoute(request, path, env, body);
  }
  if (path === "/cloud/v1/connect/r2/buckets") return r2Buckets(request, env);
  if (path === "/cloud/v1/connect/r2") return r2Objects(request, env, body);
  if (path === "/cloud/v1/connect/r2/bucket") return r2Bucket(request, env);
  if (path === "/cloud/v1/connect/r2/object") return r2Object(request, env);
  if (path === "/cloud/v1/connect/teardown/plan") return teardownPlan(request, env, body);
  if (path === "/cloud/v1/connect/teardown") return teardownRun(request, env, body);
  if (path === "/cloud/v1/connect/disconnect") return disconnect(request, env);
  if (path === "/cloud/v1/connect/feedback") return feedback(request, env, body);
  if (path === "/cloud/v1/connect/repos") return accountRepos(request, env);
  if (path === "/cloud/v1/connect/repo" || path.startsWith("/cloud/v1/connect/repo/")) return repo(request, path, env, body, ctx);
  return Response.json({ error: "not_found" }, { status: 404 });
}

// Support Modal: session-cookie only (no Cloudflare token refresh). Sender identity comes from the session row,
// never from the request body, so the email's From/Reply-To can't be spoofed by the client.
async function feedback(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const row = await session(request, env);
  if (!row) return Response.json({ error: "not_connected" }, { status: 401 });
  const { parseFeedback, sendFeedback } = await import("./feedback.ts");
  const input = parseFeedback(body);
  if (!input) return Response.json({ error: "invalid_input" }, { status: 400 });
  // Email only: it is the sign-in username. Flarepunk never reads or stores a person's name.
  const email = row.user_email || (await accountEmail(env, row));
  return sendFeedback(env, input, { email, accountId: row.account_id, scriptName: row.script_name, connectionId: row.cf_connection_id }, row.id);
}

async function accountRepos(request: Request, env: Env): Promise<Response> {
  const open = await openGrant(request, env);
  if (open instanceof Response) return open;
  if (!open.row.account_id) return Response.json({ error: "not_connected" }, { status: 401 });
  const listed = await listAccountRepos(open.token, open.row.account_id);
  if (listed === "reconnect") return Response.json({ status: "reconnect", repos: [] });
  if (listed === "unavailable") return Response.json({ status: "unavailable", repos: [] });
  return Response.json({ status: "ok", repos: listed });
}

async function repo(request: Request, path: string, env: Env, body: Record<string, unknown>, ctx?: ExecutionContext): Promise<Response> {
  const open = await openGrant(request, env);
  if (open instanceof Response) return open;
  if (!open.row.cf_connection_id) return Response.json({ error: "reconnect_required" }, { status: 401 });
  const scope = await sessionScope(env.DB, open.row);
  if (!scope) return Response.json({ error: "reconnect_required" }, { status: 401 });
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  if (scope.cfAccountId !== open.row.account_id) return Response.json({ error: "reconnect_required" }, { status: 409 });
  return handleRepo(request, path, env, body, {
    token: open.token,
    accountId: open.row.account_id,
    scriptName: open.row.script_name,
    orgId: scope.orgId,
    cfConnectionId: open.row.cf_connection_id,
    ownerAccountId: scope.ownerAccountId,
    projectIds: await siblingProjects(env.DB, env.TOKEN_ENCRYPTION_KEY, scope.orgId, scope.cfAccountId, open.row.script_name),
    waiter: ctx,
  });
}

async function login(request: Request, env: Env): Promise<Response> {
  const config = oauthConfig(env);
  if (!config) return Response.json({ error: "oauth_not_configured" }, { status: 503 });
  const sessionId = readCookie(request) ?? randomToken();
  const sessionHash = await sha256(sessionId);
  const state = randomToken(16);
  const verifier = randomToken();
  const challenge = await codeChallenge(verifier);
  const now = new Date();
  const expires = new Date(now.getTime() + STATE_MS).toISOString();
  await env.DB.prepare(
    `INSERT INTO connections (id, device_code, refresh_token, account_id, zone_name, script_name, code_verifier, oauth_state, state_expires_at, created_at, updated_at)
     VALUES (?, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       code_verifier = excluded.code_verifier,
       oauth_state = excluded.oauth_state,
       state_expires_at = excluded.state_expires_at,
       updated_at = excluded.updated_at`,
  )
    .bind(sessionHash, await sealForSession(sessionId, SEAL_CODE_VERIFIER, verifier), await sha256(state), expires, now.toISOString(), now.toISOString())
    .run();

  const url = new URL("https://dash.cloudflare.com/oauth2/auth");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("scope", config.scopes);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return redirect(url.toString(), sessionCookie(sessionId, config.dashboardOrigin.startsWith("https:")));
}

// client_secret_basic sends the credentials in the Authorization header instead of the POST body. This worker's OAuth client
// is registered as client_secret_post (credentials in the POST body), which is the default; basicAuth is only used when
// OAUTH_TOKEN_AUTH_METHOD=client_secret_basic. RFC 6749 2.3.1 requires both halves to be
// application/x-www-form-urlencoded before they are joined and base64'd, since a Cloudflare client secret can contain +, /
// or =.
function basicAuth(clientId: string, clientSecret: string): string {
  return `Basic ${btoa(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`)}`;
}

async function callback(request: Request, env: Env): Promise<Response> {
  const config = oauthConfig(env);
  if (!config) return Response.json({ error: "oauth_not_configured" }, { status: 503 });
  if (!allowCallback(request)) return redirect(oauthDone(config.dashboardOrigin, "rate_limited"));
  const url = new URL(request.url);
  const fail = (error: string) => redirect(oauthDone(config.dashboardOrigin, error));
  if (url.searchParams.get("error") === "invalid_scope") {
    const description = url.searchParams.get("error_description") ?? "";
    const missing = /scope '([^']+)'/.exec(description)?.[1] ?? "";
    console.error("oauth_invalid_scope", missing || description);
    return redirect(oauthDone(config.dashboardOrigin, "invalid_scope", missing));
  }
  if (url.searchParams.get("error")) {
    console.error("oauth_authorize_rejected", url.searchParams.get("error"), url.searchParams.get("error_description") ?? "");
    return fail("oauth_failed");
  }
  const code = url.searchParams.get("code") ?? "";
  const state = url.searchParams.get("state") ?? "";
  const sessionId = readCookie(request);
  if (!code || !state || !sessionId) {
    console.error("oauth_callback_missing", Boolean(code), Boolean(state), Boolean(sessionId));
    return fail("invalid_state");
  }
  const row = await loadSession(env, sessionId);
  if (!row?.code_verifier || !row.oauth_state || !row.state_expires_at) return fail("invalid_state");
  if (row.oauth_state !== (await sha256(state)) || Date.parse(row.state_expires_at) < Date.now()) return fail("invalid_state");

  // client_secret_post (the default) puts client_id/client_secret in the POST body; client_secret_basic puts them in the
  // Authorization header built by basicAuth(). One or the other, never both.
  const basic = config.tokenAuthMethod === "client_secret_basic";
  const tokenHeaders: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (basic) tokenHeaders.authorization = basicAuth(config.clientId, config.clientSecret);
  const tokenBody = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: config.redirectUri,
    code_verifier: (await openForSession(sessionId, SEAL_CODE_VERIFIER, row.code_verifier)) ?? "",
  });
  if (!basic) {
    tokenBody.set("client_id", config.clientId);
    tokenBody.set("client_secret", config.clientSecret);
  }
  const response = await fetch("https://dash.cloudflare.com/oauth2/token", {
    method: "POST",
    headers: tokenHeaders,
    body: tokenBody,
    signal: AbortSignal.timeout(10000),
  });
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  const accessToken = String(data.access_token ?? "");
  const refreshToken = String(data.refresh_token ?? "");
  await clearVerifier(env, row.id);
  if (!response.ok || !accessToken) {
    console.error("oauth_token_exchange_failed", response.status, String(data.error ?? ""), String(data.error_description ?? ""));
    return fail("oauth_failed");
  }
  if (!refreshToken) {
    console.error("oauth_no_refresh");
    return fail("oauth_no_refresh");
  }
  // A reconnect mints a new grant. Drop the cached access token or the next call keeps the old scopes for up to an hour.
  accessTokens.delete(row.id);
  logGrantScopes(data.scope);

  const account = await firstAccount(accessToken);
  if (!account) {
    console.error("oauth_no_account");
    return fail("oauth_no_account");
  }
  // One /user read per sign-in, email only (the sign-in username). Names are never requested from the response or stored.
  const email = await userEmail(accessToken);
  await deleteInfraCache(env.DB, row.id);
  const now = new Date().toISOString();
  // Link first, then mark the session usable: one UPDATE sets refresh_token and cf_connection_id, so status never shows
  // `connected` with `linked: false` while linking runs (status reads `pending` until refresh_token is set).
  const cfConnectionId = await linkCfConnection(env, { accessToken, refreshToken, scopes: String(data.scope ?? "") }, account.accountId);
  await env.DB.prepare(
    `UPDATE connections
     SET refresh_token = ?, refresh_token_hash = ?, cf_connection_id = ?, account_id = ?, account_name = ?, zone_name = ?, script_name = NULL, user_email = ?, code_verifier = NULL, oauth_state = NULL, state_expires_at = NULL, updated_at = ?
     WHERE id = ?`,
  )
    .bind(await sealForSession(sessionId, SEAL_REFRESH_TOKEN, refreshToken), await sha256(refreshToken), cfConnectionId, account.accountId, account.accountName, account.zoneName, email, now, row.id)
    .run();
  return redirect(oauthDone(config.dashboardOrigin));
}

/** Best-effort: records the Cloudflare identity and returns the Connection id, or null on failure. Stores no token. */
export async function linkCfConnection(env: Env, tokens: { accessToken: string; refreshToken: string; scopes: string }, cfAccountId: string): Promise<string | null> {
  try {
    const identity = await signInWithCloudflare(env, tokens, cfAccountId, undefined, "dashboard");
    return identity.connectionId;
  } catch (error) {
    console.error("cf_connection_link_failed", error instanceof Error ? error.message : "error");
    return null;
  }
}

async function status(request: Request, env: Env): Promise<Response> {
  if (!oauthConfig(env)) return Response.json({ error: "oauth_not_configured" }, { status: 503 });
  const row = await session(request, env);
  if (!row) return Response.json({ status: "disconnected" });
  if (!row.refresh_token) return Response.json({ status: "pending" });
  const email = await ensureEmail(request, env, row);
  const activeScope = await sessionScope(env.DB, row);
  const org = activeScope
    ? await env.DB
        .prepare("SELECT o.id, o.name, m.role FROM organizations o JOIN memberships m ON m.org_id = o.id AND m.account_id = ? WHERE o.id = ?")
        .bind(activeScope.ownerAccountId, activeScope.orgId)
        .first<{ id: string; name: string; role: string }>()
    : null;
  return Response.json({
    status: "connected",
    org: org ?? null,
    linked: row.cf_connection_id !== null,
    agent_reconnect: row.cf_connection_id !== null && (await agentReconnectNeeded(env.DB, row.cf_connection_id)),
    accountId: row.account_id,
    accountName: await accountName(env, row),
    zoneName: row.zone_name,
    scriptName: row.script_name,
    email,
  });
}

async function workers(request: Request, env: Env): Promise<Response> {
  const open = await openGrant(request, env);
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

async function createWorker(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const open = await openGrant(request, env);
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
  await env.DB.prepare("UPDATE connections SET script_name = ?, updated_at = ? WHERE id = ?")
    .bind(scriptName, new Date().toISOString(), open.row.id)
    .run();
  return Response.json({
    scriptName,
    compatibilityDate: LAUNCH_COMPATIBILITY_DATE,
    resources: created.map(({ type, name, binding, resourceId }) => ({ type, name, binding, resourceId })),
  });
}

async function selectWorker(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const open = await openGrant(request, env);
  if (open instanceof Response) return open;
  if (body.scriptName === null || body.scriptName === "") {
    await env.DB.prepare("UPDATE connections SET script_name = NULL, updated_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), open.row.id)
      .run();
    return Response.json({ scriptName: null });
  }
  const scriptName = String(body.scriptName ?? "");
  if (!SCRIPT_NAME.test(scriptName)) return Response.json({ error: "invalid_input" }, { status: 400 });
  const listed = await accountWorkers(open.token, open.row.account_id);
  if (!listed.some((worker) => worker.name === scriptName)) {
    return Response.json({ error: "worker_not_found" }, { status: 404 });
  }
  await env.DB.prepare("UPDATE connections SET script_name = ?, updated_at = ? WHERE id = ?")
    .bind(scriptName, new Date().toISOString(), open.row.id)
    .run();
  return Response.json({ scriptName });
}

const TEARDOWN_ERRORS: Record<string, number> = { invalid_input: 400, not_found: 404, production_environment: 409, confirm_mismatch: 409, reconnect: 403 };

function teardownError(error: unknown): Response {
  const code = error instanceof Error ? error.message : "request_failed";
  const status = TEARDOWN_ERRORS[code];
  if (status) return Response.json({ error: code }, { status });
  console.error("teardown_failed", code);
  return Response.json({ error: "request_failed" }, { status: 500 });
}

async function teardownPlan(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  if (request.method !== "POST") return Response.json({ error: "not_found" }, { status: 404 });
  const open = await openGrant(request, env);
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
  const open = await openGrant(request, env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  try {
    const input = parseExecute(body);
    const result = await executeTeardown(open.token, open.row.account_id, open.row.script_name, input);
    for (const row of input.workers) {
      if (!row.preview) await deleteInfraScript(env.DB, open.row.id, row.script);
    }
    if (input.preview) await deleteInfraScript(env.DB, open.row.id, open.row.script_name);
    return Response.json(result);
  } catch (error) {
    return teardownError(error);
  }
}

async function clearWorker(request: Request, env: Env): Promise<Response> {
  const open = await openGrant(request, env);
  if (open instanceof Response) return open;
  if (open.row.script_name) await deleteInfraScript(env.DB, open.row.id, open.row.script_name);
  await env.DB.prepare("UPDATE connections SET script_name = NULL, updated_at = ? WHERE id = ?")
    .bind(new Date().toISOString(), open.row.id)
    .run();
  return Response.json({ scriptName: null });
}

// Dashboard-session reads of the Organization's activity and Projects. They use the cookie session only: no token
// refresh (openGrant), no Cloudflare call, and the session's updated_at is left alone so polling cannot defeat the idle timeout.
async function activityFeed(request: Request, env: Env): Promise<Response> {
  const row = await session(request, env);
  if (!row) return Response.json({ error: "not_connected" }, { status: 401 });
  return activityFeedResponse(env.DB, env.TOKEN_ENCRYPTION_KEY, row, new URL(request.url));
}

// WebSocket upgrade to the Organization's ProjectLive Durable Object. Same gates as workerLogsLive, but cookie session only:
// no openGrant, no Cloudflare call, no updated_at touch. The org comes from the linked connection, never from the request;
// the internal headers are overwritten here so a client cannot choose its Organization.
async function projectLive(request: Request, env: Env): Promise<Response> {
  const allow = oauthConfig(env)?.dashboardOrigin ?? "";
  const origin = request.headers.get("origin") ?? "";
  if (!allow || origin !== allow) return Response.json({ error: "invalid_origin" }, { status: 403 });
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return Response.json({ error: "upgrade_required" }, { status: 426 });
  const row = await session(request, env);
  if (!row?.cf_connection_id) return Response.json({ error: row ? "reconnect_required" : "not_connected" }, { status: 401 });
  const orgId = await sessionOrg(env.DB, row);
  if (!orgId) return Response.json({ error: "reconnect_required" }, { status: 401 });
  const headers = new Headers(request.headers);
  headers.delete("cookie");
  headers.set(HEADER_ORG, orgId);
  headers.set(HEADER_SESSION, row.id);
  headers.set(HEADER_CONNECTION, row.cf_connection_id);
  return env.PROJECT_LIVE.get(env.PROJECT_LIVE.idFromName(orgId)).fetch(new Request(request, { headers }));
}

async function orgs(request: Request, env: Env): Promise<Response> {
  const row = await session(request, env);
  if (!row) return Response.json({ error: "not_connected" }, { status: 401 });
  const listed = await listSessionOrgs(env.DB, row);
  if (!listed) return Response.json({ error: "reconnect_required" }, { status: 401 });
  return Response.json(listed);
}

async function activeOrg(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const row = await session(request, env);
  if (!row) return Response.json({ error: "not_connected" }, { status: 401 });
  if (!row.cf_connection_id) return Response.json({ error: "reconnect_required" }, { status: 401 });
  const orgId = typeof body.org_id === "string" ? body.org_id : "";
  if (!orgId) return Response.json({ error: "invalid_input" }, { status: 400 });
  if (!(await setActiveOrg(env.DB, row, orgId))) return Response.json({ error: "not_a_member" }, { status: 403 });
  return Response.json({ ok: true });
}

// Org members, invites, leave and rename (6B.2, 6B.5). Cookie session only, like the other org routes.
async function memberRoute(request: Request, path: string, env: Env, body: Record<string, unknown>, ctx?: ExecutionContext): Promise<Response> {
  const row = await session(request, env);
  if (!row) return Response.json({ error: "not_connected" }, { status: 401 });
  if (!row.cf_connection_id) return Response.json({ error: "reconnect_required" }, { status: 401 });
  if (path === "/cloud/v1/connect/org/members") return listMembers(env, row);
  if (path === "/cloud/v1/connect/org/invites") return createInvite(env, row, body, ctx);
  if (path === "/cloud/v1/connect/org/invites/revoke") return revokeInvite(env, row, body);
  if (path === "/cloud/v1/connect/invites/accept") return acceptInvite(env, row, body, ctx);
  if (path === "/cloud/v1/connect/org/members/remove") return removeMember(env, row, body, ctx);
  if (path === "/cloud/v1/connect/org/leave") return leaveOrg(env, row, ctx);
  if (path === "/cloud/v1/connect/org/rename") return renameOrg(env, row, body, ctx);
  return Response.json({ error: "not_found" }, { status: 404 });
}

async function dashboardProjects(request: Request, path: string, env: Env, body: Record<string, unknown>, ctx?: ExecutionContext): Promise<Response> {
  const row = await session(request, env);
  if (!row) return Response.json({ error: "not_connected" }, { status: 401 });
  const { dashboardProjectRoute } = await import("./dashboard-projects.ts");
  return dashboardProjectRoute(path, env, row, body, ctx);
}

async function cloudProjects(request: Request, env: Env): Promise<Response> {
  const row = await session(request, env);
  if (!row) return Response.json({ error: "not_connected" }, { status: 401 });
  return cloudProjectsResponse(env.DB, env.TOKEN_ENCRYPTION_KEY, row);
}

export const FRESH_MAP_MS = 30_000;

export async function architecture(request: Request, env: Env, ctx?: ExecutionContext, now = Date.now()): Promise<Response> {
  const open = await openGrant(request, env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const connectionId = open.row.id;
  const accountId = open.row.account_id;
  const scriptName = open.row.script_name;
  const cached = await loadInfraCache(env.DB, open.row.secret, connectionId, scriptName);
  const matched = cached && matchesConnection(cached, connectionId, accountId, scriptName);
  // fresh=1: the dashboard saw an agent change, so rescan now unless the map is under 30 s old (one rescan per 30 s per session).
  const fetchedAt = cached?.map_fetched_at ? Date.parse(cached.map_fetched_at) : NaN;
  const wantsFresh = new URL(request.url).searchParams.get("fresh") === "1" && (Number.isNaN(fetchedAt) || now - fetchedAt > FRESH_MAP_MS);

  if (!matched || !cached.document_json || wantsFresh) {
    const document = await scanMapFill(open.token, accountId, scriptName);
    const stripped = stripScan(document);
    await writeInfraDocument(env.DB, open.row.secret, connectionId, accountId, scriptName, stripped);
    return Response.json({ ...stripped, fetchedAt: new Date().toISOString(), mapStale: false, healthStale: true });
  }

  const document = parseInfraDocument(cached);
  const mapStale = isMapStale(cached, now);
  const healthStale = isHealthStale(cached, now);

  if (mapStale && ctx) {
    const acquired = await acquireRefreshLease(
      env.DB,
      connectionId,
      accountId,
      scriptName,
      new Date(now + REFRESH_LEASE_MS),
      new Date(now),
    );
    if (acquired) {
      ctx.waitUntil(
        (async () => {
          try {
            const refreshed = await scanMapFill(open.token, accountId, scriptName);
            const latest = await loadInfraCache(env.DB, open.row.secret, connectionId, scriptName);
            if (latest?.map_fetched_at && Date.parse(latest.map_fetched_at) > now) return;
            await writeInfraDocument(env.DB, open.row.secret, connectionId, accountId, scriptName, stripScan(refreshed));
          } catch (error) {
            console.error("map_refresh_failed", error instanceof Error ? error.message : "error");
            await setInfraError(env.DB, connectionId, scriptName, new Date());
          }
        })(),
      );
    }
  }

  return Response.json({ ...document, fetchedAt: cached.map_fetched_at, mapStale, healthStale });
}

async function architectureLive(request: Request, env: Env): Promise<Response> {
  const open = await openGrant(request, env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const connectionId = open.row.id;
  const accountId = open.row.account_id;
  const scriptName = open.row.script_name;

  let cached = await loadInfraCache(env.DB, open.row.secret, connectionId, scriptName);
  let matched = cached && matchesConnection(cached, connectionId, accountId, scriptName);
  if (!matched || !cached?.document_json) {
    const document = await scanMapFill(open.token, accountId, scriptName);
    const stripped = stripScan(document);
    await writeInfraDocument(env.DB, open.row.secret, connectionId, accountId, scriptName, stripped);
    cached = await loadInfraCache(env.DB, open.row.secret, connectionId, scriptName);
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
    await writeInfraHealth(env.DB, open.row.secret, connectionId, scriptName, live.health);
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
  const open = await openGrant(request, env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const requested = new URL(request.url).searchParams.get("script") ?? "";
  if (requested && !SCRIPT_NAME.test(requested)) return Response.json({ error: "invalid_input" }, { status: 400 });
  const scriptName = requested || open.row.script_name;
  if (!SCRIPT_NAME.test(scriptName)) return Response.json({ error: "invalid_input" }, { status: 400 });
  return Response.json(await readWorkerMetrics(open.token, open.row.account_id, scriptName));
}

async function freeTier(request: Request, env: Env): Promise<Response> {
  const open = await openGrant(request, env);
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
  const open = await openGrant(request, env);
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

async function workerLogsLive(request: Request, env: Env): Promise<Response> {
  const allow = oauthConfig(env)?.dashboardOrigin ?? "";
  const origin = request.headers.get("origin") ?? "";
  if (!allow || origin !== allow) return Response.json({ error: "invalid_origin" }, { status: 403 });
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return Response.json({ error: "upgrade_required" }, { status: 426 });
  const open = await openGrant(request, env);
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
  const open = await openGrant(request, env);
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
    const cached = await loadInfraCache(env.DB, open.row.secret, open.row.id, scriptName);
    if (cached?.document_json && matchesConnection(cached, open.row.id, open.row.account_id, scriptName)) {
      document = parseInfraDocument(cached);
    }
  }
  if (!document) return new Response(null, { status: 404 });
  const site = productionSiteUrl(document, scriptName);
  if (!site) return new Response(null, { status: 404 });
  const icon = await fetchSiteIcon(site);
  if (!icon) return new Response(null, { status: 404 });
  return new Response(icon.bytes, {
    headers: {
      "content-type": icon.type,
      "cache-control": "private, max-age=86400",
      "x-content-type-options": "nosniff",
    },
  });
}

async function workerConfig(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const open = await openGrant(request, env);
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
  await deleteInfraScript(env.DB, open.row.id, open.row.script_name);
  return Response.json({ ok: true });
}

async function defaultsWrite(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const open = await openGrant(request, env);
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
  await deleteInfraScript(env.DB, open.row.id, open.row.script_name);
  return Response.json(result);
}

export async function connectionDocument(env: Env, token: string, session: SessionKey, accountId: string, scriptName: string): Promise<InfraDocument | null> {
  const { id: connectionId, secret } = session;
  const cached = await loadInfraCache(env.DB, secret, connectionId, scriptName);
  if (cached?.document_json && matchesConnection(cached, connectionId, accountId, scriptName)) return parseInfraDocument(cached);
  const scanned = stripScan(await scanMapFill(token, accountId, scriptName));
  await writeInfraDocument(env.DB, secret, connectionId, accountId, scriptName, scanned);
  return scanned;
}

async function previews(request: Request, env: Env): Promise<Response> {
  const open = await openGrant(request, env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  return Response.json(await listPreviews(open.token, open.row.account_id, open.row.script_name));
}

async function deployments(request: Request, env: Env): Promise<Response> {
  const open = await openGrant(request, env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const previewParam = new URL(request.url).searchParams.get("preview");
  const preview = previewParam === null || previewParam === "" ? null : previewQuery(previewParam);
  if (previewParam && !preview) return Response.json({ error: "invalid_input" }, { status: 400 });
  return Response.json(await listDeployments(open.token, open.row.account_id, open.row.script_name, preview));
}

async function deploymentsRollback(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const open = await openGrant(request, env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  if (body.preview) return Response.json({ error: "preview_readonly" }, { status: 409 });
  const result = await rollbackDeployment(open.token, open.row.account_id, open.row.script_name, String(body.versionId ?? ""), String(body.message ?? ""));
  if ("error" in result) {
    if (result.error === "invalid_input") return Response.json({ error: "invalid_input" }, { status: 400 });
    if (result.error === "reconnect") return Response.json({ error: "reconnect" }, { status: 403 });
    return Response.json({ error: result.error, detail: result.detail || "" }, { status: 502 });
  }
  await deleteInfraScript(env.DB, open.row.id, open.row.script_name);
  return Response.json(result);
}

async function deploymentsVersionUrls(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const open = await openGrant(request, env);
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

async function buildsCurrent(request: Request, env: Env): Promise<Response> {
  const open = await openGrant(request, env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  return Response.json(await currentBuild(open.token, open.row.account_id, open.row.script_name));
}

async function buildsLatest(request: Request, env: Env): Promise<Response> {
  const open = await openGrant(request, env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const requested = new URL(request.url).searchParams.get("script") ?? "";
  if (requested && !SCRIPT_NAME.test(requested)) return Response.json({ error: "invalid_input" }, { status: 400 });
  const scriptName = requested || open.row.script_name;
  if (!SCRIPT_NAME.test(scriptName)) return Response.json({ error: "invalid_input" }, { status: 400 });
  return Response.json(await latestBuild(open.token, open.row.account_id, scriptName));
}

async function environmentsHandler(request: Request, env: Env): Promise<Response> {
  const open = await openGrant(request, env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  return Response.json(await listEnvironments(open.token, open.row.account_id, open.row.script_name));
}

async function previewRead(request: Request, env: Env): Promise<Response> {
  const open = await openGrant(request, env);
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
  const open = await openGrant(request, env);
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
  const open = await openGrant(request, env);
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

async function databaseActivity(request: Request, env: Env): Promise<Response> {
  const open = await openGrant(request, env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const cached = await loadInfraCache(env.DB, open.row.secret, open.row.id, open.row.script_name);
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

async function databaseView(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const open = await openGrant(request, env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const id = String(body.id ?? "");
  if (!id || id.includes("/") || id.includes("?")) return Response.json({ error: "invalid_input" }, { status: 400 });

  const cached = await loadInfraCache(env.DB, open.row.secret, open.row.id, open.row.script_name);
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

async function databaseUpdate(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const open = await openGrant(request, env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const id = String(body.id ?? "");
  if (!id || id.includes("/") || id.includes("?")) return Response.json({ error: "invalid_input" }, { status: 400 });

  const cached = await loadInfraCache(env.DB, open.row.secret, open.row.id, open.row.script_name);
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

async function kvView(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const open = await openBound(request, env, "kv_namespace", namespaceId(body.id));
  if (open instanceof Response) return open;
  const prefix = typeof body.prefix === "string" ? body.prefix : "";
  const cursor = typeof body.cursor === "string" ? body.cursor : "";
  try {
    return Response.json(await readKvView(open.token, open.accountId, open.resource, prefix, cursor));
  } catch (error) {
    return dataError(error, "kv_unauthorized");
  }
}

async function kvUpdate(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const open = await openBound(request, env, "kv_namespace", namespaceId(body.id));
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

async function aiBindings(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") return Response.json({ error: "not_found" }, { status: 404 });
  const open = await openGrant(request, env);
  if (open instanceof Response) return open;
  if (!open.row.account_id) return Response.json({ error: "not_connected" }, { status: 401 });
  if (!open.row.script_name) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const document = await loadConnectionDocument(env, open.token, open.row, open.row.account_id, open.row.script_name);
  const listed = projectAiBindings(document);
  if (listed.length === 0) return Response.json({ source: "no_ai_binding", metrics: "unavailable", bindings: [] });
  const catalog = await attachAiStats(open.token, open.row.account_id, listed);
  return Response.json({ source: "bindings", ...catalog });
}

// `{ type: "ai" }` is Workers AI (`env.AI`). There is no gateway id on settings.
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

async function r2Buckets(request: Request, env: Env): Promise<Response> {
  const open = await openGrant(request, env);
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

async function r2Objects(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  if (request.method !== "POST") return Response.json({ error: "not_found" }, { status: 404 });
  const open = await openGrant(request, env);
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
  const open = await openGrant(request, env);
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

async function r2Object(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") return Response.json({ error: "not_found" }, { status: 404 });
  const open = await openGrant(request, env);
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

async function checkService(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const open = await openGrant(request, env);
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

async function createService(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const open = await openGrant(request, env);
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
      await writeInfraDocument(env.DB, open.row.secret, open.row.id, open.row.account_id, open.row.script_name, next);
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

export async function loadConnectionDocument(env: Env, token: string, session: SessionKey, accountId: string, scriptName: string): Promise<InfraDocument> {
  const { id: connectionId, secret } = session;
  const cached = await loadInfraCache(env.DB, secret, connectionId, scriptName);
  if (cached && matchesConnection(cached, connectionId, accountId, scriptName) && cached.document_json) return parseInfraDocument(cached);
  const document = stripScan(await scanMapFill(token, accountId, scriptName));
  await writeInfraDocument(env.DB, secret, connectionId, accountId, scriptName, document);
  return document;
}

async function vectorView(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const open = await openBound(request, env, "vectorize", indexName(body.id));
  if (open instanceof Response) return open;
  const cursor = typeof body.cursor === "string" ? body.cursor : "";
  try {
    return Response.json(await readVectorView(open.token, open.accountId, open.resource, cursor));
  } catch (error) {
    return dataError(error, "vectorize_unauthorized");
  }
}

export async function openBound(
  request: Request,
  env: Env,
  type: string,
  id: string | null,
): Promise<{ token: string; accountId: string; resource: { id: string; name: string } } | Response> {
  if (!id) return Response.json({ error: "invalid_input" }, { status: 400 });
  const open = await openGrant(request, env);
  if (open instanceof Response) return open;
  if (!open.row.script_name || !open.row.account_id) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  const cached = await loadInfraCache(env.DB, open.row.secret, open.row.id, open.row.script_name);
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

async function disconnect(request: Request, env: Env): Promise<Response> {
  const config = oauthConfig(env);
  const sessionId = readCookie(request);
  if (sessionId) {
    const id = await sha256(sessionId);
    await deleteInfraCache(env.DB, id);
    await env.DB.prepare("DELETE FROM connections WHERE id = ?").bind(id).run();
  }
  const secure = (config?.dashboardOrigin ?? "").startsWith("https:");
  return json({ disconnected: true }, sessionCookie("", secure, true));
}

export async function openGrant(request: Request, env: Env): Promise<{ token: string; row: Row } | Response> {
  const config = oauthConfig(env);
  if (!config) return Response.json({ error: "oauth_not_configured" }, { status: 503 });
  const row = await session(request, env);
  if (!row?.refresh_token || !row.account_id) return Response.json({ error: "not_connected" }, { status: 401 });
  const token = await refresh(env, config, row);
  if (!token) return Response.json({ error: "not_connected" }, { status: 401 });
  return { token, row };
}

async function refresh(env: Env, config: NonNullable<ReturnType<typeof oauthConfig>>, row: Row): Promise<string | null> {
  const id = row.id;
  const cached = accessTokens.get(id);
  if (cached && cached.until > Date.now()) return cached.token;
  const pending = refreshing.get(id);
  if (pending) return pending;
  const job = (async () => {
    const refreshToken = await openForSession(row.secret, SEAL_REFRESH_TOKEN, row.refresh_token);
    if (!refreshToken) {
      // Wrong cookie or a pre-0024 plaintext row: unusable either way, so drop it and make the user reconnect.
      await deleteInfraCache(env.DB, id);
      await env.DB.prepare("DELETE FROM connections WHERE id = ?").bind(id).run();
      return null;
    }
    return refreshOnce(env, config, id, row.secret, refreshToken);
  })().finally(() => refreshing.delete(id));
  refreshing.set(id, job);
  return job;
}

async function refreshOnce(env: Env, config: NonNullable<ReturnType<typeof oauthConfig>>, id: string, secret: string, refreshToken: string): Promise<string | null> {
  // Same client-auth branching as the authorization-code exchange in callback(): credentials go in the POST body for
  // client_secret_post (the default) or the Authorization header for client_secret_basic.
  const basic = config.tokenAuthMethod === "client_secret_basic";
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (basic) headers.authorization = basicAuth(config.clientId, config.clientSecret);
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });
  if (!basic) {
    body.set("client_id", config.clientId);
    body.set("client_secret", config.clientSecret);
  }
  let response: Response;
  try {
    response = await fetch("https://dash.cloudflare.com/oauth2/token", {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    console.error("oauth_refresh_failed", error instanceof Error ? error.name : "error");

    return null;
  }
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  const accessToken = String(data.access_token ?? "");
  if (!response.ok || !accessToken) {
    const code = String(data.error ?? "");
    console.error("oauth_refresh_rejected", response.status, code);
    if (code === "invalid_grant") {
      accessTokens.delete(id);
      await deleteInfraCache(env.DB, id);
      await env.DB.prepare("DELETE FROM connections WHERE id = ?").bind(id).run();
    }
    return null;
  }
  logGrantScopes(data.scope);
  const expires = typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : 3600;
  accessTokens.set(id, { token: accessToken, until: Date.now() + Math.max(30, expires - 60) * 1000 });
  const rotated = String(data.refresh_token ?? "") || refreshToken;
  const now = new Date().toISOString();
  const writes = [
    env.DB.prepare("UPDATE connections SET refresh_token = ?, refresh_token_hash = ?, updated_at = ? WHERE id = ?").bind(
      await sealForSession(secret, SEAL_REFRESH_TOKEN, rotated),
      await sha256(rotated),
      now,
      id,
    ),
  ];
  // The dashboard token lives only on the session row; cf_connections holds the MCP client's token and is never written here.
  await env.DB.batch(writes);
  return accessToken;
}

/** The Cloudflare sign-in email, the only personal field Flarepunk reads from /user. */
async function userEmail(token: string): Promise<string | null> {
  try {
    const data = await cfGet<{ result?: { email?: unknown } }>(token, "/user");
    return typeof data.result?.email === "string" && data.result.email.includes("@") ? data.result.email : null;
  } catch {
    return null;
  }
}

/** Session email, else the account email, else one /user read that is then kept on the session. */
async function ensureEmail(request: Request, env: Env, row: Row): Promise<string | null> {
  if (row.user_email) return row.user_email;
  const known = await accountEmail(env, row);
  const email = known ?? (await (async () => {
    const open = await openGrant(request, env);
    return open instanceof Response ? null : userEmail(open.token);
  })());
  if (email) await env.DB.prepare("UPDATE connections SET user_email = ? WHERE id = ?").bind(email, row.id).run();
  return email;
}

async function accountEmail(env: Env, row: Row): Promise<string | null> {
  if (!row.cf_connection_id) return null;
  const found = await env.DB.prepare("SELECT a.email FROM cf_connections c JOIN accounts a ON a.id = c.owner_account_id WHERE c.id = ?")
    .bind(row.cf_connection_id)
    .first<{ email: string }>();
  return found?.email || null;
}


/** The session's Cloudflare account name; sessions from before `account_name` fall back to the linked cf_connection. */
async function accountName(env: Env, row: Row): Promise<string | null> {
  if (row.account_name) return row.account_name;
  if (!row.cf_connection_id) return null;
  const linked = await env.DB.prepare("SELECT cf_account_name FROM cf_connections WHERE id = ? AND cf_account_id = ?")
    .bind(row.cf_connection_id, row.account_id)
    .first<{ cf_account_name: string | null }>();
  return (await openField(env.TOKEN_ENCRYPTION_KEY, F.cfAccountName, linked?.cf_account_name ?? null).catch(() => null))?.trim() || null;
}

function displayName(name: unknown): string | null {
  return typeof name === "string" && name.trim() ? name.trim() : null;
}

async function firstAccount(token: string): Promise<{ accountId: string; accountName: string | null; zoneName: string | null } | null> {
  try {
    const accounts = await cfGet<{ result?: { id: string; name?: unknown }[] }>(token, "/accounts");
    const list = accounts.result ?? [];
    if (!list[0]) return null;
    for (const account of list.slice(0, 5)) {
      try {
        const scripts = await cfGet<{ result?: unknown[] }>(token, `/accounts/${account.id}/workers/scripts?per_page=1`);
        if ((scripts.result ?? []).length > 0) return { accountId: account.id, accountName: displayName(account.name), zoneName: await zoneName(token, account.id) };
      } catch {
        continue;
      }
    }
    return { accountId: list[0].id, accountName: displayName(list[0].name), zoneName: await zoneName(token, list[0].id) };
  } catch {
    return null;
  }
}

async function zoneName(token: string, accountId: string): Promise<string | null> {
  try {
    const zones = await cfGet<{ result?: { name: string }[] }>(token, `/zones?${new URLSearchParams({ "account.id": accountId, per_page: "1" })}`);
    return zones.result?.[0]?.name ?? null;
  } catch {
    return null;
  }
}

async function session(request: Request, env: Env): Promise<Row | null> {
  const sessionId = readCookie(request);
  if (!sessionId) return null;
  const row = await loadSession(env, sessionId);
  if (!row) return null;
  const created = Date.parse(row.created_at);
  const updated = Date.parse(row.updated_at);
  if (Number.isNaN(created) || Date.now() - created > ABSOLUTE_MS || Date.now() - updated > IDLE_MS) {
    await deleteInfraCache(env.DB, row.id);
    await env.DB.prepare("DELETE FROM connections WHERE id = ?").bind(row.id).run();
    return null;
  }
  return row;
}

async function loadSession(env: Env, sessionId: string): Promise<Row | null> {
  const row = await env.DB.prepare(
    "SELECT id, account_id, account_name, zone_name, refresh_token, script_name, user_email, code_verifier, oauth_state, state_expires_at, cf_connection_id, created_at, updated_at FROM connections WHERE id = ?",
  )
    .bind(await sha256(sessionId))
    .first<Omit<Row, "secret">>();
  return row ? { ...row, secret: sessionId } : null;
}

async function clearVerifier(env: Env, id: string): Promise<void> {
  await env.DB.prepare("UPDATE connections SET code_verifier = NULL, oauth_state = NULL, state_expires_at = NULL WHERE id = ?").bind(id).run();
}

function allowCallback(request: Request): boolean {
  const ip = request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for") || "local";
  const now = Date.now();
  const hit = callbackHits.get(ip);
  if (!hit || hit.reset < now) {
    callbackHits.set(ip, { count: 1, reset: now + STATE_MS });
    return true;
  }
  hit.count += 1;
  return hit.count <= 20;
}

function readCookie(request: Request): string | null {
  const header = request.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === COOKIE) return rest.join("=") || null;
  }
  return null;
}

function sessionCookie(value: string, secure: boolean, clear = false): string {
  const parts = [`${COOKIE}=${clear ? "" : value}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${clear ? 0 : 60 * 60 * 24 * 7}`];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function oauthDone(dashboardOrigin: string, error?: string, scope?: string): string {
  const url = new URL("/oauth/done", dashboardOrigin);
  if (error) url.searchParams.set("error", error);
  if (scope) url.searchParams.set("scope", scope);
  return url.toString();
}

function redirect(location: string, cookie?: string): Response {
  const headers = new Headers({ location });
  if (cookie) headers.set("set-cookie", cookie);
  return new Response(null, { status: 302, headers });
}

function json(body: unknown, cookie: string): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json", "set-cookie": cookie },
  });
}

function randomToken(bytes = 32): string {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  return base64url(data);
}

async function codeChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
