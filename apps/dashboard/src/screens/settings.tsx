import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Text } from "@cloudflare/kumo/components/text";
import { useEffect, useRef, useState } from "react";
import { connectSettingsBackup, connectUpdateProject, type SettingsBackup } from "../connect-api.ts";
import { clampDisplayName, DISPLAY_NAME_MAX, isDisplayName } from "../display-name.ts";
import { registerFormStash, takeStashedForm } from "../form-stash.ts";
import { ErrorText, Page } from "./page.tsx";

/** The form-stash id of the project name field (form-stash.ts restores it after an update reload). */
const SETTINGS_STASH_ID = "settings";

type BackupView = { status: "loading" } | { status: "ready"; backup: SettingsBackup | null } | { status: "failed" };

/** The bookmark's timestamp as a date; anything unreadable is shown as it came. */
function backupTime(at: string): string {
  const time = Date.parse(at);
  return Number.isNaN(time) ? at : new Date(time).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

export function Settings({
  project,
  workerName,
  onChangeWorker,
  onRenamed,
  onDeleted,
}: {
  project: { id: string; name: string } | null;
  workerName: string;
  onChangeWorker: () => void;
  onRenamed: (name: string) => void;
  onDeleted: () => Promise<void>;
}) {
  // A draft the user had typed when an update reloaded the page. `undefined` is "not read yet": React may invoke the
  // initializer twice (StrictMode), and the stash is taken exactly once per page load.
  const draft = useRef<string | null | undefined>(undefined);
  if (draft.current === undefined) draft.current = takeStashedForm(SETTINGS_STASH_ID)?.name ?? null;
  const [name, setName] = useState(draft.current || project?.name || "");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [backup, setBackup] = useState<BackupView>({ status: "loading" });

  useEffect(() => {
    setName(draft.current || (project?.name ?? ""));
    setError("");
    setConfirming(false);
  }, [project?.id, project?.name]);

  useEffect(() => registerFormStash(SETTINGS_STASH_ID, () => [{ name: "name", value: name }]), [name]);

  useEffect(() => {
    let cancelled = false;
    connectSettingsBackup()
      .then((next) => {
        if (!cancelled) setBackup({ status: "ready", backup: next });
      })
      .catch(() => {
        if (!cancelled) setBackup({ status: "failed" });
      });
    return () => {
      cancelled = true;
    };
  }, []);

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
      const updated = await connectUpdateProject({ id: project.id, name: next });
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
          Backup
        </Text>
        {backup.status === "loading" ? (
          <Text variant="secondary">Checking the last database upgrade…</Text>
        ) : backup.status === "failed" ? (
          <Text variant="secondary">Could not read the backup point.</Text>
        ) : backup.backup ? (
          <>
            <Text variant="secondary">
              Before the last database upgrade{backup.backup.at ? ` (${backupTime(backup.backup.at)})` : ""} Flarepunk saved a
              Time Travel bookmark at schema {backup.backup.fromSchema}. Quote it to support if your data ever needs
              restoring.
            </Text>
            <p className="font-mono text-[12px] break-all text-kumo-default">{backup.backup.bookmark}</p>
          </>
        ) : (
          <Text variant="secondary">No database upgrade has run on this installation yet.</Text>
        )}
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
