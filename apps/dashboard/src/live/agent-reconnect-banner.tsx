import { Banner } from "@cloudflare/kumo/components/banner";
import { useLive } from "./live-context.tsx";

export const AGENT_RECONNECT_TEXT = "Your agent's Cloudflare sign-in needs renewing. Sign in again from Claude or Cursor to keep using Flarepunk tools.";

/** Warning shown when the linked Connection has no usable MCP token. No button: the dashboard cannot start an MCP sign-in. */
export function AgentReconnectBanner() {
  const { agentReconnect } = useLive();
  if (!agentReconnect) return null;
  return <Banner variant="alert" description={AGENT_RECONNECT_TEXT} />;
}
