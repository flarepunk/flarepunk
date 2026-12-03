import { CircleNotchIcon, LightningIcon, MagnifyingGlassIcon, XIcon } from "@phosphor-icons/react";
import { useEffect, useId, useState } from "react";
import { connectWorkers, type WorkerChoice } from "../connect-api.ts";
import { ModalAlert } from "../screens/overview/worker-config-modals.tsx";
import { Skeleton } from "../screens/overview/parts.tsx";
import { friendlyName } from "./project-switch.tsx";

type Step = "choose" | "remove";

/**
 * The selected project's primary Worker is gone from Cloudflare. Pick a replacement or
 * remove the project from Flarepunk. Cloudflare resources are never touched here.
 */
export function MissingWorkerModal({
  cloudOrigin,
  projectName,
  missingWorker,
  takenWorkers,
  onChoose,
  onRemove,
  onClose,
}: {
  cloudOrigin: string;
  projectName: string;
  missingWorker: string;
  // Workers already attached to other projects; not offered as a replacement.
  takenWorkers: string[];
  onChoose: (scriptName: string) => Promise<void>;
  onRemove: () => Promise<void>;
  onClose: () => void;
}) {
  const titleId = useId();
  const project = friendlyName(projectName) || "this project";
  const [step, setStep] = useState<Step>("choose");
  const [workers, setWorkers] = useState<WorkerChoice[] | null>(null);
  const [listError, setListError] = useState("");
  const [listTick, setListTick] = useState(0);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const takenKey = takenWorkers.join("\0");

  useEffect(() => {
    const controller = new AbortController();
    const taken = new Set(takenKey ? takenKey.split("\0") : []);
    setWorkers(null);
    setListError("");
    connectWorkers(cloudOrigin, controller.signal)
      .then((list) => {
        const open = list.filter((worker) => worker.name !== missingWorker && !taken.has(worker.name));
        setWorkers(open);
        setPicked((current) => (current && open.some((worker) => worker.name === current) ? current : open[0]?.name ?? ""));
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setWorkers([]);
        setListError("Could not load Workers from Cloudflare.");
      });
    return () => controller.abort();
  }, [cloudOrigin, missingWorker, takenKey, listTick]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      if (!busy) onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  async function run(action: () => Promise<void>, failure: string) {
    setBusy(true);
    setNotice("");
    try {
      await action();
    } catch {
      setNotice(failure);
      setBusy(false);
    }
  }

  const needle = query.trim().toLowerCase();
  const shown = workers && needle ? workers.filter((worker) => worker.name.toLowerCase().includes(needle)) : workers;
  const removing = step === "remove";

  return (
    <div className="fp-scrim z-50 flex items-start justify-center overflow-y-auto p-3 sm:p-6" role="presentation">
      <div
        role="dialog"
        aria-modal="true"
        aria-busy={busy || undefined}
        aria-labelledby={titleId}
        className="fp-modal mt-16 flex max-h-[calc(100vh-8rem)] w-full max-w-[448px] flex-col shadow-[0_24px_64px_#000000CC]"
      >
        <div className="flex items-start gap-3 px-5 pt-[18px]">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <h2 id={titleId} className="truncate text-[16px] font-semibold text-hyper-ink">
              {removing ? `Remove ${project} from Flarepunk?` : "Primary Worker missing"}
            </h2>
          </div>
          <button type="button" className="flex size-7 shrink-0 items-center justify-center text-hyper-subtle hover:text-hyper-ink disabled:opacity-40" aria-label="Close" disabled={busy} onClick={onClose}>
            <XIcon size={16} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-4 pb-5">
          {removing ? (
            <p className="text-[13px] leading-5 text-hyper-subtle">
              Removes the project and its Worker links from Flarepunk. Cloudflare resources stay in your account.
            </p>
          ) : (
            <div className="flex flex-col gap-4">
              <ModalAlert
                title={`${missingWorker} no longer exists`}
                body={`It was removed from your Cloudflare account. Pick a new primary Worker for ${project}, or remove the project.`}
              />
              {listError ? (
                <div className="flex flex-col items-start gap-2">
                  <ModalAlert tone="danger" title="Couldn’t load Workers" body={listError} />
                  <button type="button" className="fp-btn fp-btn-secondary h-[30px] px-3 text-[12px] font-medium" onClick={() => setListTick((count) => count + 1)}>
                    Try again
                  </button>
                </div>
              ) : !workers ? (
                <div className="flex flex-col gap-2">
                  <Skeleton className="h-[34px] w-full" />
                  <Skeleton className="h-11 w-full" />
                  <Skeleton className="h-11 w-full" />
                  <Skeleton className="h-11 w-full" />
                </div>
              ) : workers.length === 0 ? (
                <p className="text-[13px] text-hyper-subtle">No other Workers on this account. Remove the project, or deploy a Worker and try again.</p>
              ) : (
                <div className="flex flex-col gap-2">
                  <label className="flex h-[34px] items-center gap-2 bg-hyper-canvas px-2.5 outline outline-1 -outline-offset-1 outline-hyper-ring focus-within:outline-hyper-primary">
                    <MagnifyingGlassIcon size={14} className="shrink-0 text-hyper-subtle" aria-hidden />
                    <span className="sr-only">Search Workers</span>
                    <input
                      value={query}
                      disabled={busy}
                      spellCheck={false}
                      autoComplete="off"
                      placeholder="Search Workers"
                      onChange={(event) => setQuery(event.target.value)}
                      className="min-w-0 flex-1 bg-transparent text-[13px] text-hyper-ink outline-none placeholder:text-hyper-muted"
                    />
                  </label>
                  <div className="flex max-h-64 flex-col gap-1.5 overflow-y-auto p-px" role="radiogroup" aria-label="Workers">
                    {shown?.map((worker) => (
                      <WorkerRow key={worker.name} worker={worker} selected={worker.name === picked} disabled={busy} onSelect={() => setPicked(worker.name)} />
                    ))}
                    {shown?.length === 0 ? <p className="px-1 py-2 text-[12px] text-hyper-subtle">No Workers match that search.</p> : null}
                  </div>
                </div>
              )}
            </div>
          )}
          {notice ? (
            <div className="pt-4">
              <ModalAlert tone="danger" title={removing ? "Couldn’t remove" : "Couldn’t switch"} body={notice} />
            </div>
          ) : null}
        </div>

        <div className="flex items-center gap-2 border-t border-hyper-line bg-hyper-sidebar px-4 py-3 sm:px-5">
          {removing ? (
            <button
              type="button"
              className="fp-btn h-[34px] bg-transparent px-3 text-[13px] font-medium text-hyper-subtle hover:text-hyper-soft"
              disabled={busy}
              onClick={() => {
                setNotice("");
                setStep("choose");
              }}
            >
              Back
            </button>
          ) : (
            <button
              type="button"
              className="fp-btn fp-btn-secondary h-[34px] whitespace-nowrap px-3 text-[13px] font-medium !text-hyper-danger"
              disabled={busy}
              onClick={() => {
                setNotice("");
                setStep("remove");
              }}
            >
              <span className="sm:hidden">Remove</span>
              <span className="hidden sm:inline">Remove project</span>
            </button>
          )}
          <button type="button" className="fp-btn fp-btn-secondary ml-auto h-[34px] px-3 text-[13px] font-medium" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          {removing ? (
            <button
              type="button"
              className="fp-btn h-[34px] bg-hyper-danger px-3 text-[13px] font-medium text-hyper-on-primary"
              disabled={busy}
              aria-busy={busy || undefined}
              onClick={() => void run(onRemove, "Could not remove the project. Try again.")}
            >
              {busy ? <CircleNotchIcon size={14} className="fp-connect-spin" aria-hidden /> : null}
              Remove
            </button>
          ) : (
            <button
              type="button"
              className="fp-btn fp-btn-primary h-[34px] whitespace-nowrap px-3 text-[13px] font-medium"
              disabled={busy || !picked}
              aria-busy={busy || undefined}
              onClick={() => void run(() => onChoose(picked), "Could not switch to that Worker. Try again.")}
            >
              {busy ? <CircleNotchIcon size={14} className="fp-connect-spin" aria-hidden /> : null}
              Use this Worker
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function WorkerRow({ worker, selected, disabled, onSelect }: { worker: WorkerChoice; selected: boolean; disabled: boolean; onSelect: () => void }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      disabled={disabled}
      onClick={onSelect}
      className={`flex w-full items-center gap-3 px-3 py-2 text-left outline outline-1 -outline-offset-1 disabled:cursor-default disabled:opacity-40 ${
        selected ? "bg-hyper-tint outline-hyper-subtle" : "outline-hyper-ring hover:bg-hyper-tint"
      }`}
    >
      <span className={`flex size-4 shrink-0 items-center justify-center rounded-full outline outline-1 -outline-offset-1 ${selected ? "outline-hyper-ink" : "outline-hyper-subtle"}`}>
        {selected ? <span className="size-1.5 rounded-full bg-hyper-ink" /> : null}
      </span>
      <span className="flex size-7 shrink-0 items-center justify-center bg-hyper-tint text-hyper-subtle">
        <LightningIcon size={14} aria-hidden />
      </span>
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate font-mono text-[12px] font-medium text-hyper-ink">{worker.name}</span>
          {worker.previewOnly ? <span className="shrink-0 bg-hyper-tint px-1.5 py-0.5 text-[11px] text-hyper-subtle">Preview only</span> : null}
        </span>
        <span className="truncate text-[12px] text-hyper-subtle">{worker.modifiedOn ? `Updated ${worker.modifiedOn.slice(0, 16).replace("T", " ")}` : "No update time"}</span>
      </span>
    </button>
  );
}
