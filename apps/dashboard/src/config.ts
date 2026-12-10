export type DashboardConfig = {
  cloudOrigin: string;
  /** Optional links on the sign-in screen. Hidden when empty. */
  docsUrl: string;
  repoUrl: string;
  accountId: string;
  /** The stateless first-connect provisioner. Defaults to the cloud origin: it runs on the same Worker. */
  provisionerOrigin: string;
  /**
   * The public OAuth client (PKCE, no secret) the sign-in redirects to Cloudflare with. Required: without it there is no
   * way to sign in, and /connect says the install is not configured.
   */
  oauthClientId: string;
  /** Space-separated scopes, the same list `OAUTH_SCOPES` in apps/cloud/wrangler.json requests. */
  oauthScopes: string;
  /** Where Cloudflare returns after consent. Defaults to `<origin>/callback`. */
  oauthRedirectUri: string;
};

let loaded: Promise<DashboardConfig> | null = null;

/** Loads `/config.json` once per page; the connect and callback screens share the same values. */
export function loadConfig(): Promise<DashboardConfig> {
  loaded ??= readConfig().catch((reason: unknown) => {
    loaded = null;
    throw reason;
  });
  return loaded;
}

async function readConfig(): Promise<DashboardConfig> {
  const response = await fetch("/config.json");
  const config = (await response.json().catch(() => ({}))) as Partial<DashboardConfig>;
  const cloudOrigin = text(config.cloudOrigin);
  return {
    cloudOrigin,
    docsUrl: safeLink(config.docsUrl),
    repoUrl: safeLink(config.repoUrl),
    accountId: text(config.accountId),
    provisionerOrigin: text(config.provisionerOrigin) || cloudOrigin,
    oauthClientId: text(config.oauthClientId),
    oauthScopes: text(config.oauthScopes),
    oauthRedirectUri: text(config.oauthRedirectUri) || `${location.origin}/callback`,
  };
}

/** Only absolute https links are shown; anything else is dropped. */
export function safeLink(value: unknown): string {
  if (typeof value !== "string") return "";
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.href : "";
  } catch {
    return "";
  }
}

/** `/config.json` carries the scope list space separated, the way `apps/cloud/wrangler.json` does. */
export function parseScopes(value: string): string[] {
  return value.split(/\s+/).filter(Boolean);
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
