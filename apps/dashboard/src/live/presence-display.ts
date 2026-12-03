import type { PresenceCall } from "./presence.ts";

/** How long the chip stays on screen after the last call ends. */
export const PRESENCE_LINGER_MS = 4_000;
/** The last stretch of the linger, when the chip fades out. */
export const CHIP_FADE_MS = 300;

export type DisplayCall = PresenceCall & { endedAt: number | null };
export type ChipState = "hidden" | "working" | "done" | "leaving";

/** Time from `endedAt` until a call is dropped: the linger, with the fade as its last 300 ms. */
const GONE_AFTER_MS = PRESENCE_LINGER_MS;

/**
 * Folds the live calls into the display list. New calls are added, a call that left the live list (done or expired)
 * is stamped `endedAt` once, and calls ended for the whole linger are dropped.
 */
export function nextDisplay(previous: readonly DisplayCall[], liveCalls: readonly PresenceCall[], now: number): DisplayCall[] {
  const live = new Map(liveCalls.map((call) => [call.call_id, call]));
  const next: DisplayCall[] = liveCalls.map((call) => ({ ...call, endedAt: null }));
  for (const call of previous) {
    if (live.has(call.call_id)) continue;
    const endedAt = call.endedAt ?? now;
    if (now - endedAt >= GONE_AFTER_MS) continue;
    next.push({ ...call, endedAt });
  }
  return next;
}

/** `working` wins while any call is live. After the last one ends: `done`, then `leaving` for CHIP_FADE_MS, then `hidden`. */
export function chipState(display: readonly DisplayCall[], now: number): ChipState {
  if (display.length === 0) return "hidden";
  if (display.some((call) => call.endedAt === null)) return "working";
  const lastEnd = Math.max(...display.map((call) => call.endedAt as number));
  const elapsed = now - lastEnd;
  if (elapsed < PRESENCE_LINGER_MS - CHIP_FADE_MS) return "done";
  if (elapsed < GONE_AFTER_MS) return "leaving";
  return "hidden";
}

/** When the single timer should next fire: the done-to-leaving switch or a drop. Null when nothing is pending. */
export function nextDisplayChange(display: readonly DisplayCall[], now: number): number | null {
  const due: number[] = [];
  const ended = display.filter((call) => call.endedAt !== null).map((call) => call.endedAt as number);
  for (const endedAt of ended) due.push(endedAt + GONE_AFTER_MS);
  if (!display.some((call) => call.endedAt === null) && ended.length > 0) due.push(Math.max(...ended) + PRESENCE_LINGER_MS - CHIP_FADE_MS);
  const future = due.filter((at) => at > now);
  return future.length === 0 ? null : Math.min(...future);
}
