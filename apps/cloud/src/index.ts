// The cloud Worker is stateless: it provisions a user's runtime, serves two operator tables, takes feedback, and relays
// for MCP clients that opted into a short URL. Every route here is in allowlist.ts; anything else is a 404. No cookies, no
// sessions, no Durable Object, no cron.
import { isCloudRoute } from "./allowlist.ts";
import type { Env } from "./env.ts";
import { handleFeedback } from "./feedback.ts";
import { provisionCors } from "./provisioner/cors.ts";
import { handleProvision, PROVISION_PREFIX } from "./provisioner/http.ts";
import { relay } from "./relay.ts";

const DEFAULT_ORIGIN = "http://localhost:5173";

// CORS for the operator routes: the dashboard origin only, and never credentials. This Worker reads no cookie, so a
// misconfigured origin yields no CORS headers at all instead of a browser that is allowed to send one.
export function cors(request: Request, env: Env, response: Response): Response {
  const origin = request.headers.get("origin");
  const allow = (env.DASHBOARD_ORIGIN || DEFAULT_ORIGIN).replace(/\/$/, "");
  if (!origin || origin !== allow) return response;
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Allow-Headers", "content-type");
  headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  headers.set("Vary", "Origin");
  return new Response(response.body, { status: response.status, headers });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    // The opt-in MCP relay answers before any dashboard CORS is considered: its caller is an MCP client, not the
    // dashboard, and it reads nothing from this Worker.
    const relayed = await relay(request, url.pathname, url.search);
    if (relayed) return relayed;
    const provision = url.pathname.startsWith(PROVISION_PREFIX);
    const respond = (response: Response) => (provision ? provisionCors(request, response, env.DASHBOARD_ORIGIN) : cors(request, env, response));
    // The browser sends its preflight before the real request, so answer it without consulting the route table.
    if (request.method === "OPTIONS") return respond(new Response(null, { status: 204 }));
    if (!isCloudRoute(request.method, url.pathname)) return respond(Response.json({ error: "not_found" }, { status: 404 }));
    try {
      // The provisioner is bearer-less and stateless: it holds a sealed continuation in the browser, nothing here.
      if (provision) return respond(await handleProvision(request, url.pathname, env, await read(request)));
      if (request.method === "GET" && url.pathname === "/cloud/v1/entitlements") return respond(await entitlements(env, url.searchParams.get("accountId")));
      if (request.method === "GET" && url.pathname === "/cloud/v1/templates") return respond(await templates(env));
      if (request.method === "POST" && url.pathname === "/cloud/v1/feedback") return respond(await handleFeedback(request, env));
      return respond(Response.json({ error: "not_found" }, { status: 404 }));
    } catch (error) {
      if (error instanceof Error && error.message === "invalid_input") {
        return respond(Response.json({ error: "invalid_input" }, { status: 400 }));
      }
      console.error("cloud_request_failed", error instanceof Error ? error.message : "error");
      return respond(Response.json({ error: "request_failed" }, { status: 500 }));
    }
  },
};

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

async function read(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (!text) return {};
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid_input");
  return parsed as Record<string, unknown>;
}
