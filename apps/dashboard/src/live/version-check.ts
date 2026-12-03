export const VERSION_THROTTLE_MS = 5 * 60_000;
export const VERSION_INTERVAL_MS = 30 * 60_000;

type Listener = () => void;
type EventSource = { addEventListener(type: string, listener: Listener): void; removeEventListener(type: string, listener: Listener): void };

export type VersionCheckOptions = {
  /** Resolves the deployed build id, or null when the request failed or the body was not a version document. */
  fetchVersion: () => Promise<string | null>;
  now: () => number;
  /** The build id this bundle was built with. */
  current: string;
  onStale: () => void;
  doc?: EventSource & { visibilityState: string };
  win?: EventSource;
  setInterval?: (callback: Listener, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
};

export type VersionCheck = { start: () => void; stop: () => void; check: () => Promise<void> };

export async function fetchBuildVersion(): Promise<string | null> {
  try {
    const response = await fetch("/version.json", { cache: "no-store" });
    if (!response.ok) return null;
    const data = (await response.json()) as { build?: unknown };
    return typeof data.build === "string" && data.build ? data.build : null;
  } catch {
    return null;
  }
}

/**
 * Checks for a newer deploy on tab focus (at most every 5 min) and every 30 min while visible.
 * A different build id calls `onStale` once and stops all checking. Errors are ignored, never retried.
 */
export function createVersionCheck(options: VersionCheckOptions): VersionCheck {
  const doc = options.doc ?? document;
  const win = options.win ?? window;
  const schedule = options.setInterval ?? ((callback, ms) => setInterval(callback, ms));
  const cancel = options.clearInterval ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>));
  let lastAt = Number.NEGATIVE_INFINITY;
  let handle: unknown = null;
  let done = false;
  let inflight = false;

  async function run(): Promise<void> {
    if (done || inflight) return;
    inflight = true;
    lastAt = options.now();
    try {
      const build = await options.fetchVersion();
      if (done || !build || build === options.current) return;
      done = true;
      stop();
      options.onStale();
    } catch {
      // A failed check is not stale. The next focus or timer tick tries again.
    } finally {
      inflight = false;
    }
  }

  function onVisibleOrFocus() {
    if (done || doc.visibilityState !== "visible") return;
    if (options.now() - lastAt < VERSION_THROTTLE_MS) return;
    void run();
  }

  function onTick() {
    if (doc.visibilityState === "visible") void run();
  }

  function stop() {
    doc.removeEventListener("visibilitychange", onVisibleOrFocus);
    win.removeEventListener("focus", onVisibleOrFocus);
    if (handle !== null) cancel(handle);
    handle = null;
  }

  function start() {
    if (done || handle !== null) return;
    lastAt = options.now();
    doc.addEventListener("visibilitychange", onVisibleOrFocus);
    win.addEventListener("focus", onVisibleOrFocus);
    handle = schedule(onTick, VERSION_INTERVAL_MS);
  }

  return { start, stop, check: run };
}
