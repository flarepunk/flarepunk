import { Banner } from "@cloudflare/kumo/components/banner";
import { useEffect, useState } from "react";
import { createVersionCheck, fetchBuildVersion } from "./version-check.ts";

export const VERSION_BANNER_TEXT = "Flarepunk was updated. Reload to get the latest version.";

/** Top-of-shell prompt after a new deploy. It never reloads by itself, so unsaved input is safe. */
export function VersionBanner() {
  const [stale, setStale] = useState(false);

  useEffect(() => {
    const check = createVersionCheck({
      fetchVersion: fetchBuildVersion,
      now: Date.now,
      current: __FP_BUILD__,
      onStale: () => setStale(true),
    });
    check.start();
    return check.stop;
  }, []);

  if (!stale) return null;
  return <Banner description={VERSION_BANNER_TEXT} action={<Banner.Action onClick={() => window.location.reload()}>Reload</Banner.Action>} />;
}
