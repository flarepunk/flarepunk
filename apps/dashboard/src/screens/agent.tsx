import { Text } from "@cloudflare/kumo/components/text";
import { runtimeOrigin } from "../service-apis/transport.ts";
import { McpEndpoint } from "./mcp-endpoint.tsx";
import { Page } from "./page.tsx";

/**
 * The Agent screen: the one thing a person needs here is the URL to paste into an MCP client. What the client can do with
 * it is decided by the tools the runtime serves, so the screen shows the endpoint and the relay disclosure and nothing
 * else.
 */
export function Agent() {
  return (
    <Page title="Agent">
      <Text variant="secondary" size="sm">
        Connect an MCP client to your backend, or use <code>flarepunk mcp</code>. Prompts are not sent here: the client
        talks to your Worker.
      </Text>
      <McpEndpoint runtimeUrl={runtimeOrigin()} />
    </Page>
  );
}
