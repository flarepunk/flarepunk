/**
 * The consent screen's half of MCP client authorization. The runtime's `/oauth/authorize` cannot see the browser's
 * bearer, so it sends the user here with the original OAuth parameters; this screen shows who is asking and where the
 * browser goes next, and only the Approve call reaches the runtime. The parameters are never logged.
 */
import { normalizeRuntimeUrl, runtimeBearer } from "./runtime-session.ts";

export type ConsentRequest = {
  clientId: string;
  /** The name the client registered, when the runtime passed it along. */
  clientName: string;
  redirectUri: string;
  state: string;
  scope: string;
  codeChallenge: string;
  /** Always `code`: the runtime refuses anything else when it mints the code. */
  responseType: string;
  /**
   * The backend origin that sent the browser here (`runtime`), or "" when it did not say. The approval happens on the
   * backend this browser has stored, so a claim that names a different one is refused rather than silently approved
   * elsewhere.
   */
  runtime: string;
};

/** Reads the consent query. Throws `invalid_request` on a missing parameter or a redirect we may not send a browser to. */
export function readConsentRequest(search: string): ConsentRequest {
  const params = new URLSearchParams(search);
  const clientId = params.get("client_id") ?? "";
  const redirectUri = params.get("redirect_uri") ?? "";
  const state = params.get("state") ?? "";
  const codeChallenge = params.get("code_challenge") ?? "";
  const method = params.get("code_challenge_method") || "S256";
  const responseType = params.get("response_type") || "code";
  if (!clientId || !state || !codeChallenge || method !== "S256" || responseType !== "code") {
    throw new Error("invalid_request");
  }
  if (!allowedRedirect(redirectUri)) throw new Error("invalid_request");
  return {
    clientId,
    clientName: (params.get("client_name") ?? "").trim(),
    redirectUri,
    state,
    scope: params.get("scope") ?? "",
    codeChallenge,
    responseType,
    runtime: (params.get("runtime") ?? "").trim(),
  };
}

/** https anywhere, http only on loopback: the shapes the runtime accepts when it registers a client. */
function allowedRedirect(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

/** The host the browser is sent back to, which the screen shows before anything is approved. */
export function redirectHost(redirectUri: string): string {
  try {
    return new URL(redirectUri).host;
  } catch {
    return "";
  }
}

/**
 * Whether the request names the backend this browser has stored. `unknown` is the honest answer when the runtime did not
 * say which backend it is (an older runtime) or when this browser has no backend stored yet: neither is a mismatch, and
 * the screen handles them differently.
 */
export type ConsentBackend = "match" | "mismatch" | "unknown";

export function consentBackend(runtime: string, storedRuntimeUrl: string): ConsentBackend {
  if (!runtime) return "unknown";
  const claimed = normalizeRuntimeUrl(runtime);
  // A claim that is not a usable backend URL is not a claim we can check, so it is refused.
  if (!claimed) return "mismatch";
  const stored = normalizeRuntimeUrl(storedRuntimeUrl);
  if (!stored) return "unknown";
  return claimed === stored ? "match" : "mismatch";
}

/** What the user is approving, in the order the runtime expects. */
export function approveBody(request: ConsentRequest): Record<string, string> {
  return {
    response_type: request.responseType,
    client_id: request.clientId,
    redirect_uri: request.redirectUri,
    state: request.state,
    scope: request.scope,
    code_challenge: request.codeChallenge,
    code_challenge_method: "S256",
  };
}

/** Deny: straight back to the client with `error=access_denied`, and the runtime never hears about it. */
export function denyUrl(request: ConsentRequest): string {
  const url = new URL(request.redirectUri);
  url.searchParams.set("error", "access_denied");
  url.searchParams.set("state", request.state);
  return url.toString();
}

/** Asks the runtime to mint the authorization code; returns the client redirect to follow. */
export async function approveConsent(runtimeUrl: string, request: ConsentRequest): Promise<string> {
  const origin = normalizeRuntimeUrl(runtimeUrl);
  if (!origin) throw new Error("runtime_url_invalid");
  const token = await runtimeBearer(origin);
  const response = await fetch(`${origin}/oauth/authorize/approve`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    credentials: "omit",
    body: JSON.stringify(approveBody(request)),
  });
  const data = (await response.json().catch(() => ({}))) as { redirect?: string; error?: string };
  if (!response.ok || typeof data.redirect !== "string" || !data.redirect) {
    throw new Error(data.error || "approve_failed");
  }
  return data.redirect;
}
