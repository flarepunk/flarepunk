/**
 * The browser half of the public-client sign-in: PKCE, the pending sign-in, the remembered backend URL and the runtime
 * bearer.
 *
 * Storage (scripts/boundary-rules.mjs): sessionStorage holds only `fp-oauth-pending` (the verifier and state of a
 * sign-in in flight), localStorage holds only `fp-runtime-url` (the user's backend, which is public anyway). The
 * runtime bearer is a module variable: it never reaches storage, a URL or the console, so closing the tab ends it.
 * Remembering the device is what survives a reload instead: a non-extractable key pair in IndexedDB (device-key.ts),
 * never a bearer.
 */
import { deviceSession } from "./device-key.ts";
import { forgetScreenshots } from "./screenshot-memory.ts";

const AUTHORIZE_URL = "https://dash.cloudflare.com/oauth2/auth";
/** Renew this long before the bearer expires, so a slow request never races the deadline. */
const RENEW_MARGIN_MS = 60_000;

export type PendingSignIn = { verifier: string; state: string; returnTo?: string };
/** What a callback takes out of `fp-oauth-pending`: the PKCE verifier and the path to come back to, if any. */
export type ConsumedSignIn = { verifier: string; returnTo: string };
export type RuntimeSession = { token: string; expiresAt: string; subject?: string };

export function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

/** RFC 7636 verifier: 43 base64url characters from 32 random bytes. */
export function createVerifier(bytes: Uint8Array = randomBytes(32)): string {
  return base64Url(bytes);
}

export function createState(bytes: Uint8Array = randomBytes(16)): string {
  return base64Url(bytes);
}

/** S256: base64url(sha256(verifier)). */
export async function codeChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

export function authorizeUrl(input: {
  clientId: string;
  redirectUri: string;
  scopes: string;
  state: string;
  challenge: string;
}): string {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("scope", input.scopes);
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

/** Starts a sign-in: keeps the verifier and state, and returns the Cloudflare URL to visit. */
export async function beginSignIn(config: {
  oauthClientId: string;
  oauthScopes: string;
  oauthRedirectUri: string;
}): Promise<string> {
  const verifier = createVerifier();
  const state = createState();
  const challenge = await codeChallenge(verifier);
  // A screen that sent the user here (the consent screen) has already recorded where to come back to.
  savePendingSignIn({ verifier, state, returnTo: storedReturnTo() });
  return authorizeUrl({
    clientId: config.oauthClientId,
    redirectUri: config.oauthRedirectUri,
    scopes: config.oauthScopes,
    state,
    challenge,
  });
}

/** A same-origin path to return to after sign-in; "" for anything else, so a link cannot send the browser elsewhere. */
export function safeReturnTo(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//")) return "";
  return value;
}

/**
 * Records the path to come back to after signing in, before the sign-in starts. It reuses the pending sign-in entry
 * (the only sessionStorage key the dashboard may write) and is replaced by `savePendingSignIn` when the sign-in begins.
 */
export function rememberReturnTo(path: string): void {
  const returnTo = safeReturnTo(path);
  if (!returnTo) return;
  try {
    sessionStorage.setItem("fp-oauth-pending", JSON.stringify({ verifier: "", state: "", returnTo }));
  } catch {
    /* storage blocked: the screen that asked for the return trip asks for its link again */
  }
}

function storedReturnTo(): string {
  try {
    const raw = sessionStorage.getItem("fp-oauth-pending");
    if (!raw) return "";
    return safeReturnTo((JSON.parse(raw) as Partial<PendingSignIn>).returnTo);
  } catch {
    return "";
  }
}

export function savePendingSignIn(pending: PendingSignIn): void {
  const returnTo = safeReturnTo(pending.returnTo);
  const entry = returnTo
    ? { verifier: pending.verifier, state: pending.state, returnTo }
    : { verifier: pending.verifier, state: pending.state };
  try {
    sessionStorage.setItem("fp-oauth-pending", JSON.stringify(entry));
  } catch {
    /* storage blocked: /callback then reports invalid_state and asks for another sign-in */
  }
}

export function clearPendingSignIn(): void {
  try {
    sessionStorage.removeItem("fp-oauth-pending");
  } catch {
    /* nothing to clear */
  }
}

/**
 * Reads the pending sign-in and clears it whatever the outcome, so a replayed callback finds nothing.
 * A state that does not match the one we stored is rejected.
 */
export function consumePendingSignIn(state: string | null): ConsumedSignIn {
  let raw: string | null = null;
  try {
    raw = sessionStorage.getItem("fp-oauth-pending");
  } catch {
    raw = null;
  }
  clearPendingSignIn();
  if (!raw || !state) throw new Error("invalid_state");
  let pending: Partial<PendingSignIn>;
  try {
    pending = JSON.parse(raw) as Partial<PendingSignIn>;
  } catch {
    throw new Error("invalid_state");
  }
  if (pending.state !== state || typeof pending.verifier !== "string" || !pending.verifier) throw new Error("invalid_state");
  return { verifier: pending.verifier, returnTo: safeReturnTo(pending.returnTo) };
}

/** https anywhere, http only on localhost (the dev server). Anything else is not a backend URL. */
export function normalizeRuntimeUrl(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    const url = new URL(trimmed);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return "";
    return url.origin;
  } catch {
    return "";
  }
}

export function readRuntimeUrl(): string {
  try {
    return normalizeRuntimeUrl(localStorage.getItem("fp-runtime-url") ?? "");
  } catch {
    return "";
  }
}

/** Remembers the backend URL. Returns the normalized form; throws when it is not a usable URL. */
export function saveRuntimeUrl(url: string): string {
  const normalized = normalizeRuntimeUrl(url);
  if (!normalized) throw new Error("runtime_url_invalid");
  try {
    localStorage.setItem("fp-runtime-url", normalized);
  } catch {
    /* storage blocked: the next sign-in asks for the URL again */
  }
  return normalized;
}

export function clearRuntimeUrl(): void {
  try {
    localStorage.removeItem("fp-runtime-url");
  } catch {
    /* nothing to clear */
  }
}

let session: RuntimeSession | null = null;
let renewal: Promise<RuntimeSession> | null = null;

export function runtimeSession(): RuntimeSession | null {
  return session;
}

export function setRuntimeSession(next: RuntimeSession | null): void {
  session = next;
  // Signed out: the remembered hero frames belong to that session.
  if (!next) forgetScreenshots();
}

/**
 * Returning sign-in: the runtime exchanges the code as the public client and returns a bearer, which is kept in
 * memory only.
 */
export async function exchangeOnRuntime(
  runtimeUrl: string,
  body: { code: string; codeVerifier: string; redirectUri: string },
): Promise<RuntimeSession> {
  const origin = normalizeRuntimeUrl(runtimeUrl);
  if (!origin) throw new Error("runtime_url_invalid");
  const response = await fetch(`${origin}/auth/exchange`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => {
    throw new Error("runtime_unreachable");
  });
  const data = (await response.json().catch(() => ({}))) as Partial<RuntimeSession> & { error?: string };
  if (!response.ok || !data.token || !data.expiresAt) throw new Error(data.error || "auth_exchange_failed");
  const next: RuntimeSession = { token: data.token, expiresAt: data.expiresAt, subject: data.subject };
  session = next;
  return next;
}

/** The bearer for a runtime call, renewed silently (one renewal at a time) when it is close to expiring. */
export async function runtimeBearer(runtimeUrl: string, now: number = Date.now()): Promise<string> {
  if (session && !expiresSoon(session.expiresAt, now)) return session.token;
  renewal ??= renew(runtimeUrl).finally(() => {
    renewal = null;
  });
  return (await renewal).token;
}

/**
 * One bearer, from whichever half still holds it. A tab with a session renews it against the runtime; a tab without one
 * (a reload, a new tab, a reopened browser) signs a challenge with the remembered device instead, so no Cloudflare round
 * trip is needed. Every caller shares the one in-flight promise, so parallel calls ask for a single challenge.
 */
async function renew(runtimeUrl: string): Promise<RuntimeSession> {
  const origin = normalizeRuntimeUrl(runtimeUrl);
  if (!origin) throw new Error("runtime_url_invalid");
  const current = session;
  if (!current) {
    // The private key never leaves the browser, so this is silent; null means "sign in again", not "something broke".
    const restored = await deviceSession(origin);
    if (!restored) throw new Error("reconnect_required");
    session = restored;
    return restored;
  }
  const response = await fetch(`${origin}/auth/renew`, {
    method: "POST",
    headers: { authorization: `Bearer ${current.token}` },
  }).catch(() => {
    throw new Error("runtime_unreachable");
  });
  const data = (await response.json().catch(() => ({}))) as Partial<RuntimeSession> & { error?: string };
  if (response.status === 401 || data.error === "reconnect_required") {
    session = null;
    throw new Error("reconnect_required");
  }
  if (!response.ok || !data.token || !data.expiresAt) throw new Error("runtime_unreachable");
  const next: RuntimeSession = { token: data.token, expiresAt: data.expiresAt, subject: current.subject };
  session = next;
  return next;
}

function expiresSoon(at: string, now: number): boolean {
  const time = Date.parse(at);
  return Number.isNaN(time) || time - RENEW_MARGIN_MS <= now;
}
