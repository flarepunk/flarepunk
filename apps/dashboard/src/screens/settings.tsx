import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Text } from "@cloudflare/kumo/components/text";
import { useEffect, useState } from "react";
import { connectUpdateProject } from "../connect-api.ts";
import { clampDisplayName, DISPLAY_NAME_MAX, isDisplayName } from "../display-name.ts";
import { ErrorText, Page } from "./page.tsx";

export function Settings({
  cloudOrigin,
  project,
  workerName,
  onChangeWorker,
  onRenamed,
  onDeleted,
}: {
  cloudOrigin: string;
  project: { id: string; name: string } | null;
  workerName: string;
  onChangeWorker: () => void;
  onRenamed: (name: string) => void;
  onDeleted: () => Promise<void>;
}) {
  const [name, setName] = useState(project?.name ?? "");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    setName(project?.name ?? "");
    setError("");
    setConfirming(false);
  }, [project?.id, project?.name]);

  async function rename() {
    if (!project) return;
    const next = name.trim();
    if (!isDisplayName(next)) {
      setError("Use 1–32 letters or numbers. The Worker name is not changed.");
      return;
    }
    setError("");
    setSaving(true);
    try {
      const updated = await connectUpdateProject(cloudOrigin, { id: project.id, name: next });
      onRenamed(updated.name);
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : "request_failed");
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    if (!project) return;
    setError("");
    setDeleting(true);
    try {
      await onDeleted();
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : "request_failed");
      setDeleting(false);
      setConfirming(false);
    }
  }

  return (
    <Page title="Settings">
      <section className="flex flex-col gap-3">
        <Text as="h2" bold>
          Primary Worker
        </Text>
        <Text variant="secondary">
          {workerName ? `This project reads ${workerName}.` : "This project has no primary Worker yet."}
        </Text>
        <div className="flex flex-wrap items-center gap-2">
          <p className="min-w-0 truncate text-sm font-medium text-kumo-default" title={workerName || undefined}>
            {workerName || "None"}
          </p>
          <Button type="button" variant="primary" onClick={onChangeWorker}>
            {workerName ? "Change worker" : "Choose worker"}
          </Button>
        </div>
      </section>

      <section className="flex flex-col gap-3 border-t border-kumo-line pt-4">
        <Text as="h2" bold>
          Project name
        </Text>
        <Text variant="secondary">Renaming the project does not change the Worker name.</Text>
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void rename();
          }}
        >
          <Input
            value={name}
            onChange={(event) => setName(clampDisplayName(event.target.value))}
            placeholder="Project name"
            maxLength={DISPLAY_NAME_MAX}
            disabled={!project || saving || deleting}
            aria-label="Project name"
          />
          <Button type="submit" variant="primary" disabled={!project || saving || deleting || name.trim() === (project?.name ?? "")}>
            Save
          </Button>
        </form>
      </section>

      <section className="flex flex-col gap-3 rounded-lg border border-kumo-danger/40 p-4">
        <Text as="h2" bold>
          Danger zone
        </Text>
        <Text variant="secondary">
          Remove this project from Flarepunk. Cloudflare Workers and other resources are not deleted. To delete them in Cloudflare too, use the ⋯ menu on the overview.
        </Text>
        {confirming ? (
          <div className="flex flex-col gap-3">
            <Text>
              Remove {project?.name ?? "this project"} from Flarepunk? This cannot be undone.
            </Text>
            <div className="flex flex-wrap gap-2">
              <Button type="button" disabled={deleting} onClick={() => setConfirming(false)}>
                Cancel
              </Button>
              <Button type="button" variant="destructive" disabled={!project || deleting} onClick={() => void remove()}>
                {deleting ? "Removing…" : "Remove from Flarepunk"}
              </Button>
            </div>
          </div>
        ) : (
          <Button type="button" variant="secondary-destructive" disabled={!project || saving} onClick={() => setConfirming(true)}>
            Remove from Flarepunk
          </Button>
        )}
      </section>
      <ErrorText>{error}</ErrorText>
    </Page>
  );
}
