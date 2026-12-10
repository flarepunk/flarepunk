import { Button } from "@cloudflare/kumo/components/button";
import { Text } from "@cloudflare/kumo/components/text";
import { CheckIcon, CopyIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { MCP_UNAVAILABLE, RELAY_DISCLOSURE, mcpUrlFor, relayUrlFor } from "../mcp-endpoint.ts";

/**
 * The URL a person pastes into an MCP client, plus the opt-in relay and its disclosure. The workers.dev URL comes first
 * because it is the one the runtime advertises as its own issuer: a client set up with the relay sees the workers.dev
 * origin in the OAuth metadata anyway, so the direct URL keeps the two in step.
 *
 * Nothing here ever copies or shows a token — an endpoint URL is public, and the bearer stays in memory.
 */
export function McpEndpoint({ runtimeUrl }: { runtimeUrl: string }) {
  const mcpUrl = mcpUrlFor(runtimeUrl);
  const relayUrl = relayUrlFor(runtimeUrl);
  return (
    <section className="overflow-hidden rounded-xl border border-kumo-line bg-kumo-base">
      <div className="flex flex-col gap-2 px-6 pt-5 pb-4">
        <Text variant="heading" as="h2">
          MCP
        </Text>
        <Text variant="secondary" size="sm">
          Paste this URL into an MCP client to give an agent tools on your backend. It authenticates the client against
          your own Worker, so the tools run on your Cloudflare account.
        </Text>
      </div>
      <div className="flex flex-col gap-3 border-t border-kumo-line px-6 py-4">
        {mcpUrl ? (
          <EndpointRow label="MCP URL" url={mcpUrl} />
        ) : (
          <div className="flex flex-col gap-1">
            <p className="text-[11px] font-medium tracking-[0.06em] text-kumo-subtle uppercase">MCP URL</p>
            <p className="text-[13px] font-medium text-kumo-default">{MCP_UNAVAILABLE}</p>
            <p className="text-xs text-kumo-subtle">
              The MCP URL is derived from your backend&rsquo;s workers.dev address. This backend is served from a
              different hostname, so use the Worker&rsquo;s own URL from your Cloudflare dashboard.
            </p>
          </div>
        )}
        {relayUrl ? (
          <div className="flex flex-col gap-1">
            <EndpointRow label="Relay URL (optional)" url={relayUrl} muted />
            <p className="text-xs text-kumo-subtle">{RELAY_DISCLOSURE}</p>
          </div>
        ) : null}
      </div>
    </section>
  );
}

function EndpointRow({ label, url, muted = false }: { label: string; url: string; muted?: boolean }) {
  return (
    <div className="flex flex-col gap-1">
      <p className="text-[11px] font-medium tracking-[0.06em] text-kumo-subtle uppercase">{label}</p>
      <div className="flex items-center gap-2">
        <code
          className={`min-w-0 flex-1 rounded-md px-3 py-2 text-xs break-all ${muted ? "bg-kumo-recessed text-kumo-subtle" : "bg-kumo-fill text-kumo-default"}`}
        >
          {url}
        </code>
        <CopyButton text={url} label={label} />
      </div>
    </div>
  );
}

/** Copies the URL itself. A blocked clipboard says so and leaves the URL on screen to select by hand. */
function CopyButton({ text, label }: { text: string; label: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      setState("failed");
    }
  }
  return (
    <Button
      variant="secondary"
      aria-label={state === "copied" ? `Copied ${label}` : `Copy ${label}`}
      icon={state === "copied" ? CheckIcon : CopyIcon}
      onClick={() => void copy()}
    >
      {state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : "Copy"}
    </Button>
  );
}
