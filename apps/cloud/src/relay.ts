// The opt-in MCP relay: `mcp.flarepunk.com/<label>/mcp` -> `https://flarepunk-mcp.<label>.workers.dev/mcp`, where
// `<label>` is the account's workers.dev subdomain. It exists so a person can paste one short URL into an MCP client
// instead of their own Worker's URL. It is opt-in because requests pass through Flarepunk in memory, and the dashboard
// says so next to the relay URL.
//
// Stateless: no binding, no storage, nothing read from this Worker. It logs the response status and nothing else — a path
// can carry an OAuth code or a PKCE challenge, and a body can carry a token. The relay never adds
// `x-flarepunk-front-door`, so the runtime advertises the MCP Worker's own URL, not this hostname.
import { MCP_SCRIPT, relayTarget } from "./allowlist.ts";

/**
 * Headers the hop never carries. The `cf-*` and `x-forwarded-*` family is the client's network metadata, which the user's
 * Worker has no business seeing from a relay; the two `x-flarepunk-*` claims are the MCP Worker's to set, never a
 * caller's to pre-claim.
 */
export const STRIPPED_HEADERS = [
  "cf-connecting-ip",
  "cf-ipcountry",
  "cf-ray",
  "cf-visitor",
  "cf-worker",
  "forwarded",
  "true-client-ip",
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-real-ip",
  "x-flarepunk-front-door",
  "x-flarepunk-installation",
];

/** Proxies one relay request, or returns null when the path is not the relay's shape. */
export async function relay(request: Request, pathname: string, search: string): Promise<Response | null> {
  const target = relayTarget(pathname);
  if (!target) return null;
  const headers = new Headers(request.headers);
  for (const name of STRIPPED_HEADERS) headers.delete(name);
  let response: Response;
  try {
    // Streaming: an MCP response can be long-lived (SSE) and its body is never buffered here.
    response = await fetch(`https://${MCP_SCRIPT}.${target.label}.workers.dev${target.path}${search}`, {
      method: request.method,
      headers,
      body: request.body,
      // The OAuth redirect belongs to the client, not to this Worker: hand it back untouched.
      redirect: "manual",
    });
  } catch {
    console.error("relay_failed");
    return Response.json({ error: "relay_failed" }, { status: 502 });
  }
  // The status is the whole log line: the URL carries OAuth parameters and the body carries tokens.
  console.error("relay_status", response.status);
  return response;
}
