import type { ActivityFeed } from "./activity-stream.ts";

export const RETRY_THROTTLE_MS = 60_000;

export type RetryDocument = {
  visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
};

export type RetryWindow = {
  addEventListener(type: "focus", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { origin: string; data: unknown }) => void): void;
  removeEventListener(type: "focus", listener: () => void): void;
  removeEventListener(type: "message", listener: (event: { origin: string; data: unknown }) => void): void;
};

export type RetryTriggerOptions = {
  feed: Pick<ActivityFeed, "retry" | "status"> & { kick(): void };
  document: RetryDocument;
  window: RetryWindow;
  now: () => number;
  /** True for a successful OAuth popup message from this origin. */
  isOAuthSuccess: (event: { origin: string; data: unknown }) => boolean;
};

/**
 * Retries a feed stopped by a 401 when the tab regains focus (at most once per 60 s) and and
 * calls `kick()` when the OAuth popup reports success. There is no timer, so no retry loop is possible.
 */
export function bindRetryTriggers(options: RetryTriggerOptions): () => void {
  let lastAttempt = Number.NEGATIVE_INFINITY;
  function attempt(): void {
    if (options.feed.status !== "stopped-unauthorized") return;
    const at = options.now();
    if (at - lastAttempt < RETRY_THROTTLE_MS) return;
    lastAttempt = at;
    options.feed.retry();
  }
  const onVisibility = () => {
    if (options.document.visibilityState === "visible") attempt();
  };
  const onFocus = () => attempt();
  const onMessage = (event: { origin: string; data: unknown }) => {
    if (options.isOAuthSuccess(event)) options.feed.kick();
  };
  options.document.addEventListener("visibilitychange", onVisibility);
  options.window.addEventListener("focus", onFocus);
  options.window.addEventListener("message", onMessage);
  return () => {
    options.document.removeEventListener("visibilitychange", onVisibility);
    options.window.removeEventListener("focus", onFocus);
    options.window.removeEventListener("message", onMessage);
  };
}
