import { CONTRACT_HEADER, CONTRACT_VERSION } from "@flarepunk/core";
import type { Env } from "./env.ts";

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

export function applyCors(headers: Headers, origin: string | null): void {
  if (!origin) return;
  headers.set("access-control-allow-origin", origin);
  headers.set("access-control-allow-credentials", "true");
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
    "access-control-allow-headers": "authorization,content-type,x-flarepunk-contract",
    "access-control-max-age": "86400",
  });
  applyCors(headers, origin);
  return new Response(null, { status: 204, headers });
}
