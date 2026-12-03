import type { CloudProject } from "./live/types.ts";

const ICON_LIMIT = 40;

/**
 * Which project was open and which Worker each project last showed. Kept in memory only: the dashboard stores nothing in
 * browser storage. After a reload the cloud session's selected Worker says which project to reopen (see `memoryFromSession`).
 */
export type ProjectMemory = { id: string; workers: Record<string, string>; icons: Record<string, string> };

export function emptyMemory(): ProjectMemory {
  return { id: "", workers: {}, icons: {} };
}

/** Hosted Projects as switcher options. A hosted Project has at most one primary Worker. */
export function cloudProjectOptions(projects: readonly Pick<CloudProject, "id" | "name" | "primary_script">[]): { id: string; name: string; workers: string[] }[] {
  return projects.map((project) => ({ id: project.id, name: project.name, workers: project.primary_script ? [project.primary_script] : [] }));
}

/** Reopens the project whose primary Worker is the one the cloud session still has selected; otherwise keeps `current`. */
export function memoryFromSession(current: ProjectMemory, projects: readonly { id: string; workers: string[] }[], sessionScript: string | null | undefined): ProjectMemory {
  if (current.id || !sessionScript) return current;
  const match = projects.find((project) => project.workers.includes(sessionScript));
  if (!match) return current;
  return { id: match.id, workers: { ...current.workers, [match.id]: sessionScript }, icons: current.icons };
}

export function workerFor(project: { id: string; workers: string[] }, remembered: Record<string, string>): string | null {
  const last = remembered[project.id];
  if (last && project.workers.includes(last)) return last;
  return project.workers[0] ?? null;
}

export type ResumeTarget =
  | { kind: "worker"; projectId: string; scriptName: string }
  | { kind: "assign"; projectId: string }
  // The project still lists a primary Worker that is gone from the Cloudflare account.
  | { kind: "missing"; projectId: string; scriptName: string }
  | { kind: "picker" };

/** True when the cloud rejected a Worker select because the script no longer exists. */
export function isWorkerMissing(reason: unknown): boolean {
  return reason instanceof Error && reason.message === "worker_not_found";
}

export function resumeTarget(
  projects: { id: string; workers: string[] }[],
  memory: ProjectMemory,
  available?: readonly string[] | null,
): ResumeTarget {
  const lastProject = memory.id ? projects.find((item) => item.id === memory.id) : undefined;
  const lastWorker = lastProject ? workerFor(lastProject, memory.workers) : null;
  if (lastProject && lastWorker) {
    // Keep the selected project even when its Worker is gone; the caller asks for a replacement.
    if (workerAvailable(lastWorker, available)) return { kind: "worker", projectId: lastProject.id, scriptName: lastWorker };
    return { kind: "missing", projectId: lastProject.id, scriptName: lastWorker };
  }
  const first = projects[0];
  if (!first) return { kind: "picker" };
  const worker = workerFor(first, memory.workers);
  if (worker && workerAvailable(worker, available)) {
    return { kind: "worker", projectId: first.id, scriptName: worker };
  }
  if (worker) return { kind: "missing", projectId: first.id, scriptName: worker };
  return { kind: "assign", projectId: first.id };
}

function workerAvailable(name: string, available?: readonly string[] | null): boolean {
  if (!available) return true;
  return available.includes(name);
}

export function iconSrc(origin: string | undefined, script: string | null | undefined): string | undefined {
  if (!origin || !script) return undefined;
  return `${origin.replace(/\/$/, "")}/connect/v1/icon?script=${encodeURIComponent(script)}`;
}

export function rememberIcon(memory: ProjectMemory, projectId: string, script: string): ProjectMemory {
  if (!projectId || !script || memory.icons[projectId] === script) return memory;
  const icons = { ...memory.icons };
  if (!(projectId in icons) && Object.keys(icons).length >= ICON_LIMIT) {
    const first = Object.keys(icons)[0];
    if (first) delete icons[first];
  }
  icons[projectId] = script;
  return { ...memory, icons };
}

