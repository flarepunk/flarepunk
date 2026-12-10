/**
 * Error codes from the connect, provisioner and runtime calls become the copy the screens show. Kept out of the connect
 * screen so the sign-in splash, /callback and the MCP consent screen share one table.
 */
export const errors: Record<string, string> = {
  no_runtime: "This browser has no backend yet. Connect Cloudflare to set one up.",
  invalid_scope: "Cloudflare rejected a requested scope. Add that scope on the OAuth client, then connect again.",
  oauth_failed: "Cloudflare did not complete the sign-in. Try again.",
  oauth_not_configured: "This dashboard has no OAuth client configured. Set oauthClientId in /config.json.",
  oauth_no_refresh: "The grant cannot be refreshed. Enable refresh grants on the OAuth client and connect again.",
  oauth_no_account: "Cloudflare did not return an account for this grant.",
  invalid_state: "That login expired. Connect again.",
  access_denied: "You did not approve access in Cloudflare. Connect again when you are ready.",
  not_owner: "That Cloudflare account is not the one this backend belongs to. Sign in with the account that set it up.",
  already_installed: "This backend is already installed. Sign in again to connect to it.",
  provisioner_not_configured: "First connect is not configured on this build. Set OAUTH_PUBLIC_CLIENT_ID and PROVISIONER_SEAL_KEY on the cloud Worker.",
  continuation_invalid: "That setup session expired. Connect again.",
  needs_confirmation: "Flarepunk stopped before changing anything. Confirm the resources it may reuse, then try again.",
  conflict: "A resource with that name exists and is not Flarepunk's. Nothing was changed.",
  runtime_unreachable: "Your backend did not answer. Check the URL, then try again.",
  runtime_url_invalid: "That does not look like a backend URL.",
  auth_exchange_failed: "Your backend could not finish the sign-in. Try again.",
  reconnect_required: "Your Cloudflare grant needs renewing. Sign in again.",
  stream_incomplete: "Setup stopped before it finished. Try again; it resumes where it left off.",
  rate_limited: "Too many login attempts. Wait a minute and try again.",
  not_connected: "Connect Cloudflare first.",
  worker_not_found: "That Worker is not in the granted account.",
  worker_list_failed: "Could not list Workers. The grant may be missing workers-scripts.metadata_read.",
  connection_status_failed: "Could not read your backend's status. Try again in a moment.",
  worker_clear_failed: "Could not disconnect that Worker.",
  name_taken: "A project with that name already exists in this organization.",
  worker_select_failed: "Could not save that Worker.",
  scan_failed: "Could not read that Worker. The grant may be missing workers-scripts.metadata_read.",
  live_failed: "Could not load live Worker details.",
};

/** Error codes from the connect, provisioner and runtime calls become the copy the screens show. */
export function connectErrorMessage(reason: unknown): string {
  const code = typeof reason === "string" ? reason : reason instanceof Error ? reason.message : "connection_status_failed";
  return errors[code] ?? code;
}
