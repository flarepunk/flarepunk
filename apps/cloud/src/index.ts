import { isCloudRoute, type CloudRoute } from "./allowlist.ts";
import { handleConnect } from "./connect.ts";
import type { Env } from "./env.ts";
import { handleMcp } from "./mcp/mcp.ts";
import { handleOAuth } from "./mcp/oauth.ts";
import { purgeExpired } from "./retention.ts";
import { sealLegacyProjectData } from "./seal-legacy.ts";

export { ProjectLive } from "./mcp/project-live.ts";

export default {
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        await purgeExpired(env.DB).catch((error) => console.error("retention_failed", error instanceof Error ? error.name : "error"));
        const sealed = await sealLegacyProjectData(env.DB, env.TOKEN_ENCRYPTION_KEY).catch((error) => {
          console.error("seal_legacy_failed", error instanceof Error ? error.name : "error");
          return {};
        });
        console.log("seal_legacy", JSON.stringify(sealed));
      })(),
    );
  },
  // ctx (including ctx.waitUntil) is forwarded to /cloud/v1/connect/* handlers for background refresh work.
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "OPTIONS" && url.pathname.startsWith("/cloud/v1/connect/")) {
      return cors(request, env, new Response(null, { status: 204 }));
    }
    if (!isCloudRoute(request.method, url.pathname)) return cors(request, env, Response.json({ error: "not_found" }, { status: 404 }));
    try {
      // Public OAuth endpoints are bearer-less and form-encoded, so they run before the JSON body reader and admin check.
      const oauth = await handleOAuth(request, env);
      if (oauth) return cors(request, env, oauth);
      if (request.method === "POST" && url.pathname === "/mcp") return cors(request, env, await handleMcp(request, env, ctx));
      const response = await handle(request, url, env, await read(request), ctx);
      if (response.status === 101) return response;
      return cors(request, env, response);
    } catch (error) {
      if (error instanceof Error && error.message === "invalid_input") {
        return cors(request, env, Response.json({ error: "invalid_input" }, { status: 400 }));
      }
      console.error("cloud_request_failed", error instanceof Error ? error.message : "error");
      return cors(request, env, Response.json({ error: "request_failed" }, { status: 500 }));
    }
  },
};

async function handle(request: Request, url: URL, env: Env, body: Record<string, unknown>, ctx: ExecutionContext): Promise<Response> {
  const path = url.pathname as CloudRoute;
  if (request.method === "GET" && path === "/cloud/v1/entitlements") return entitlements(env, url.searchParams.get("accountId"));
  if (request.method === "GET" && path === "/cloud/v1/templates") return templates(env);
  if (path.startsWith("/cloud/v1/connect/")) return handleConnect(request, path, env, body, ctx);
  if (!authorized(env, body)) return Response.json({ error: "unauthorized" }, { status: 401 });
  if (request.method === "POST" && path === "/cloud/v1/accounts") return createAccount(env, body);
  if (request.method === "POST" && path === "/cloud/v1/ai-consent") return consent(env, body);
  return Response.json({ error: "not_found" }, { status: 404 });
}

function authorized(env: Env, body: Record<string, unknown>): boolean {
  const header = String(body.__authorization ?? "");
  delete body.__authorization;
  if (!env.CLOUD_ADMIN_TOKEN || header !== `Bearer ${env.CLOUD_ADMIN_TOKEN}`) return false;
  return !Object.keys(body).some((key) => /token|secret|credential|cloudflare/i.test(key));
}

function cors(request: Request, env: Env, response: Response): Response {
  const origin = request.headers.get("origin");
  const allow = (env.DASHBOARD_ORIGIN || "http://localhost:5173").replace(/\/$/, "");
  if (!origin || origin !== allow) return response;
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Allow-Credentials", "true");
  headers.set("Access-Control-Allow-Headers", "content-type");
  headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  headers.set("Vary", "Origin");
  return new Response(response.body, { status: response.status, headers });
}

async function entitlements(env: Env, accountId: string | null): Promise<Response> {
  const packs = ["core"];
  if (!accountId) return Response.json({ packs });
  const rows = await env.DB.prepare("SELECT pack FROM entitlements WHERE account_id = ?").bind(accountId).all<{ pack: string }>();
  for (const row of rows.results ?? []) {
    if (!packs.includes(row.pack)) packs.push(row.pack);
  }
  return Response.json({ packs });
}

async function templates(env: Env): Promise<Response> {
  const rows = await env.DB.prepare("SELECT id, name, tier FROM templates ORDER BY name").all<{
    id: string;
    name: string;
    tier: "free" | "premium";
  }>();
  return Response.json({ templates: rows.results ?? [] });
}

async function createAccount(env: Env, body: Record<string, unknown>): Promise<Response> {
  const email = String(body.email ?? "");
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) return Response.json({ error: "invalid_input" }, { status: 400 });
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  await env.DB.prepare("INSERT INTO accounts (id, email, created_at) VALUES (?, ?, ?)").bind(id, email, createdAt).run();
  return Response.json({ id, email, createdAt }, { status: 201 });
}

async function consent(env: Env, body: Record<string, unknown>): Promise<Response> {
  const accountId = String(body.accountId ?? "");
  if (!accountId) return Response.json({ error: "invalid_input" }, { status: 400 });
  const grantedAt = new Date().toISOString();
  await env.DB.prepare("INSERT INTO ai_consents (account_id, granted_at) VALUES (?, ?) ON CONFLICT(account_id) DO UPDATE SET granted_at = excluded.granted_at")
    .bind(accountId, grantedAt)
    .run();
  return Response.json({ accountId, grantedAt });
}

async function read(request: Request): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = {};
  const header = request.headers.get("authorization");
  if (header) body.__authorization = header;
  if (request.headers.get("upgrade")?.toLowerCase() === "websocket") return body;
  if (request.method === "GET") return body;
  const text = await request.text();
  if (!text) return body;
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid_input");
  return { ...body, ...(parsed as Record<string, unknown>) };
}
