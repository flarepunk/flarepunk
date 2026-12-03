import type { ActivityEvent, StoreKey } from "./types.ts";

export const ALL_STORE_KEYS: readonly StoreKey[] = ["cloudProjects", "previewList", "graph"];
export const REQUEST_ID_MEMORY = 50;
export const INVALIDATE_DEBOUNCE_MS = 500;

export type DispatchContext = {
  /** `connection.scriptName`, the Worker whose graph and preview picker are on screen. */
  selectedScript: string | null;
  /** The loaded graph of the selected Worker is built from its newest preview, so a preview change can change it. */
  selectedPreviewOnly: boolean;
};

/** Stores to refetch for one event (spec "Invalidate by event"). Reads and changeless errors give an empty set. */
export function storeKeysFor(event: ActivityEvent, context: DispatchContext): Set<StoreKey> {
  const keys = new Set<StoreKey>();
  for (const change of event.changes) {
    if (change.kind === "project" && (change.op === "create" || change.op === "repoint")) keys.add("cloudProjects");
    else if (change.kind === "resource" && (change.op === "create" || change.op === "attach" || change.op === "detach")) keys.add("cloudProjects");
    else if (change.kind === "preview" && (change.op === "create" || change.op === "update" || change.op === "delete")) {
      keys.add("cloudProjects");
      const script = event.project?.primary_script ?? null;
      if (script !== null && script === context.selectedScript) {
        keys.add("previewList");
        if (context.selectedPreviewOnly) keys.add("graph");
      }
    }
  }
  return keys;
}

/** Remembers the request ids of this tab's own dashboard writes. Agent events are never suppressed. */
export type RequestIdFilter = {
  remember(id: string): void;
  suppresses(event: ActivityEvent): boolean;
};

export function createRequestIdFilter(limit = REQUEST_ID_MEMORY): RequestIdFilter {
  const ids: string[] = [];
  return {
    remember(id) {
      const at = ids.indexOf(id);
      if (at >= 0) ids.splice(at, 1);
      ids.push(id);
      if (ids.length > limit) ids.shift();
    },
    suppresses(event) {
      return event.actor_kind !== "agent" && typeof event.request_id === "string" && ids.includes(event.request_id);
    },
  };
}

/** Folds one batch into the set of stores to refetch, once each. */
export function foldBatch(events: readonly ActivityEvent[], context: DispatchContext, filter?: RequestIdFilter): Set<StoreKey> {
  const keys = new Set<StoreKey>();
  for (const event of events) {
    if (filter?.suppresses(event)) continue;
    for (const key of storeKeysFor(event, context)) keys.add(key);
  }
  return keys;
}

export type InvalidatorOptions = {
  run: (keys: Set<StoreKey>) => void;
  setTimeout: (callback: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  delayMs?: number;
};

/** Collects keys for `delayMs` after the first request, then runs once with their union. */
export function createInvalidator(options: InvalidatorOptions): { request(keys: Iterable<StoreKey>): void; cancel(): void } {
  let pending = new Set<StoreKey>();
  let timer: unknown = null;
  return {
    request(keys) {
      for (const key of keys) pending.add(key);
      if (pending.size === 0 || timer !== null) return;
      timer = options.setTimeout(() => {
        timer = null;
        const keys = pending;
        pending = new Set();
        options.run(keys);
      }, options.delayMs ?? INVALIDATE_DEBOUNCE_MS);
    },
    cancel() {
      if (timer !== null) options.clearTimeout(timer);
      timer = null;
      pending = new Set();
    },
  };
}
