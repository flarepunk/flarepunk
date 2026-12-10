import { CONTRACT_HEADER, CONTRACT_VERSION } from "@flarepunk/core";
import { equal } from "./crypto.ts";
import type { Env } from "./env.ts";

export const CORS_ALLOW_HEADERS = "authorization,content-type,x-flarepunk-contract";

/** Sent by the MCP Worker: the installation id both Workers carry, so the runtime can tell its own front door apart. */
export const INSTALLATION_HEADER = "x-flarepunk-installation";
/** Sent by the MCP Worker: the public origin the MCP client actually used (`https://flarepunk-mcp.<sub>.workers.dev`). */
export const FRONT_DOOR_HEADER = "x-flarepunk-front-door";

/**
 * The public origin a request entered through, or null when the request did not come from this installation's MCP
 * Worker. The MCP Worker forwards over a service binding and sets both headers; a caller on the public internet can set
 * them too, so the installation id is the check that matters: it is compared in constant time against the value the
 * provisioner gave both Workers. A request that fails it is treated as if no front door were claimed.
 */
export function frontDoorOrigin(request: Request, env: Env): string | null {
  const installation = env.INSTALLATION_ID?.trim() ?? "";
  const sent = request.headers.get(INSTALLATION_HEADER)?.trim() ?? "";
  if (!installation || !sent || !equal(sent, installation)) return null;
  const claimed = request.headers.get(FRONT_DOOR_HEADER)?.trim() ?? "";
  if (!claimed) return null;
  try {
    const url = new URL(claimed);
    if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") return null;
    return url.origin === claimed ? url.origin : null;
  } catch {
    return null;
  }
}

export function origins(env: Env): string[] {
  return (env.DASHBOARD_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
}

export function allowedOrigin(request: Request, env: Env): string | null {
  const origin = request.headers.get("origin");
  if (!origin) return null;
  return origins(env).includes(origin) ? origin : null;
}

// Exact-match origin echo only. No `access-control-allow-credentials`: the browser authenticates with an
// in-memory bearer token, never a cookie, so the runtime must not accept credentialed cross-site requests.
export function applyCors(headers: Headers, origin: string | null): void {
  if (!origin) return;
  headers.set("access-control-allow-origin", origin);
  headers.set("vary", "origin");
}

export function json(data: unknown, status: number, origin: string | null, contract = true): Response {
  const headers = new Headers({ "content-type": "application/json; charset=utf-8" });
  if (contract) headers.set(CONTRACT_HEADER, String(CONTRACT_VERSION));
  applyCors(headers, origin);
  return new Response(JSON.stringify(data), { status, headers });
}

export function empty(status: number, origin: string | null): Response {
  const headers = new Headers();
  applyCors(headers, origin);
  return new Response(null, { status, headers });
}

export function preflight(origin: string | null): Response {
  const headers = new Headers({
    "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
    "access-control-allow-headers": CORS_ALLOW_HEADERS,
    "access-control-max-age": "86400",
  });
  applyCors(headers, origin);
  return new Response(null, { status: 204, headers });
}
