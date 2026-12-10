import { Banner } from "@cloudflare/kumo/components/banner";
import { useEffect, useState } from "react";
import { fetchRuntimeHealth, updateAndReload } from "../runtime-update.ts";
import { applyHealth } from "../update-state.ts";
import { createUpdateCheck } from "./update-check.ts";
import { useUpdateState } from "./use-update-state.ts";

export const UPDATE_READY_TEXT = "A new version is ready.";
export const UPDATE_FAILED_TEXT = "The last update did not finish. Flarepunk is still running the version it had, and nothing was changed.";

/**
 * The release banner. Additive updates offer Update & reload; a failed update is a warning with no button (the runtime
 * retries on its own). A breaking change is the modal's job, so this renders nothing for it.
 *
 * Mounted by the shell, so it also owns the `/health` polling that feeds the shared update state.
 */
export function UpdateBanner() {
  const state = useUpdateState();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const check = createUpdateCheck({ fetchHealth: fetchRuntimeHealth, onHealth: applyHealth, now: Date.now });
    check.start();
    return check.stop;
  }, []);

  async function run() {
    setBusy(true);
    setFailed(false);
    const outcome = await updateAndReload({ before: state.version });
    // A reload never returns. A failure leaves the page as it was, so say so and re-read the runtime's own report.
    setBusy(false);
    if (outcome.status === "failed") {
      setFailed(true);
      const health = await fetchRuntimeHealth();
      if (health) applyHealth(health);
    }
  }

  if (state.breaking || state.migrationFailed) return null;
  if (state.additive) {
    return (
      <Banner
        title={UPDATE_READY_TEXT}
        description="Update your runtime and reload this page to pick it up."
        action={
          <Banner.Action disabled={busy} onClick={() => void run()}>
            {busy ? "Updating…" : "Update & reload"}
          </Banner.Action>
        }
      />
    );
  }
  if (state.updateFailed || failed) {
    return <Banner variant="alert" description={UPDATE_FAILED_TEXT} />;
  }
  return null;
}
