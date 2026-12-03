import type { StreamBatchKind } from "./activity-stream.ts";
import type { ActivityEvent } from "./types.ts";

export const MAX_TOASTS = 3;
export const MERGE_WINDOW_MS = 10_000;
/** How long a toast stays on screen. Kumo pauses the timer while the pointer is over the stack. */
export const TOAST_MS = 15_000;
export const BATCH_COLLAPSE_OVER = 3;

export type Toast = {
  id: string;
  variant: "info" | "error";
  /** Plain text. Render as text, never as HTML. */
  text: string;
  actor: string;
  tool: string | null;
  projectId: string | null;
  count: number;
  at: number;
  /** Seqs of the events this toast covers. Empty for the away toast. */
  seqs: number[];
};

export type ToastInput = {
  kind: StreamBatchKind;
  events: readonly ActivityEvent[];
  hidden: boolean;
  /** Pending count of agent changes that arrived while the tab was hidden. */
  awayCount: number;
  /** Toasts currently on screen, newest first. */
  recent: readonly Toast[];
  now: number;
};

export type ToastPlan = {
  /** The full list to show, newest first, at most 3. Same ids as `recent` mean "update in place". */
  visible: Toast[];
  awayCount: number;
};

/** Agent `tool.end` with changes, or any agent `tool.error`. Reads and non-agent rows never toast. */
export function isToastable(event: ActivityEvent): boolean {
  if (event.actor_kind !== "agent") return false;
  return event.event === "tool.error" || (event.event === "tool.end" && event.changes.length > 0);
}

function actorOf(event: ActivityEvent): string {
  return event.actor_label?.trim() || "Agent";
}

/** True when `next` folds more events into `previous`, so its auto-close timer must restart. */
export function isMerge(previous: Pick<Toast, "count">, next: Pick<Toast, "count">): boolean {
  return next.count > previous.count;
}

function sameGroup(a: Toast, b: Toast): boolean {
  return a.variant === b.variant && a.actor === b.actor && a.tool === b.tool && a.projectId === b.projectId;
}

function groupText(toast: Toast): string {
  return `${toast.actor}: ${toast.count} ${toast.variant === "error" ? "errors" : "changes"}`;
}

function awayToast(count: number, now: number): Toast {
  return {
    id: "away",
    variant: "info",
    text: `${count} agent ${count === 1 ? "change" : "changes"} while you were away`,
    actor: "",
    tool: null,
    projectId: null,
    count,
    at: now,
    seqs: [],
  };
}

/** Call when the tab becomes visible: shows the "while you were away" toast even if the next poll is empty. */
export function planReturn(input: { awayCount: number; recent: readonly Toast[]; now: number }): ToastPlan {
  if (input.awayCount === 0) return { visible: [...input.recent], awayCount: 0 };
  return { visible: [awayToast(input.awayCount, input.now), ...input.recent].slice(0, MAX_TOASTS), awayCount: 0 };
}

export function planToasts(input: ToastInput): ToastPlan {
  const live = input.kind === "live";
  const qualifying = live ? input.events.filter(isToastable) : [];
  if (live && input.hidden) {
    return { visible: [...input.recent], awayCount: input.awayCount + qualifying.length };
  }

  let list = [...input.recent];
  let awayCount = input.awayCount;
  const added: Toast[] = [];
  if (live && awayCount > 0) {
    added.push(awayToast(awayCount, input.now));
    awayCount = 0;
  }

  if (qualifying.length > BATCH_COLLAPSE_OVER) {
    const last = qualifying[qualifying.length - 1]!;
    added.push({
      id: `batch-${last.seq}`,
      variant: qualifying.some((event) => event.event === "tool.error") ? "error" : "info",
      text: `${qualifying.length} agent changes`,
      actor: "",
      tool: null,
      projectId: null,
      count: qualifying.length,
      at: input.now,
      seqs: qualifying.map((event) => event.seq),
    });
  } else {
    for (const event of qualifying) {
      const toast: Toast = {
        id: `event-${event.seq}`,
        variant: event.event === "tool.error" ? "error" : "info",
        text: `${actorOf(event)}: ${event.summary}`,
        actor: actorOf(event),
        tool: event.tool,
        projectId: event.project?.id ?? null,
        count: 1,
        at: input.now,
        seqs: [event.seq],
      };
      const pool = [...added, ...list];
      const match = pool.find((existing) => existing.actor !== "" && sameGroup(existing, toast) && input.now - existing.at <= MERGE_WINDOW_MS);
      if (!match) {
        added.push(toast);
        continue;
      }
      const merged: Toast = { ...match, count: match.count + 1, at: input.now, seqs: [...match.seqs, event.seq] };
      merged.text = groupText(merged);
      const addedAt = added.indexOf(match);
      if (addedAt >= 0) added[addedAt] = merged;
      else {
        list = list.filter((existing) => existing !== match);
        added.push(merged);
      }
    }
  }

  const visible = [...added.reverse(), ...list].slice(0, MAX_TOASTS);
  return { visible, awayCount };
}

/** Order to call `manager.add` in: oldest first, so Kumo's stack puts the newest toast frontmost. */
export function toastAddOrder(visible: readonly Toast[]): Toast[] {
  return [...visible].reverse();
}

export type ToastUpdateOptions = { title: string; variant: "error" | "default"; timeout?: number };

/** Updates a toast in place. A merge also restarts the timer: Kumo keeps the old one unless `timeout` is passed again. */
export function updateToast(manager: { update: (id: string, options: ToastUpdateOptions) => void }, previous: Toast | undefined, toast: Toast): void {
  const options: ToastUpdateOptions = { title: toast.text, variant: toast.variant === "error" ? "error" : "default" };
  manager.update(toast.id, previous && isMerge(previous, toast) ? { ...options, timeout: TOAST_MS } : options);
}
