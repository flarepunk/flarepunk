import { allows, CONTRACT_HEADER, CONTRACT_VERSION, matchOperation } from "@flarepunk/core";
import { authenticate, bootstrap } from "./auth.ts";
import type { Env } from "./env.ts";
import { dispatch } from "./handlers.ts";
import { allowedOrigin, empty, json, preflight } from "./http.ts";
import { mcp } from "./mcp.ts";
import { authorize, oauthMetadata, registerClient, token } from "./oauth.ts";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = allowedOrigin(request, env);
    if (request.method === "OPTIONS") return preflight(origin);
    const url = new URL(request.url);
    try {
      if (url.pathname === "/health") return json({ ok: true }, 200, origin, false);
      if (url.pathname.startsWith("/.well-known/oauth-")) return oauthMetadata(request);
      if (url.pathname === "/oauth/register" && request.method === "POST") return registerClient(request, env);
      if (url.pathname === "/oauth/authorize" && request.method === "GET") return authorize(request, env);
      if (url.pathname === "/oauth/token" && request.method === "POST") return token(request, env);
      if (url.pathname === "/bootstrap" && request.method === "POST") return bootstrap(request, env);
      if (url.pathname === "/mcp") return await handleMcp(request, env, origin);
      return await handleOperation(request, env, origin, url.pathname);
    } catch (error) {
      const message = error instanceof Error ? error.message : "request_failed";
      const status = statusFor(message);
      return json({ error: status === 400 ? "invalid_input" : message }, status, origin);
    }
  },
};

async function handleMcp(request: Request, env: Env, origin: string | null): Promise<Response> {
  if (request.method !== "POST") return empty(405, origin);
  const identity = await authenticate(request, env);
  if (!identity) return unauthorized(request, origin);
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

function unauthorized(request: Request, origin: string | null): Response {
  const response = json({ error: "unauthorized" }, 401, origin);
  if (new URL(request.url).pathname === "/mcp") {
    const metadata = new URL("/.well-known/oauth-protected-resource", request.url);
    response.headers.set("www-authenticate", `Bearer resource_metadata="${metadata}"`);
  }
  return response;
}

function statusFor(message: string): number {
  if (message === "not_found") return 404;
  if (message === "forbidden") return 403;
  if (message === "cloudflare_not_configured") return 503;
  if (message === "cloudflare_request_failed") return 502;
  return 400;
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  if (request.headers.get("content-length") === "0") return {};
  const text = await request.text();
  if (!text) return {};
  const body = JSON.parse(text) as unknown;
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("invalid_input");
  return body as Record<string, unknown>;
}
