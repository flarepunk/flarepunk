// `flarepunk-mcp`: the MCP front door in the user's own account. One module, no storage bindings, no D1 and no KV — it
// forwards the MCP and OAuth paths to the runtime Worker over the service binding, so an MCP client that can only hold
// one URL (and that URL is not the runtime's) still reaches the same OAuth server and the same tools.
//
// Two headers travel with every forwarded request:
//   x-flarepunk-front-door       the public origin the client actually used, so the runtime advertises THIS Worker's URL
//                                as the issuer and the resource instead of its own
//   x-flarepunk-installation     the installation id both Workers were uploaded with; the runtime trusts the first
//                                header only when this one matches, which a caller on the public internet cannot know
//
// Nothing here logs: a path can carry an OAuth code or a PKCE challenge in its query string, and the provisioner sets
// `invocation_logs: false` for the same reason.
export type Env = {
  RUNTIME: Fetcher;
  INSTALLATION_ID?: string;
};

const FRONT_DOOR_HEADER = "x-flarepunk-front-door";
const INSTALLATION_HEADER = "x-flarepunk-installation";

/** Both Workers are uploaded as `flarepunk-<role>.<account subdomain>.workers.dev` (contracts.md, fixed names). */
const MCP_HOST_PREFIX = "flarepunk-mcp.";
const RUNTIME_HOST_PREFIX = "flarepunk-runtime.";

/** Exactly the paths the runtime serves for MCP clients. `/oauth/authorize/approve` is the dashboard's and is not here. */
const FORWARDED = new Set(["/mcp", "/oauth/register", "/oauth/authorize", "/oauth/token"]);
const WELL_KNOWN_PREFIX = "/.well-known/oauth-";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (!forwards(url.pathname)) return Response.json({ error: "not_found" }, { status: 404 });

    // Rewriting only the host: the runtime sees the original path, method, headers and body. The host becomes the
    // runtime's own public URL (derived from this Worker's), so anything the runtime derives from its request URL —
    // the consent screen's `runtime` parameter — names the backend the dashboard has stored. A service binding routes
    // by binding, so the host is a label, not a routing decision.
    const target = new URL(request.url);
    const runtime = runtimeOrigin(url);
    if (runtime) target.host = new URL(runtime).host;

    const forwarded = new Request(target, request);
    forwarded.headers.set(FRONT_DOOR_HEADER, url.origin);
    const installation = env.INSTALLATION_ID?.trim();
    if (installation) forwarded.headers.set(INSTALLATION_HEADER, installation);
    return env.RUNTIME.fetch(forwarded);
  },
};

export function forwards(pathname: string): boolean {
  return FORWARDED.has(pathname) || pathname.startsWith(WELL_KNOWN_PREFIX);
}

/**
 * `https://flarepunk-mcp.<sub>.workers.dev` -> `https://flarepunk-runtime.<sub>.workers.dev`, or null when this Worker
 * is served from a hostname that is not its own workers.dev name (a custom domain). The relay reaches this Worker by its
 * workers.dev name, so the derivation holds behind `mcp.flarepunk.com` too.
 */
export function runtimeOrigin(url: URL): string | null {
  if (!url.hostname.startsWith(MCP_HOST_PREFIX)) return null;
  // `host`, not `hostname`: a local `wrangler dev` on :8789 keeps its port, and the two Workers must stay distinguishable.
  const subdomain = url.host.slice(MCP_HOST_PREFIX.length);
  if (!subdomain) return null;
  return `${url.protocol}//${RUNTIME_HOST_PREFIX}${subdomain}`;
}
