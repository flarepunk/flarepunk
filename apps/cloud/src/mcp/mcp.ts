import type { Env } from "../env.ts";
import type { Waiter } from "./live-notify.ts";
import { callTool, capActorLabel, toolDefinitions, type McpIdentity } from "./tools.ts";

const PROTOCOL_VERSION = "2025-06-18";

async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function unauthorized(request: Request): Response {
  const origin = new URL(request.url).origin;
  return Response.json(
    { error: "unauthorized" },
    {
      status: 401,
      headers: { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`, "cache-control": "no-store" },
    },
  );
}

/** Resolves the bearer token to the identity stored on its row. A revoked or missing Connection fails like a bad token. */
async function authenticate(request: Request, env: Env): Promise<McpIdentity | null> {
  const match = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "");
  if (!match) return null;
  const row = await env.DB.prepare(
    `SELECT t.client_id, t.account_id, t.org_id, t.connection_id, t.expires_at, o.name AS client_name
     FROM access_tokens t JOIN cf_connections c ON c.id = t.connection_id AND c.revoked_at IS NULL
     JOIN memberships m ON m.org_id = t.org_id AND m.account_id = t.account_id
     LEFT JOIN oauth_clients o ON o.id = t.client_id
     WHERE t.token_hash = ?`,
  )
    .bind(await sha256Hex(match[1]!))
    .first<{ client_id: string; account_id: string; org_id: string; connection_id: string; expires_at: string; client_name: string | null }>();
  if (!row || !(Date.parse(row.expires_at) > Date.now())) return null;
  return { accountId: row.account_id, orgId: row.org_id, connectionId: row.connection_id, clientId: row.client_id, clientName: row.client_name };
}

const MAX_BODY_BYTES = 5 * 1024 * 1024;

/** Reads the body as text, stopping as soon as it passes `cap` bytes. `content-length` is not trusted. Returns null when over the cap. */
async function readCapped(request: Request, cap: number): Promise<string | null> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > cap) return null;
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value?.byteLength) continue;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

type JsonRpcId = string | number | null;

function rpcResult(id: JsonRpcId, result: unknown): Response {
  return Response.json({ jsonrpc: "2.0", id, result });
}

function rpcError(id: JsonRpcId, code: number, message: string, status = 200): Response {
  return Response.json({ jsonrpc: "2.0", id, error: { code, message } }, { status });
}

export async function handleMcp(request: Request, env: Env, waiter?: Waiter): Promise<Response> {
  const identity = await authenticate(request, env);
  if (!identity) return unauthorized(request);

  const body = await readCapped(request, MAX_BODY_BYTES);
  if (!body) return rpcError(null, -32600, "Request too large", 413);
  let message: unknown;
  try {
    message = JSON.parse(body);
  } catch {
    return rpcError(null, -32700, "Parse error", 400);
  }
  if (!message || typeof message !== "object" || Array.isArray(message)) return rpcError(null, -32600, "Invalid Request", 400);
  const { id, method, params } = message as { id?: unknown; method?: unknown; params?: unknown };
  if (typeof method !== "string") return rpcError(null, -32600, "Invalid Request", 400);
  const isNotification = id === undefined;
  if (isNotification) return new Response(null, { status: 202 });
  if (typeof id !== "string" && typeof id !== "number") return rpcError(null, -32600, "Invalid Request", 400);

  const input = params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
  if (method === "initialize") {
    return rpcResult(id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: "flarepunk", version: "0.1.0" },
    });
  }
  if (method === "ping") return rpcResult(id, {});
  if (method === "tools/list") return rpcResult(id, { tools: toolDefinitions });
  if (method === "tools/call") {
    const name = typeof input.name === "string" ? input.name : "";
    const args = input.arguments && typeof input.arguments === "object" && !Array.isArray(input.arguments) ? (input.arguments as Record<string, unknown>) : {};
    const meta = input._meta && typeof input._meta === "object" ? (input._meta as Record<string, unknown>) : {};
    const result = await callTool(env, identity, name, args, capActorLabel(meta.actor_label) ?? capActorLabel(identity.clientName), waiter);
    if (!result) return rpcError(id, -32602, `Unknown tool: ${name}`);
    return rpcResult(id, result);
  }
  return rpcError(id, -32601, `Method not found: ${method}`);
}
