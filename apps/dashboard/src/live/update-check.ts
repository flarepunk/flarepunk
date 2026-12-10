import type { RuntimeHealth } from "../update-state.ts";

export const UPDATE_CHECK_INTERVAL_MS = 5 * 60_000;
/** A focus check runs at most this often; the timer already covers the five-minute cadence. */
export const UPDATE_FOCUS_THROTTLE_MS = 60_000;

type Listener = () => void;
type EventSource = { addEventListener(type: string, listener: Listener): void; removeEventListener(type: string, listener: Listener): void };

export type UpdateCheckOptions = {
  /** Resolves `GET /health` on the user's runtime, or null when there is no runtime or the read failed. */
  fetchHealth: () => Promise<RuntimeHealth | null>;
  onHealth: (health: RuntimeHealth) => void;
  now: () => number;
  doc?: EventSource & { visibilityState: string };
  win?: EventSource;
  setInterval?: (callback: Listener, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
};

export type UpdateCheck = { start: () => void; stop: () => void; check: () => Promise<void> };

/**
 * Reads the runtime's `/health` right away, on tab focus (at most once a minute) and every 5 minutes while visible.
 * Unlike the build check this one never stops: a runtime update can arrive or be withdrawn at any time, and a failed
 * read is just retried on the next tick.
 */
export function createUpdateCheck(options: UpdateCheckOptions): UpdateCheck {
  const doc = options.doc ?? document;
  const win = options.win ?? window;
  const schedule = options.setInterval ?? ((callback, ms) => setInterval(callback, ms));
  const cancel = options.clearInterval ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>));
  let lastAt = Number.NEGATIVE_INFINITY;
  let handle: unknown = null;
  let running = false;
  let inflight = false;

  async function run(): Promise<void> {
    if (!running || inflight) return;
    inflight = true;
    lastAt = options.now();
    try {
      const health = await options.fetchHealth();
      if (running && health) options.onHealth(health);
    } catch {
      // A failed read changes nothing; the next tick tries again.
    } finally {
      inflight = false;
    }
  }

  function onVisibleOrFocus() {
    if (!running || doc.visibilityState !== "visible") return;
    if (options.now() - lastAt < UPDATE_FOCUS_THROTTLE_MS) return;
    void run();
  }

  function onTick() {
    if (doc.visibilityState === "visible") void run();
  }

  function stop() {
    running = false;
    doc.removeEventListener("visibilitychange", onVisibleOrFocus);
    win.removeEventListener("focus", onVisibleOrFocus);
    if (handle !== null) cancel(handle);
    handle = null;
  }

  function start() {
    if (running) return;
    running = true;
    doc.addEventListener("visibilitychange", onVisibleOrFocus);
    win.addEventListener("focus", onVisibleOrFocus);
    handle = schedule(onTick, UPDATE_CHECK_INTERVAL_MS);
    void run();
  }

  return { start, stop, check: run };
}
