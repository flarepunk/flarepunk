import { CircleNotchIcon } from "@phosphor-icons/react";
import { useEffect, useId, useRef, useState } from "react";
import { fetchRuntimeHealth, updateAndReload } from "../runtime-update.ts";
import { applyHealth, type BreakingReason } from "../update-state.ts";
import { useUpdateState } from "./use-update-state.ts";

/** What each reason for blocking writes says. The action is the same for all of them: update, then reload. */
const BREAKING_COPY: Record<BreakingReason, string> = {
  runtime_newer: "This page is older than your runtime. Update Flarepunk, then reload to keep making changes.",
  runtime_older: "Your runtime is older than this page expects. Update it to keep making changes.",
  schema_ahead: "Your runtime's database is newer than this page. Update Flarepunk, then reload to keep making changes.",
  schema_behind: "Your runtime's database is older than this page expects. Update it to keep making changes.",
};

export const MIGRATION_FAILED_TEXT =
  "A database upgrade on your runtime did not finish, so Flarepunk is not saving changes right now. Your data is still there, and the runtime kept a backup point from before the upgrade.";

/**
 * The blocking modal for a breaking change. Reads keep working behind it; every write is refused by the transport
 * until the page reloads onto matching versions. `migration_failed` is not an update problem: it offers support, not
 * Update now, because reinstalling the runtime will not fix a migration that already failed.
 */
export function UpdateModal({ onSupport }: { onSupport: () => void }) {
  const state = useUpdateState();
  const titleId = useId();
  const bodyId = useId();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const actionRef = useRef<HTMLButtonElement>(null);
  const blocking = state.breaking !== null || state.migrationFailed !== null;

  useEffect(() => {
    if (blocking) actionRef.current?.focus();
  }, [blocking]);

  if (!blocking) return null;

  async function update() {
    setBusy(true);
    setFailed(false);
    const outcome = await updateAndReload({ before: state.version });
    setBusy(false);
    if (outcome.status === "failed") {
      setFailed(true);
      const health = await fetchRuntimeHealth();
      if (health) applyHealth(health);
    }
  }

  const migrationFailed = state.migrationFailed !== null;
  const title = migrationFailed ? "Saving is paused" : "Update Flarepunk to keep making changes";
  const body = migrationFailed
    ? `${MIGRATION_FAILED_TEXT} Contact support and we'll sort it out.`
    : `${state.breaking ? BREAKING_COPY[state.breaking.reason] : ""} You can still look around; saving is paused until the update finishes.`;

  return (
    <div className="fp-scrim z-40 flex items-center justify-center p-6" role="presentation">
      <div
        role="dialog"
        aria-modal="true"
        aria-busy={busy || undefined}
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        className="fp-modal m-0 flex w-full max-w-[460px] flex-col gap-4 border border-hyper-ring bg-hyper-sidebar p-6 shadow-[0_24px_64px_#00000099]"
      >
        <div className="flex flex-col gap-2">
          <h2 id={titleId} className="text-[17px] font-semibold text-hyper-ink">
            {title}
          </h2>
          <p id={bodyId} className="text-[13px] leading-[1.5] text-hyper-subtle">
            {body}
          </p>
          {state.version ? <p className="font-mono text-[11px] text-hyper-muted">Runtime version {state.version}</p> : null}
          {failed ? (
            <p role="alert" className="border border-hyper-danger/40 bg-hyper-danger/10 px-3 py-2 text-[12px] text-hyper-danger">
              The update did not finish. Nothing was changed.
            </p>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {migrationFailed ? (
            <button type="button" ref={actionRef} className="fp-btn fp-btn-primary h-[36px] px-3.5 text-[13px]" onClick={onSupport}>
              Contact support
            </button>
          ) : (
            <button
              type="button"
              ref={actionRef}
              className="fp-btn fp-btn-primary h-[36px] px-3.5 text-[13px]"
              disabled={busy}
              aria-busy={busy || undefined}
              onClick={() => void update()}
            >
              {busy ? <CircleNotchIcon size={14} className="fp-connect-spin" aria-hidden /> : null}
              {busy ? "Updating…" : "Update now"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
