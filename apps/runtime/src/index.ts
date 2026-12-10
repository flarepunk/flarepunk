import { allows, CONTRACT_HEADER, CONTRACT_VERSION, matchOperation } from "@flarepunk/core";
import { authenticate, bootstrap } from "./auth.ts";
import { connectRoute } from "./connect/router.ts";
import { deviceRoute } from "./device.ts";
import type { Env } from "./env.ts";
import { cloudflareAccessToken } from "./grant.ts";
import { dispatch } from "./handlers.ts";
import { allowedOrigin, applyCors, empty, frontDoorOrigin, json, preflight } from "./http.ts";
import { install } from "./install.ts";
import { mcp, mcpRefusal, readMcpCall } from "./mcp.ts";
import { BOOKMARK_KEY, ensureMigrated, schemaVersion } from "./migrations.ts";
import { approve, authorize, oauthMetadata, registerClient, token } from "./oauth.ts";
import { allow } from "./rate-limit.ts";
import { purgeExpired } from "./retention.ts";
import { exchange, renew } from "./signin.ts";
import { applyUpdate, schedulePendingMcpUpload, UPDATE_FAILED_KEY, updateInfo, uploadPendingMcp } from "./update.ts";

/** The tail socket authenticates with a single-use ticket instead: a browser cannot set headers on an upgrade. */
const WS_TICKET_PATH = "/connect/workers/logs/live";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const origin = allowedOrigin(request, env);
    if (request.method === "OPTIONS") return preflight(origin);
    const url = new URL(request.url);
    // The MCP Worker's front door: trusted only when it proves it shares this installation's id (http.ts).
    const frontDoor = frontDoorOrigin(request, env);
    try {
      // The runtime owns its schema, so an isolate brings the database up to date before anything reads it. /install is
      // the exception: it checks its nonce first and migrates itself, so an unauthenticated caller can never make this
      // route write.
      if (url.pathname !== "/install") {
        const state = await ensureMigrated(env);
        if (state.code) {
          if (refusesWrites(request.method, url.pathname)) return json({ error: state.code }, 409, origin);
          // `/mcp` is one POST for every method, so whether a call writes is only knowable from its body: it is read here
          // and handed to the handler in a rebuilt request.
          if (url.pathname === "/mcp" && request.method === "POST") {
            const call = await readMcpCall(request);
            request = call.request;
            if (call.write) return mcpRefusal(call.id, state.code, origin ?? "*");
          }
        }
        if (state.ok && !state.busy) await schedulePendingMcpUpload(env, ctx);
      }
      if (url.pathname === "/health") return json(await health(env, ctx), 200, origin, false);
      if (url.pathname === "/update" && request.method === "POST") return await updateRoute(request, env, origin);
      if (url.pathname.startsWith("/connect/")) return await handleConnect(request, env, origin, url.pathname, ctx);
      if (url.pathname.startsWith("/.well-known/oauth-")) return oauthMetadata(request, frontDoor);
      if (url.pathname === "/oauth/register" && request.method === "POST") return registerClient(request, env);
      if (url.pathname === "/oauth/authorize" && request.method === "GET") return authorize(request, env);
      // The consent step: the dashboard holds the bearer, so it is the only caller that can approve.
      if (url.pathname === "/oauth/authorize/approve" && request.method === "POST") return approve(request, env);
      if (url.pathname === "/oauth/token" && request.method === "POST") return token(request, env);
      if (url.pathname === "/install" && request.method === "POST") return install(request, env, origin);
      if (url.pathname === "/auth/exchange" && request.method === "POST") return exchange(request, env, origin);
      if (url.pathname === "/auth/renew" && request.method === "POST") return renew(request, env, origin);
      // Remember this device (device.ts): register and revoke authenticate with a bearer, while challenge and session
      // are authenticated by the device key pair itself, so a reload gets a fresh bearer with no Cloudflare round trip.
      if (url.pathname === "/auth/device/register") return await deviceRoute(request, env, origin, url.pathname);
      if (url.pathname === "/auth/device/challenge") return await deviceRoute(request, env, origin, url.pathname);
      if (url.pathname === "/auth/device/session") return await deviceRoute(request, env, origin, url.pathname);
      if (url.pathname === "/auth/device/revoke") return await deviceRoute(request, env, origin, url.pathname);
      if (url.pathname === "/bootstrap" && request.method === "POST") return bootstrap(request, env);
      if (url.pathname === "/mcp") return await handleMcp(request, env, origin, frontDoor);
      return await handleOperation(request, env, origin, url.pathname);
    } catch (error) {
      const message = error instanceof Error ? error.message : "request_failed";
      const status = statusFor(message);
      return json({ error: status === 400 ? "invalid_input" : message }, status, origin);
    }
  },

  // Daily, each step in its own try/catch so one failure never skips the next: migrate, refresh the grant (so the
  // rotating refresh token never idles for more than a day), clean up, then check for and install a newer release.
  // TODO(idle-refresh-lifetime): unmeasured; re-run scripts/oauth-public-client-test.mjs after 24 h / 7 d.
  async scheduled(_controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    try {
      await ensureMigrated(env);
    } catch (error) {
      console.error("scheduled_migration_failed", error instanceof Error ? error.message : "error");
    }
    try {
      await cloudflareAccessToken(env, { force: true });
    } catch (error) {
      console.error("scheduled_grant_refresh_failed", error instanceof Error ? error.message : "error");
    }
    try {
      await purgeExpired(env.DB);
    } catch {
      console.error("scheduled_retention_failed");
    }
    try {
      await applyUpdate(env);
    } catch (error) {
      console.error("scheduled_update_failed", error instanceof Error ? error.message : "error");
    }
    try {
      await uploadPendingMcp(env);
    } catch (error) {
      console.error("scheduled_mcp_upload_failed", error instanceof Error ? error.message : "error");
    }
  },
};

/**
 * A runtime whose migrations failed, or whose database is ahead of its code, keeps answering reads and refuses writes.
 * These three prefixes are the ones that change the user's data; nothing else is blocked. `/mcp` is refused per tool
 * call instead (see `readMcpCall`), because one POST covers reads and writes alike.
 */
function refusesWrites(method: string, pathname: string): boolean {
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return false;
  return pathname.startsWith("/connect/") || pathname.startsWith("/v1/") || pathname.startsWith("/auth/device/");
}

/** `POST /update`: install the newest verified release. Owner only, rate limited, and never a partial update. */
async function updateRoute(request: Request, env: Env, origin: string | null): Promise<Response> {
  const identity = await authenticate(request, env);
  if (!identity) return unauthorized(request, origin);
  if (identity.role !== "owner") return json({ error: "forbidden" }, 403, origin);
  if (!(await allow(env, "update", request, identity.subject))) return json({ error: "rate_limited" }, 429, origin);
  try {
    return json(await applyUpdate(env), 200, origin);
  } catch (error) {
    const errorCode = error instanceof Error ? error.message : "update_failed";
    return json({ error: errorCode }, updateStatus(errorCode), origin);
  }
}

async function handleConnect(
  request: Request,
  env: Env,
  origin: string | null,
  pathname: string,
  ctx: ExecutionContext,
): Promise<Response> {
  // The dashboard's identity: a runtime bearer held in memory, never a cookie. A missing or expired bearer is a 401
  // the dashboard answers by clearing the session and routing to /connect. The tail socket is the one route that
  // authenticates with a single-use ticket instead, because a browser cannot set headers on an upgrade.
  let subject: string | null = null;
  if (pathname !== WS_TICKET_PATH) {
    const identity = await authenticate(request, env);
    if (!identity) return unauthorized(request, origin);
    subject = identity.subject;
  }
  let response: Response;
  try {
    const body = request.method === "GET" || request.method === "DELETE" ? {} : await readBody(request);
    response = await connectRoute(request, pathname, env, body, ctx, subject);
  } catch (error) {
    const message = error instanceof Error ? error.message : "request_failed";
    if (message === "invalid_input") return json({ error: "invalid_input" }, 400, origin);
    console.error("connect_request_failed", message);
    return json({ error: "request_failed" }, 500, origin);
  }
  return withCors(response, origin);
}

/** Echoes the allowed origin onto whatever the handler returned. Streams and 101 upgrades pass through untouched. */
function withCors(response: Response, origin: string | null): Response {
  if (!origin || response.status === 101) return response;
  const headers = new Headers(response.headers);
  applyCors(headers, origin);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function health(
  env: Env,
  ctx?: ExecutionContext,
): Promise<{
  ok: true;
  version: string;
  schema: number;
  installed: boolean;
  update: Awaited<ReturnType<typeof updateInfo>>;
  update_failed: Record<string, unknown> | null;
  bookmark: Record<string, unknown> | null;
}> {
  const schema = await schemaVersion(env.DB);
  let installed = false;
  try {
    const marker = await env.DB.prepare("SELECT value FROM settings WHERE key = 'installation_id'").first<{ value: string }>();
    installed = Boolean(marker?.value);
  } catch {
    installed = false;
  }
  // The release check runs in ctx.waitUntil, so health answers from the cache and never waits on the network.
  const update = await updateInfo(env, {}, ctx ? (task) => ctx.waitUntil(task) : undefined).catch(() => null);
  return {
    ok: true,
    version: env.RUNTIME_VERSION ?? "0.0.0",
    schema,
    installed,
    update,
    update_failed: await settingJson(env.DB, UPDATE_FAILED_KEY),
    bookmark: await settingJson(env.DB, BOOKMARK_KEY),
  };
}

/** A `settings` value that holds a JSON object, or null when it is absent, unreadable or the table is not there yet. */
async function settingJson(db: D1Database, key: string): Promise<Record<string, unknown> | null> {
  try {
    const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
    if (!row?.value) return null;
    const parsed = JSON.parse(row.value) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function handleMcp(request: Request, env: Env, origin: string | null, frontDoor: string | null): Promise<Response> {
  if (request.method !== "POST") return empty(405, origin);
  const identity = await authenticate(request, env);
  if (!identity) return unauthorized(request, origin, frontDoor);
  return mcp(request, env, identity, origin ?? "*");
}

async function handleOperation(request: Request, env: Env, origin: string | null, pathname: string): Promise<Response> {
  const matched = matchOperation(request.method, pathname);
  if (!matched) return json({ error: "not_found" }, 404, origin);
  const clientContract = Number(request.headers.get(CONTRACT_HEADER) ?? CONTRACT_VERSION);
  if (clientContract > CONTRACT_VERSION) return json({ error: "contract_upgrade_required", contract: CONTRACT_VERSION }, 409, origin);
  const identity = await authenticate(request, env);
  if (!identity) return unauthorized(request, origin);
  if (!allows(identity.role, matched.operation.scope)) return json({ error: "forbidden" }, 403, origin);
  const body = request.method === "GET" || request.method === "DELETE" ? {} : await readBody(request);
  const parsed = matched.operation.input.parse({ ...body, ...matched.params });
  const payload = await dispatch(matched.operation.name, parsed as Record<string, unknown>, { env, identity });
  return json(matched.operation.output.parse(payload), 200, origin);
}

function unauthorized(request: Request, origin: string | null, frontDoor: string | null = null): Response {
  const response = json({ error: "unauthorized" }, 401, origin);
  if (new URL(request.url).pathname === "/mcp") {
    // An MCP client is told where to find the metadata by this header, so it must name the origin the client reached —
    // the MCP Worker when the request came through its front door, this runtime otherwise.
    const base = frontDoor ?? new URL(request.url).origin;
    response.headers.set("www-authenticate", `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`);
  }
  return response;
}

function statusFor(message: string): number {
  if (message === "not_found") return 404;
  if (message === "forbidden") return 403;
  if (message === "reconnect_required") return 401;
  if (message === "oauth_not_configured" || message === "cloudflare_not_configured") return 503;
  if (message === "grant_refresh_busy") return 503;
  if (message === "grant_refresh_failed" || message === "cloudflare_request_failed") return 502;
  return 400;
}

/** `POST /update` failures: a missing release source is not the caller's fault, a refused grant is a reconnect. */
function updateStatus(message: string): number {
  if (message === "release_not_configured") return 503;
  if (message === "reconnect_required") return 401;
  return 502;
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  if (request.headers.get("content-length") === "0") return {};
  const text = await request.text();
  if (!text) return {};
  const body = JSON.parse(text) as unknown;
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("invalid_input");
  return body as Record<string, unknown>;
}
