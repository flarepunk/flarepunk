// Update & reload: ask the runtime to install the newest release (`POST /update`), wait for `GET /health` to report the
// new version, then reload the page. The runtime keeps the old version when anything fails, so a failure is a warning,
// never a broken install. Unsaved form state is stashed right before the reload and restored by the forms themselves.
import { stashRegisteredForms } from "./form-stash.ts";
import { readRuntimeUrl } from "./runtime-session.ts";
import { runtimeRequest } from "./service-apis/transport.ts";
import type { RuntimeHealth } from "./update-state.ts";

export const UPDATE_POLL_INTERVAL_MS = 2_000;
export const UPDATE_POLL_TIMEOUT_MS = 60_000;

/** `GET /health` on the user's runtime; null when no runtime URL is stored or the read failed. */
export async function fetchRuntimeHealth(): Promise<RuntimeHealth | null> {
  const runtimeUrl = readRuntimeUrl();
  if (!runtimeUrl) return null;
  try {
    const response = await fetch(`${runtimeUrl}/health`, { cache: "no-store" });
    if (!response.ok) return null;
    const data = (await response.json()) as Partial<RuntimeHealth>;
    return typeof data.version === "string" ? (data as RuntimeHealth) : null;
  } catch {
    return null;
  }
}

/** `POST /update`: the runtime installs the newest verified release. Throws the runtime's error code. */
export async function postRuntimeUpdate(): Promise<{ updated: boolean; version: string }> {
  const response = await runtimeRequest("/update", { method: "POST" });
  const data = (await response.json().catch(() => ({}))) as { updated?: boolean; version?: string; error?: string };
  if (!response.ok) throw new Error(data.error || "update_failed");
  return { updated: data.updated === true, version: typeof data.version === "string" ? data.version : "" };
}

export type UpdateFlowDeps = {
  /** The runtime version this page is talking to now. */
  before: string;
  postUpdate?: () => Promise<{ updated: boolean; version: string }>;
  fetchHealth?: () => Promise<RuntimeHealth | null>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  stash?: () => void;
  reload?: () => void;
};

/** `reloaded` never comes back to a live page: the reload replaces it. */
export type UpdateOutcome = { status: "reloaded" } | { status: "failed"; code: string };

/**
 * Runs the update. A release the runtime reports as already installed (`updated: false`) still reloads: this page is
 * then the older half of the pair, and reloading is what fixes it.
 */
export async function updateAndReload(deps: UpdateFlowDeps): Promise<UpdateOutcome> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const fetchHealth = deps.fetchHealth ?? fetchRuntimeHealth;
  const postUpdate = deps.postUpdate ?? postRuntimeUpdate;
  const stash = deps.stash ?? stashRegisteredForms;
  const reload = deps.reload ?? (() => window.location.reload());

  try {
    const result = await postUpdate();
    if (result.updated) {
      const deadline = now() + UPDATE_POLL_TIMEOUT_MS;
      let changed = false;
      while (now() < deadline) {
        await sleep(UPDATE_POLL_INTERVAL_MS);
        const health = await fetchHealth();
        if (health && health.version && health.version !== deps.before) {
          changed = true;
          break;
        }
      }
      if (!changed) return { status: "failed", code: "update_timeout" };
    }
  } catch (error) {
    return { status: "failed", code: error instanceof Error ? error.message : "update_failed" };
  }
  stash();
  reload();
  return { status: "reloaded" };
}
