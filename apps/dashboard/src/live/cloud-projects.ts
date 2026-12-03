import type { CloudProject } from "./types.ts";

export type CloudProjectsState = { projects: CloudProject[]; loaded: boolean; error: string | null };

/** Org Projects keyed by Flarepunk ids. Framework-free; React subscribes to it. */
export type CloudProjectsStore = {
  get(): CloudProjectsState;
  subscribe(listener: () => void): () => void;
  refresh(): Promise<void>;
  byId(id: string): CloudProject | undefined;
};

export function createCloudProjectsStore(fetchProjects: (signal: AbortSignal) => Promise<CloudProject[]>): CloudProjectsStore {
  let state: CloudProjectsState = { projects: [], loaded: false, error: null };
  const listeners = new Set<() => void>();
  let controller: AbortController | null = null;

  function set(next: CloudProjectsState): void {
    state = next;
    for (const listener of [...listeners]) listener();
  }

  return {
    get: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    byId: (id) => state.projects.find((project) => project.id === id),
    async refresh() {
      controller?.abort();
      const mine = new AbortController();
      controller = mine;
      try {
        const projects = await fetchProjects(mine.signal);
        if (controller !== mine) return;
        set({ projects, loaded: true, error: null });
      } catch (error) {
        if (controller !== mine || mine.signal.aborted) return;
        set({ ...state, error: error instanceof Error ? error.message : "request_failed" });
      }
    },
  };
}
