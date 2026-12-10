// The dashboard's update state: what the release banner, the breaking-change modal and the transport share.
//
// Two sources feed it. `/health` on the user's runtime is authoritative for the version, the schema and the release
// the runtime knows about. A 409 from the runtime (`contract_upgrade_required`, `schema_ahead`, `migration_failed`) is
// authoritative for a write that was just refused, and stays until the page reloads: the runtime said no, and a health
// read a minute later must not talk the dashboard out of it.
import { REQUIRES, satisfies } from "./requires.ts";

/** The parts of `GET /health` this dashboard reads. */
export type RuntimeHealth = {
  version: string;
  schema: number;
  installed?: boolean;
  update?: { available?: boolean; version?: string; breaking?: boolean } | null;
  update_failed?: { version?: string; code?: string; at?: string } | null;
};

/** Why writes are blocked. Each one is a different sentence in the modal. */
export type BreakingReason =
  | "runtime_newer"
  | "runtime_older"
  | "schema_ahead"
  | "schema_behind";

export type HealthState = {
  /** The runtime version the last `/health` read reported; "" before the first read. */
  version: string;
  /** A newer release the runtime can install on its own: a banner offers Update & reload. */
  additive: { version: string } | null;
  /** Writes are refused until this page reloads onto a matching dashboard and runtime. */
  breaking: { version: string; reason: BreakingReason } | null;
  /** The last runtime update failed; the runtime keeps running the version it had. */
  updateFailed: { version: string } | null;
};

export type UpdateState = HealthState & {
  /** The runtime's own migrations failed: writes are refused and the answer is support, not an update. */
  migrationFailed: { code: string } | null;
};

const NOTHING: HealthState = { version: "", additive: null, breaking: null, updateFailed: null };

let health: HealthState = NOTHING;
let conflict: { reason: BreakingReason } | null = null;
let migrationFailure: { code: string } | null = null;
const listeners = new Set<() => void>();

export function updateState(): UpdateState {
  return {
    ...health,
    breaking: conflict ? { version: health.breaking?.version ?? health.version, reason: conflict.reason } : health.breaking,
    migrationFailed: migrationFailure,
  };
}

export function subscribeUpdateState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** True while the runtime or this page is on the wrong side of a version change: every connect write is refused. */
export function writesBlocked(): boolean {
  const state = updateState();
  return state.breaking !== null || state.migrationFailed !== null;
}

/** Records a `/health` read. Health is the whole picture for this tab, except for a conflict it cannot see. */
export function applyHealth(next: RuntimeHealth): void {
  health = classifyHealth(next);
  notify();
}

/**
 * A 409 from the runtime. `contract_upgrade_required` and `schema_ahead` mean this page is older than the runtime;
 * `migration_failed` means the runtime's database is stuck, which no dashboard update fixes.
 */
export function noteRuntimeConflict(code: string): void {
  if (code === "migration_failed") {
    if (migrationFailure) return;
    migrationFailure = { code };
    notify();
    return;
  }
  const reason = code === "schema_ahead" ? "schema_ahead" : code === "contract_upgrade_required" ? "runtime_newer" : null;
  if (!reason || conflict) return;
  conflict = { reason };
  notify();
}

/** Back to the state of a fresh page load (tests; a reload does the same). */
export function resetUpdateState(): void {
  health = NOTHING;
  conflict = null;
  migrationFailure = null;
  notify();
}

export function classifyHealth(next: RuntimeHealth): HealthState {
  const version = typeof next.version === "string" ? next.version : "";
  const schema = typeof next.schema === "number" ? next.schema : 0;
  const update = next.update ?? null;
  const reason = breakingReason(version, schema, update);
  const failed = next.update_failed;
  return {
    version,
    additive:
      !reason && update?.available === true && update.breaking !== true && typeof update.version === "string" && update.version
        ? { version: update.version }
        : null,
    breaking: reason ? { version: typeof update?.version === "string" && update.version ? update.version : version, reason } : null,
    updateFailed: failed && typeof failed === "object" ? { version: typeof failed.version === "string" ? failed.version : "" } : null,
  };
}

function breakingReason(
  version: string,
  schema: number,
  update: RuntimeHealth["update"],
): BreakingReason | null {
  if (schema > REQUIRES.schema) return "schema_ahead";
  if (schema < REQUIRES.schema) return "schema_behind";
  if (!satisfies(version, REQUIRES.runtime)) return "runtime_older";
  if (update?.breaking === true) return "runtime_newer";
  return null;
}

function notify(): void {
  for (const listener of [...listeners]) listener();
}
