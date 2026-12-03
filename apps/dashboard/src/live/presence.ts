/** One in-flight write tool call, as sent by the `tool.start` and `presence` frames. Labels are plain strings. */
export type PresenceCall = {
  call_id: string;
  tool: string;
  actor_label: string | null;
  project_id: string;
  at: string;
};

export type PresenceFrame =
  | { type: "presence"; calls: PresenceCall[] }
  | { type: "tool.start"; call_id: string; tool: string; actor_label: string | null; project_id: string; at: string }
  | { type: "tool.done"; call_id: string };

export const PRESENCE_TTL_MS = 120_000;

function expiresAt(call: PresenceCall, now: number): number {
  const at = Date.parse(call.at);
  return (Number.isNaN(at) ? now : at) + PRESENCE_TTL_MS;
}

/** Drops calls whose `at` is 120 s or more in the past. */
export function pruneExpired(calls: PresenceCall[], now: number): PresenceCall[] {
  return calls.filter((call) => expiresAt(call, now) > now);
}

/** `presence` replaces everything, `tool.start` adds (or refreshes) a call, `tool.done` removes it. Expired calls are dropped. */
export function reducePresence(calls: PresenceCall[], frame: PresenceFrame, now: number): PresenceCall[] {
  let next: PresenceCall[];
  if (frame.type === "presence") next = [...frame.calls];
  else if (frame.type === "tool.done") next = calls.filter((call) => call.call_id !== frame.call_id);
  else {
    const { call_id, tool, actor_label, project_id, at } = frame;
    next = [...calls.filter((call) => call.call_id !== call_id), { call_id, tool, actor_label, project_id, at }];
  }
  return pruneExpired(next, now);
}

/** The epoch ms when the earliest call expires, or null when there are none. */
export function nextExpiry(calls: PresenceCall[], now: number): number | null {
  if (calls.length === 0) return null;
  return Math.min(...calls.map((call) => expiresAt(call, now)));
}
