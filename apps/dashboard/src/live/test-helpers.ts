import type { ActivityChange, ActivityEvent } from "./types.ts";

let nextSeq = 1;

export function makeEvent(overrides: Partial<ActivityEvent> & { changes?: ActivityChange[] } = {}): ActivityEvent {
  return {
    seq: nextSeq++,
    created_at: "2026-11-27T10:00:00Z",
    project: { id: "proj-1", name: "Acme", primary_script: "acme-web" },
    actor_kind: "agent",
    actor_label: "Claude",
    event: "tool.end",
    tool: "previews.create",
    summary: "Created preview fp-x of acme-web",
    changes: [{ kind: "preview", id: "pv-1", op: "create" }],
    ...overrides,
  };
}
