/**
 * The MCP front door's address, derived from the backend's: first connect uploads both Workers under fixed names in the
 * user's own account (`flarepunk-runtime.<account>.workers.dev` and `flarepunk-mcp.<account>.workers.dev`,
 * contracts.md), so the MCP URL is the runtime URL with one label swapped. A backend on any other hostname — a custom
 * domain, a local `wrangler dev` — has no derivable MCP URL, and the screens say so instead of guessing one.
 *
 * The relay URL is the same installation behind `mcp.flarepunk.com/<account>/mcp` (the label is the account's workers.dev
 * subdomain, which is what `apps/cloud/src/relay.ts` routes). It is opt-in and it is a hop through Flarepunk, so the
 * disclosure travels with it.
 */

/** Shown instead of a URL when the backend's hostname is not a workers.dev Worker name. */
export const MCP_UNAVAILABLE = "MCP URL unavailable for this backend";

/** Said next to the relay URL: it is the reason the workers.dev URL is the recommended one. */
export const RELAY_DISCLOSURE = "Requests pass through Flarepunk in memory; use the workers.dev URL to avoid this.";

const RUNTIME_LABEL = "flarepunk-runtime.";
const MCP_LABEL = "flarepunk-mcp.";
const WORKERS_DEV = ".workers.dev";
const RELAY_ORIGIN = "https://mcp.flarepunk.com";

/** A workers.dev subdomain: what DNS allows, and the relay's own label rule. */
const SUBDOMAIN = /^[a-z0-9-]{1,63}$/;

/** The account subdomain of `https://flarepunk-runtime.<account>.workers.dev`, or "" for any other URL. */
function runtimeSubdomain(runtimeUrl: string): string {
  let url: URL;
  try {
    url = new URL(runtimeUrl.trim());
  } catch {
    return "";
  }
  if (url.protocol !== "https:") return "";
  const host = url.hostname;
  if (!host.startsWith(RUNTIME_LABEL) || !host.endsWith(WORKERS_DEV)) return "";
  const subdomain = host.slice(RUNTIME_LABEL.length, host.length - WORKERS_DEV.length);
  return SUBDOMAIN.test(subdomain) ? subdomain : "";
}

/** `https://flarepunk-mcp.<account>.workers.dev/mcp`, or null when the backend's URL does not name one. */
export function mcpUrlFor(runtimeUrl: string): string | null {
  const subdomain = runtimeSubdomain(runtimeUrl);
  return subdomain ? `https://${MCP_LABEL}${subdomain}${WORKERS_DEV}/mcp` : null;
}

/** The opt-in relay's URL for the same installation, or null when the backend's URL does not name one. */
export function relayUrlFor(runtimeUrl: string): string | null {
  const subdomain = runtimeSubdomain(runtimeUrl);
  return subdomain ? `${RELAY_ORIGIN}/${subdomain}/mcp` : null;
}
