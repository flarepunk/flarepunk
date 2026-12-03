import { glowTargets, type GlowTargets } from "./glow.ts";
import { TOAST_MS } from "./toast-policy.ts";
import type { ActivityEvent, CloudProject } from "./types.ts";
import type { Toast } from "./toast-policy.ts";

export const GLOW_FADE_OUT_MS = 400;
/** Safety net: a glow never outlives its toast by more than this, even if the close callback is lost. */
export const GLOW_MAX_MS = TOAST_MS + 5_000;

export type GlowEntry = {
  /** The toast id. */
  key: string;
  resourceIds: string[];
  previewNames: string[];
  phase: "in" | "out";
  since: number;
};

export type GlowQuery = { resourceId: string } | { previewName: string };

function union(a: string[], b: string[]): string[] {
  return [...new Set([...a, ...b])];
}

/** Adds an entry, or merges the targets into the existing one and sets it back to `in`. */
export function openGlow(entries: readonly GlowEntry[], key: string, targets: GlowTargets, now: number): GlowEntry[] {
  const existing = entries.find((entry) => entry.key === key);
  if (!existing) return [...entries, { key, resourceIds: [...targets.resourceIds], previewNames: [...targets.previewNames], phase: "in", since: now }];
  return entries.map((entry) =>
    entry === existing
      ? { ...entry, resourceIds: union(entry.resourceIds, targets.resourceIds), previewNames: union(entry.previewNames, targets.previewNames), phase: "in", since: now }
      : entry,
  );
}

/** Starts the fade-out of an entry. Unknown keys and entries already fading are left alone. */
export function closeGlow(entries: readonly GlowEntry[], key: string, now: number): GlowEntry[] {
  return entries.map((entry) => (entry.key === key && entry.phase === "in" ? { ...entry, phase: "out", since: now } : entry));
}

/** Removes entries that finished fading, and any entry older than GLOW_MAX_MS. */
export function dropFaded(entries: readonly GlowEntry[], now: number): GlowEntry[] {
  return entries.filter((entry) => {
    const age = now - entry.since;
    return entry.phase === "out" ? age < GLOW_FADE_OUT_MS : age < GLOW_MAX_MS;
  });
}

/** The phase to draw for a target. `in` wins when several entries cover it. */
export function glowPhase(entries: readonly GlowEntry[], query: GlowQuery): "in" | "out" | null {
  let found: "in" | "out" | null = null;
  for (const entry of entries) {
    const hit = "resourceId" in query ? entry.resourceIds.includes(query.resourceId) : entry.previewNames.includes(query.previewName);
    if (!hit) continue;
    if (entry.phase === "in") return "in";
    found = "out";
  }
  return found;
}

/** The next time `dropFaded` has something to remove, or null when the list is empty. */
export function nextGlowDrop(entries: readonly GlowEntry[]): number | null {
  if (entries.length === 0) return null;
  return Math.min(...entries.map((entry) => entry.since + (entry.phase === "out" ? GLOW_FADE_OUT_MS : GLOW_MAX_MS)));
}

export type ToastGlowChange = {
  /** Toasts just added or updated by this batch. */
  shown: readonly Toast[];
  /** Ids of toasts that closed (dismissed, timed out or displaced). */
  closedIds: readonly string[];
  /** The batch's events. Pass none for batches that must not glow (hidden tab, non-live). */
  events: readonly ActivityEvent[];
  projects: CloudProject[];
  now: number;
};

/**
 * Glow entries after a toast change. Each shown toast opens a glow from the `tool.end` events whose seq it covers;
 * each closed toast starts its fade. A toast whose events have no targets opens nothing.
 */
export function glowForToasts(entries: readonly GlowEntry[], change: ToastGlowChange): GlowEntry[] {
  let next = [...entries];
  for (const toast of change.shown) {
    const resourceIds = new Set<string>();
    const previewNames = new Set<string>();
    for (const event of change.events) {
      if (event.event !== "tool.end" || event.changes.length === 0 || !toast.seqs.includes(event.seq)) continue;
      const found = glowTargets(event.changes, change.projects);
      found.resourceIds.forEach((id) => resourceIds.add(id));
      found.previewNames.forEach((name) => previewNames.add(name));
    }
    if (resourceIds.size === 0 && previewNames.size === 0) continue;
    next = openGlow(next, toast.id, { resourceIds: [...resourceIds], previewNames: [...previewNames] }, change.now);
  }
  for (const id of change.closedIds) next = closeGlow(next, id, change.now);
  return next;
}
