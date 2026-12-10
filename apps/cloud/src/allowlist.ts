// The stateless cloud Worker's whole surface: the provisioner, the two operator tables the dashboard reads, feedback,
// and the opt-in MCP relay. Everything else is a 404 — there is no user-data route on this Worker any more.

/** The only tables this Worker's D1 may hold. Enforced against the replayed migrations by scripts/check-boundaries.mjs. */
export const cloudTables = ["feedback", "entitlements", "templates"] as const;

export const cloudRoutes = [
  { method: "GET", path: "/cloud/v1/entitlements" },
  { method: "GET", path: "/cloud/v1/templates" },
  { method: "POST", path: "/cloud/v1/feedback" },
  // Stateless first-connect provisioner. CORS for these is dashboard-origin only, without credentials.
  { method: "POST", path: "/provision/v1/exchange" },
  { method: "POST", path: "/provision/v1/plan" },
  { method: "POST", path: "/provision/v1/apply" },
  { method: "POST", path: "/provision/v1/lookup" },
] as const;

export type CloudRoute = (typeof cloudRoutes)[number]["path"];

/** The MCP Worker name the relay prefixes onto the label. Fixed (contracts.md): never a resource that is not ours. */
export const MCP_SCRIPT = "flarepunk-mcp";

/** A workers.dev subdomain label: what DNS allows, and nothing that could escape the hostname. */
export const RELAY_LABEL = /^[a-z0-9-]{1,63}$/;

/**
 * The opt-in relay's paths: `/<label>/mcp`, `/<label>/.well-known/*` and `/<label>/oauth/*`, where `<label>` is the
 * account's workers.dev subdomain. This is a shape rather than a fixed path, so it is matched here and kept out of
 * `cloudRoutes`; `relay.ts` turns the result into the hop.
 */
export function relayTarget(pathname: string): { label: string; path: string } | null {
  const [label, ...rest] = pathname.split("/").slice(1);
  if (!label || rest.length === 0 || !RELAY_LABEL.test(label)) return null;
  const path = `/${rest.join("/")}`;
  if (path === "/mcp" || path.startsWith("/.well-known/") || path.startsWith("/oauth/")) return { label, path };
  return null;
}

export function isCloudRoute(method: string, pathname: string): boolean {
  return relayTarget(pathname) !== null || cloudRoutes.some((route) => route.method === method && route.path === pathname);
}
