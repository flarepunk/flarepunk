// The stateless cloud Worker's bindings and vars. There is exactly one D1 binding, holding operator tables only
// (feedback, entitlements, templates); no KV, R2, queue or Durable Object. User data lives in the user's own runtime.
export type Env = {
  DB: D1Database;
  DASHBOARD_ORIGIN?: string;
  // Public (secretless, PKCE) OAuth client the provisioner and the runtime use, and the key that seals the
  // provisioner's continuation. Without both, /provision/v1/* answers 503.
  OAUTH_PUBLIC_CLIENT_ID?: string;
  PROVISIONER_SEAL_KEY?: string;
  // The scope list that public client must allow. The provisioner requests none of them itself; the runtime does
  // (apps/runtime/wrangler.json carries the same list). Kept here as the one place operators compare against.
  OAUTH_SCOPES?: string;
  RELEASES_ORIGIN?: string;
  // The dashboard origin written into the runtime's DASHBOARD_ORIGINS var (the hosted default is app.flarepunk.com).
  RUNTIME_DASHBOARD_ORIGIN?: string;
  // Cloudflare Email Service binding for the Support Modal. Optional so local/test configs without it still boot.
  SUPPORT_EMAIL?: SendEmail;
  SUPPORT_EMAIL_TO?: string;
  SUPPORT_EMAIL_FROM?: string;
};
