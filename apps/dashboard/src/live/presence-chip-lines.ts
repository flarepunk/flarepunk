import type { PresenceCall } from "./presence.ts";
import type { CloudProject } from "./types.ts";

/** One tooltip line per in-flight call: "actor · tool · project". The project is omitted when it is not in the store. */
export function presenceLines(calls: PresenceCall[], projects: Pick<CloudProject, "id" | "name">[]): string[] {
  return calls.map((call) => {
    const name = projects.find((project) => project.id === call.project_id)?.name;
    return [call.actor_label?.trim() || "Agent", call.tool, name].filter(Boolean).join(" · ");
  });
}

export function presenceSummary(count: number): string {
  return count === 1 ? "Agent working" : `${count} agents working`;
}

export function presenceDoneSummary(count: number): string {
  return count === 1 ? "Agent done" : `${count} agents done`;
}
