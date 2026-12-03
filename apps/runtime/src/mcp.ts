import { mcpTools, operationByName } from "@flarepunk/core";
import type { Identity } from "./auth.ts";
import { dispatch } from "./handlers.ts";
import type { Env } from "./env.ts";

type Rpc = { jsonrpc?: string; id?: number | string | null; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };

export async function mcp(request: Request, env: Env, identity: Identity, origin: string): Promise<Response> {
  const message = (await request.json()) as Rpc;
  if (!message.id && message.method === "notifications/initialized") return new Response(null, { status: 202 });
  const result = await rpc(message, env, identity);
  return Response.json({ jsonrpc: "2.0", id: message.id ?? null, ...result }, { headers: { "access-control-allow-origin": origin } });
}

async function rpc(message: Rpc, env: Env, identity: Identity): Promise<{ result?: unknown; error?: { code: number; message: string } }> {
  if (message.method === "initialize") {
    return {
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "flarepunk", version: "0.0.0" },
      },
    };
  }
  if (message.method === "tools/list") return { result: { tools: mcpTools() } };
  if (message.method === "tools/call") {
    const name = message.params?.name ?? "";
    const operation = operationByName(name);
    if (!operation || !operation.mcp) return { error: { code: -32602, message: "unknown_tool" } };
    try {
      const parsed = operation.input.parse(message.params?.arguments ?? {});
      const payload = await dispatch(operation.name, parsed as Record<string, unknown>, { env, identity });
      return { result: { content: [{ type: "text", text: JSON.stringify(operation.output.parse(payload)) }] } };
    } catch (error) {
      const text = error instanceof Error ? error.message : "request_failed";
      return { result: { content: [{ type: "text", text }], isError: true } };
    }
  }
  return { error: { code: -32601, message: "method_not_found" } };
}
