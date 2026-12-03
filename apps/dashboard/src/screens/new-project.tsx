import type { ConnectStatus } from "../connect-api.ts";
import { Launch } from "./start/launch.tsx";

export function NewProject({
  cloudOrigin,
  status,
  takenWorkers,
  ensureProject,
  onLaunched,
  onCancel,
}: {
  cloudOrigin: string;
  status: ConnectStatus;
  takenWorkers: string[];
  ensureProject: (scriptName: string) => Promise<void>;
  onLaunched: (scriptName: string) => void;
  onCancel: () => void;
}) {
  return (
    <div className="fp-new-project">
      <Launch
        variant="next"
        cloudOrigin={cloudOrigin}
        status={status}
        takenWorkers={takenWorkers}
        ensureProject={ensureProject}
        onLaunched={onLaunched}
        onDismiss={onCancel}
      />
    </div>
  );
}
