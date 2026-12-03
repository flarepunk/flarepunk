import { mcpTools, operationByName } from "@flarepunk/core";
import { createClient } from "@flarepunk/sdk";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { readConfig } from "./config.ts";

export async function serveMcp(): Promise<void> {
  const config = readConfig();
  const client = createClient({ baseUrl: config.runtimeOrigin, token: () => config.token });
  const server = new Server({ name: "flarepunk", version: "0.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: mcpTools() }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const operation = operationByName(name);
    if (!operation?.mcp) {
      return { content: [{ type: "text", text: "unknown_tool" }], isError: true };
    }
    try {
      const result = await client.call(operation.name, (request.params.arguments ?? {}) as never);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      const text = error instanceof Error ? error.message : "request_failed";
      return { content: [{ type: "text", text }], isError: true };
    }
  });
  await server.connect(new StdioServerTransport());
}
