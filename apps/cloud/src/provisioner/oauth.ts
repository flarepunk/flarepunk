// The public-client PKCE exchange and the two identity reads that go with it. This module is the only place on the
// cloud Worker that names the Cloudflare token endpoint (scripts/check-boundaries.mjs allowlists it: the runtime's
// grant refresh and returning sign-in are the other two, and they live in the user's own account).
//
// Public client: the request carries client_id and never a secret. The token response body is never logged, returned
// in an error, or persisted — only the two tokens inside the sealed continuation.
import { cfJson } from "./cf.ts";
import { CONTINUATION_TTL_SECONDS } from "./seal.ts";
import { ProvisionError, type Account, type Continuation, type FetchLike } from "./types.ts";

const TOKEN_URL = "https://dash.cloudflare.com/oauth2/token";

export type ExchangeInput = { code: string; codeVerifier: string; redirectUri: string };

export type ExchangeOutcome = { ok: true; continuation: Continuation; accounts: Account[] } | { ok: false; error: string };

export async function exchangeCode(fetchImpl: FetchLike, clientId: string, input: ExchangeInput, now: () => number): Promise<ExchangeOutcome> {
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    redirect_uri: input.redirectUri,
    code_verifier: input.codeVerifier,
    client_id: clientId,
  });
  const response = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form,
    signal: AbortSignal.timeout(10000),
  });
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  const accessToken = typeof data.access_token === "string" ? data.access_token : "";
  const refreshToken = typeof data.refresh_token === "string" ? data.refresh_token : "";
  if (!response.ok || !accessToken) {
    // Only the OAuth error code, never the body: it can echo request parameters back.
    console.error("provision_exchange_failed", response.status, typeof data.error === "string" ? data.error : "");
    return { ok: false, error: "oauth_failed" };
  }
  if (!refreshToken) return { ok: false, error: "oauth_no_refresh" };

  const accounts = await authorizedAccounts(fetchImpl, accessToken);
  if (!accounts.length) return { ok: false, error: "oauth_no_account" };
  const cfUserId = await cloudflareUserId(fetchImpl, accessToken);
  if (!cfUserId) return { ok: false, error: "oauth_no_user" };

  const expiresIn = typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : 3600;
  return {
    ok: true,
    accounts,
    continuation: {
      accessToken,
      refreshToken,
      accessExpiresAt: new Date(now() + expiresIn * 1000).toISOString(),
      cfUserId,
      scopes: typeof data.scope === "string" ? data.scope : "",
      exp: Math.floor(now() / 1000) + CONTINUATION_TTL_SECONDS,
    },
  };
}

/** Every account the grant authorizes. The browser asks the user to choose when there is more than one; nothing is auto-picked. */
export async function authorizedAccounts(fetchImpl: FetchLike, token: string): Promise<Account[]> {
  const { result } = await cfJson<{ id?: unknown; name?: unknown }[]>(fetchImpl, token, "/accounts");
  return (result ?? [])
    .filter((account) => typeof account.id === "string" && account.id)
    .map((account) => ({ id: account.id as string, name: typeof account.name === "string" ? account.name : "" }));
}

export async function cloudflareUserId(fetchImpl: FetchLike, token: string): Promise<string | null> {
  const { result } = await cfJson<{ id?: unknown }>(fetchImpl, token, "/user");
  return typeof result?.id === "string" && result.id ? result.id : null;
}

/** The account the continuation is allowed to provision into. A user cannot name an account their grant does not cover. */
export async function requireAccount(fetchImpl: FetchLike, token: string, accountId: string): Promise<Account> {
  const accounts = await authorizedAccounts(fetchImpl, token);
  const account = accounts.find((entry) => entry.id === accountId);
  if (!account) throw new ProvisionError("account_not_authorized", 403);
  return account;
}
