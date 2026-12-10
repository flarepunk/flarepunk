// Shared fetch seam for the dashboard's connect calls. Every connect request goes through `connectFetch`, which talks to
// the user's runtime with the in-memory bearer. There is no cookie session and no cloud fallback: a browser that has not
// installed a runtime yet has nothing to call, so the request fails before it leaves the page.
//
// Connect paths are native runtime paths (`/connect/<rest>`) — the runtime serves them, the cloud does not. A path that
// is not one is a bug, and is refused here so no dashboard code can reach a removed cloud connect route.
import { readRuntimeUrl, runtimeBearer, runtimeSession, setRuntimeSession } from "../runtime-session.ts";
import { noteRuntimeConflict, writesBlocked } from "../update-state.ts";

/** Fired when the runtime says the session is gone. app.tsx answers it by navigating to /connect. */
export const RECONNECT_EVENT = "fp:reconnect";

/** Every runtime connect route starts with this. */
const CONNECT_PREFIX = "/connect/";

/** The cloud origin without a trailing slash. Only `cloudFetch` uses it. */
function origin(cloudOrigin: string): string {
  return cloudOrigin.replace(/\/$/, "");
}

/** True once the browser knows the user's backend URL. Without one the dashboard can only sign in and provision. */
export function hasRuntime(): boolean {
  return readRuntimeUrl() !== "";
}

/** The user's runtime origin, or "" before one is known. */
export function runtimeOrigin(): string {
  return readRuntimeUrl();
}

/**
 * A connect call. The path is a runtime path (`/connect/<rest>`); the runtime URL and the in-memory bearer are added
 * here. Throws `no_runtime` before any request when no backend is stored, and `connect_path_invalid` for a path that is
 * not a connect route.
 *
 * A 401 that says `reconnect_required` or `unauthorized` clears the in-memory session and fires `RECONNECT_EVENT`, as
 * does a renewal the runtime rejected. The stored runtime URL is kept: the backend is still the user's.
 */
export async function connectFetch(path: string, init: RequestInit = {}): Promise<Response> {
  return runtimeFetch(path, init);
}

/**
 * The one implementation behind `connectFetch`, for callers that can only talk to a runtime: images and downloads, which
 * a plain `<img>` or link cannot authenticate.
 *
 * While an update is pending (update-state.ts) every write is refused here, before it leaves the browser, with a local
 * `update_required`: the runtime would refuse it too, and the user is looking at the modal that explains why.
 */
export async function runtimeFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const runtimeUrl = readRuntimeUrl();
  if (!runtimeUrl) throw new Error("no_runtime");
  if (!path.startsWith(CONNECT_PREFIX)) throw new Error("connect_path_invalid");
  if (method(init) !== "GET" && writesBlocked()) throw new Error("update_required");
  return runtimeCall(`${runtimeUrl}${path}`, init);
}

/**
 * A runtime route that is not a connect route (`/health`, `/update`): the same in-memory bearer, the path as given. The
 * update itself goes through here, so it is not subject to the write block `runtimeFetch` applies.
 */
export async function runtimeRequest(path: string, init: RequestInit = {}): Promise<Response> {
  const runtimeUrl = readRuntimeUrl();
  if (!runtimeUrl) throw new Error("no_runtime");
  return runtimeCall(`${runtimeUrl}${path}`, init);
}

async function runtimeCall(target: string, init: RequestInit): Promise<Response> {
  const signedIn = runtimeSession() !== null;
  let token: string;
  try {
    token = await runtimeBearer(readRuntimeUrl());
  } catch (error) {
    // A renewal the runtime rejected is the same re-sign-in as the 401 below. No session at all (a fresh tab) is not.
    if (signedIn && error instanceof Error && error.message === "reconnect_required") reconnect();
    throw error;
  }
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  const response = await fetch(target, { ...init, credentials: "omit", headers });
  if (response.status === 401 && (await saysReconnect(response))) reconnect();
  if (response.status === 409) await noteConflict(response);
  return response;
}

function method(init: RequestInit): string {
  return (init.method ?? "GET").toUpperCase();
}

/**
 * A call that stays on the cloud in every case: operator data (feedback). It carries no credentials, because the cloud
 * keeps no session for this browser any more.
 */
export async function cloudFetch(cloudOrigin: string, path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${origin(cloudOrigin)}${path}`, { ...init, credentials: "omit" });
}

/** A connect POST: a JSON body through `connectFetch`, the body's `error` thrown when the runtime refuses it. */
export async function connectPost<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const response = await connectFetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error || "request_failed");
  return data;
}

/** A 409 whose body names a contract problem flips the dashboard into the matching update state. */
async function noteConflict(response: Response): Promise<void> {
  const data = (await response.clone().json().catch(() => ({}))) as { error?: string };
  if (data.error) noteRuntimeConflict(data.error);
}

async function saysReconnect(response: Response): Promise<boolean> {
  const data = (await response.clone().json().catch(() => ({}))) as { error?: string };
  return data.error === "reconnect_required" || data.error === "unauthorized";
}

function reconnect(): void {
  setRuntimeSession(null);
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
  window.dispatchEvent(new Event(RECONNECT_EVENT));
}
