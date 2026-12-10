// The runtime's MCP endpoint, behind the MCP Worker's front door (apps/mcp) or called directly with a runtime bearer.
// Two tool families: the `/v1` operations that carry `mcp: true` in the shared operation table, and the connect-level
// reads an agent needs to understand an installation — the Projects, the activity feed, the scanned architecture map and
// a capped read-only query against an attached D1 database. Every tool call leaves one sealed activity row; results are
// never stored. While migrations have failed or the schema is ahead, a tool call that would change data is refused
// before it runs (index.ts asks `mcpToolWrites`); reads keep working.
import { allows, mcpTools, operationByName } from "@flarepunk/core";
import type { Identity } from "./auth.ts";
import { dispatch } from "./handlers.ts";
import type { Env } from "./env.ts";
import { latestSeq, readEvents } from "./connect/activity-feed.ts";
import { readQuery } from "./connect/d1.ts";
import { isHealthStale, isMapStale, loadInfraCache, matchesConnection, parseInfraDocument } from "./connect/infra-cache.ts";
import { writeActivity } from "./connect/projects.ts";
import { connectionDocument, scannedDatabases } from "./connect/router.ts";
import { openGrant } from "./connect/session.ts";

type Rpc = { jsonrpc?: string; id?: number | string | null; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };

type Tool = { name: string; description: string; inputSchema: Record<string, unknown> };

const ACTIVITY_DEFAULT_LIMIT = 50;
const ACTIVITY_MAX_LIMIT = 100;

/**
 * The connect-level tools. `projects.list` is not here: it is a `/v1` operation with `mcp: true` already, and one name
 * must appear once in `tools/list`.
 */
export const connectTools: Tool[] = [
  {
    name: "activity.list",
    description: "List this installation's activity: the newest page, or every event after a seq. Summaries are decrypted for you.",
    inputSchema: {
      type: "object",
      properties: {
        since: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: ACTIVITY_MAX_LIMIT },
      },
      additionalProperties: false,
    },
  },
  {
    name: "architecture.get",
    description: "Read the scanned architecture map of the selected Worker: Workers, bindings, routes, URLs and health.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "database.query",
    description:
      "Run one read-only SELECT against a D1 database attached to the selected Worker. At most 100 rows come back. Writes are refused.",
    inputSchema: {
      type: "object",
      properties: {
        database: { type: "string", minLength: 1, description: "The D1 database id, as `architecture.get` reports it." },
        sql: { type: "string", minLength: 1, description: "One SELECT statement. A trailing semicolon is allowed." },
      },
      required: ["database", "sql"],
      additionalProperties: false,
    },
  },
];

/**
 * One `/mcp` POST read before the handler, so the write gate can see which tool it names. Reading the body consumes it,
 * so the same request is rebuilt from the text it was read from. A body that is not JSON-RPC is not a tool call: the
 * handler below answers it as it always did.
 */
export async function readMcpCall(request: Request): Promise<{ request: Request; write: boolean; id: unknown }> {
  const text = await request.text();
  let message: Rpc | null = null;
  try {
    message = JSON.parse(text) as Rpc;
  } catch {
    message = null;
  }
  const write = message?.method === "tools/call" && mcpToolWrites(String(message.params?.name ?? ""));
  return { request: new Request(request, { body: text }), write, id: message?.id ?? null };
}

/**
 * The refusal a write gets while migrations have failed or the schema is ahead: a JSON-RPC error result, the same shape
 * a failing tool returns, so an MCP client shows the code instead of a transport error. Reads never reach this.
 */
export function mcpRefusal(id: unknown, code: string, origin: string): Response {
  return Response.json(
    { jsonrpc: "2.0", id: id ?? null, result: { content: [{ type: "text", text: code }], isError: true } },
    { headers: { "access-control-allow-origin": origin } },
  );
}

/**
 * Whether one tool call changes data: a `/v1` operation whose scope is not `read`, or a name this module does not define
 * — the connect-level tools above only read. An unknown name counts as a write, so nothing slips past a refusal.
 */
export function mcpToolWrites(name: string): boolean {
  const operation = operationByName(name);
  if (operation) return operation.scope !== "read";
  return !connectTools.some((tool) => tool.name === name);
}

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
  if (message.method === "tools/list") return { result: { tools: [...mcpTools(), ...connectTools] } };
  if (message.method === "tools/call") {
    const name = message.params?.name ?? "";
    const args = message.params?.arguments ?? {};
    try {
      const payload = await callTool(name, args, env, identity);
      await recordToolCall(env, "tool.end", name, `Called ${name} over MCP`);
      return { result: { content: [{ type: "text", text: JSON.stringify(payload) }] } };
    } catch (error) {
      const text = error instanceof Error ? error.message : "request_failed";
      await recordToolCall(env, "tool.error", name, `${name} failed: ${text}`);
      return { result: { content: [{ type: "text", text }], isError: true } };
    }
  }
  return { error: { code: -32601, message: "method_not_found" } };
}

/** One tool call: a connect-level read, or a `/v1` operation behind the same role and scope check the HTTP route uses. */
async function callTool(name: string, args: Record<string, unknown>, env: Env, identity: Identity): Promise<unknown> {
  if (name === "activity.list") return activityList(env, args);
  if (name === "architecture.get") return architectureGet(env);
  if (name === "database.query") return databaseQuery(env, args);
  const operation = operationByName(name);
  if (!operation || !operation.mcp) throw new Error("unknown_tool");
  if (!allows(identity.role, operation.scope)) throw new Error("forbidden");
  const parsed = operation.input.parse(args);
  const payload = await dispatch(operation.name, parsed as Record<string, unknown>, { env, identity });
  return operation.output.parse(payload);
}

/** `{ events, next_since, latest_seq, has_more }`: the same shape `GET /connect/activity` returns. */
async function activityList(env: Env, args: Record<string, unknown>): Promise<unknown> {
  const since = count(args.since, 0);
  const requested = count(args.limit, ACTIVITY_DEFAULT_LIMIT);
  if (since === null || requested === null) throw new Error("invalid_input");
  const limit = Math.min(Math.max(requested, 1), ACTIVITY_MAX_LIMIT);
  const latest = await latestSeq(env.DB);
  if (since > latest) return { events: [], next_since: since, latest_seq: latest, has_more: false };
  const { events, hasMore } = await readEvents(env.DB, env.FIELD_KEY, since, limit);
  return {
    events,
    next_since: events.length ? events[events.length - 1]!.seq : since,
    latest_seq: latest,
    has_more: hasMore,
  };
}

async function architectureGet(env: Env): Promise<unknown> {
  const open = await openGrant(env);
  if (open instanceof Response) throw new Error(await errorCode(open));
  const { script_name: scriptName, account_id: accountId } = open.row;
  if (!scriptName || !accountId) throw new Error("worker_not_selected");
  const cached = await loadInfraCache(env, scriptName);
  const current =
    cached !== null && Boolean(cached.document_json) && matchesConnection(cached, open.row.id, accountId, scriptName) ? cached : null;
  const document = current ? parseInfraDocument(current) : await connectionDocument(env, open.token, open.row, accountId, scriptName);
  if (!document) throw new Error("not_found");
  return {
    ...document,
    fetchedAt: current?.map_fetched_at ?? null,
    mapStale: current ? isMapStale(current) : false,
    healthStale: current ? isHealthStale(current) : false,
  };
}

/** Only a database already bound to the selected Worker is reachable, so the tool cannot name any D1 in the account. */
async function databaseQuery(env: Env, args: Record<string, unknown>): Promise<unknown> {
  const id = String(args.database ?? "").trim();
  const sql = String(args.sql ?? "");
  if (!id || !sql.trim()) throw new Error("invalid_input");
  const open = await openGrant(env);
  if (open instanceof Response) throw new Error(await errorCode(open));
  const { script_name: scriptName, account_id: accountId } = open.row;
  if (!scriptName || !accountId) throw new Error("worker_not_selected");
  const cached = await loadInfraCache(env, scriptName);
  if (!cached?.document_json || !matchesConnection(cached, open.row.id, accountId, scriptName)) throw new Error("not_scanned");
  const database = scannedDatabases(parseInfraDocument(cached)).find((item) => item.id === id);
  if (!database) throw new Error("not_found");
  return readQuery(open.token, accountId, database.id, sql);
}

/**
 * One sealed `activity` row per tool call, with the tool name and no result — the same `tool.end` / `tool.error` events
 * the hosted MCP wrote. The actor is the agent that signed in; the runtime bearer carries no client id, so the label stays
 * null. Best effort: a failed activity write must not turn a finished tool call into an error the agent retries.
 */
async function recordToolCall(env: Env, event: "tool.end" | "tool.error", tool: string, summary: string): Promise<void> {
  try {
    await writeActivity(
      env.DB,
      env.FIELD_KEY,
      { kind: "agent", accountId: null, clientId: null },
      { projectId: null, event, tool, summary, payload: {}, actorLabel: null },
      () => [],
    );
  } catch (error) {
    console.error("mcp_activity_failed", error instanceof Error ? error.message : "error");
  }
}

/** The error code inside a handler's `{ error }` body, so a tool result reads `reconnect_required` and not a status. */
async function errorCode(response: Response): Promise<string> {
  const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
  return typeof body?.error === "string" ? body.error : "request_failed";
}

/** A JSON integer argument, or null when the caller sent something that is not one. */
function count(value: unknown, fallback: number): number | null {
  if (value === undefined || value === null) return fallback;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}
