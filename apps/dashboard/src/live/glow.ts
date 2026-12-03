import type { PresenceCall } from "./presence.ts";
import type { ActivityChange, CloudProject } from "./types.ts";

export type GlowTargets = {
  /** Cloudflare ids to match against the graph's `Resource.resourceId`. */
  resourceIds: string[];
  /** Preview names to match against preview entries. */
  previewNames: string[];
};

/** True when an in-flight call targets a Project whose `primary_script` is the selected Worker. */
export function touchesWorker(calls: PresenceCall[], projects: CloudProject[], selectedScript: string | null): boolean {
  if (!selectedScript) return false;
  const projectIds = new Set(projects.filter((project) => project.primary_script === selectedScript).map((project) => project.id));
  return calls.some((call) => projectIds.has(call.project_id));
}

/** Maps a `tool.end` event's changes to graph targets: resource change ids go through `cloudflare_id`, preview change ids to names. */
export function glowTargets(changes: ActivityChange[], projects: CloudProject[]): GlowTargets {
  const resourceIds = new Set<string>();
  const previewNames = new Set<string>();
  for (const change of changes) {
    if (change.kind === "resource") {
      for (const project of projects) {
        const resource = project.resources.find((item) => item.id === change.id);
        if (resource?.cloudflare_id) resourceIds.add(resource.cloudflare_id);
      }
    } else if (change.kind === "preview") {
      for (const project of projects) {
        const preview = project.previews.find((item) => item.id === change.id);
        if (preview) previewNames.add(preview.name);
      }
    }
  }
  return { resourceIds: [...resourceIds], previewNames: [...previewNames] };
}

export type MotionClasses = {
  /** Applied to a glowing element while its toast (or the presence chip) is up: fade in, then the hue loop. */
  glowIn: string;
  /** Applied for the 400 ms fade after the toast closes. Empty under reduced motion, so the glow goes at once. */
  glowOut: string;
  /** Applied to the sweep along a binding line; null means the sweep does not run. */
  sweep: string | null;
  /** Applied to the presence dot while a call is in flight. */
  dot: string;
  /** Applied to the presence chip when it appears. */
  chipIn: string;
  /** Applied to the presence chip for its last 300 ms. */
  chipOut: string;
};

/** The glow classes for a phase from `glowPhase`; empty when there is no glow. */
export function glowClass(phase: "in" | "out" | null, motion: MotionClasses): string {
  if (phase === "in") return motion.glowIn;
  if (phase === "out") return motion.glowOut;
  return "";
}

/** CSS class names for styles.css. Reduced motion gets a static outline, no fades, no sweep and a still dot. */
export function motionClasses(prefersReducedMotion: boolean): MotionClasses {
  return prefersReducedMotion
    ? { glowIn: "fp-glow fp-glow-static", glowOut: "", sweep: null, dot: "fp-presence-dot", chipIn: "", chipOut: "" }
    : {
        glowIn: "fp-glow fp-glow-in",
        glowOut: "fp-glow fp-glow-out",
        sweep: "fp-sweep",
        dot: "fp-presence-dot fp-presence-dot-pulse",
        chipIn: "fp-chip-in",
        chipOut: "fp-chip-out",
      };
}
