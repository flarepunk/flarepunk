import { CheckCircleIcon, CheckIcon, CircleNotchIcon, WarningCircleIcon, XIcon } from "@phosphor-icons/react";
import { useEffect, useId, useMemo, useState } from "react";
import {
  connectTeardown,
  connectTeardownPlan,
  type TeardownPlan,
  type TeardownResource,
  type TeardownResult,
  type TeardownScope,
  type TeardownTarget,
} from "../../connect-api.ts";
import { ModalAlert } from "./worker-config-modals.tsx";
import { Skeleton } from "./parts.tsx";

export type DeleteContext = {
  projectName: string;
  scriptName: string;
  // Selected branch preview, if any.
  preview: string;
  // Selected non-default environment label (e.g. "staging"); empty on production.
  environment: string;
  attached: string[];
};

type Step = 0 | 1;

const KIND_LABEL: Record<TeardownResource["kind"], string> = {
  d1: "D1",
  kv: "KV",
  r2: "R2",
  queue: "Queue",
  hyperdrive: "Hyperdrive",
  vectorize: "Vectorize",
};

const ERROR_COPY: Record<string, string> = {
  in_use: "Now in use by another Worker",
  unverified: "Usage could not be verified",
  not_in_plan: "Not part of this delete",
  partial_empty: "Bucket only partly emptied — retry to continue",
  list_failed: "Could not list bucket objects",
  reconnect: "Cloudflare denied this — reconnect",
};

const PLAN_ERRORS: Record<string, string> = {
  reconnect: "Reconnect Cloudflare to read what would be deleted.",
  production_environment: "Production can't be deleted on its own. Delete the entire project instead.",
  not_found: "That preview no longer exists.",
};

export function DeleteModal({
  cloudOrigin,
  context,
  onClose,
  onRemoveProject,
  onEnvironmentRemoved,
}: {
  cloudOrigin: string;
  context: DeleteContext;
  onClose: () => void;
  // Flarepunk-side removal of the whole project (record + memory + redirect).
  onRemoveProject: () => Promise<void>;
  // Flarepunk-side cleanup after an environment/preview is gone or forgotten.
  onEnvironmentRemoved: (target: { preview: string; script: string }) => Promise<void> | void;
}) {
  const titleId = useId();
  const envLabel = context.preview ? `${context.preview} preview` : context.environment ? `${context.environment} environment` : "";
  const envAvailable = Boolean(envLabel);
  const [step, setStep] = useState<Step>(0);
  const [scope, setScope] = useState<TeardownScope>(envAvailable ? "environment" : "project");
  const [flarepunkOnly, setFlarepunkOnly] = useState(true);
  const [plan, setPlan] = useState<TeardownPlan | null>(null);
  const [planError, setPlanError] = useState("");
  const [planFor, setPlanFor] = useState("");
  const [emptyBuckets, setEmptyBuckets] = useState<Set<string>>(new Set());
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<TeardownResult[] | null>(null);
  const [notice, setNotice] = useState("");

  const target: TeardownTarget = useMemo(
    () =>
      scope === "project"
        ? { scope, attached: context.attached }
        : { scope, ...(context.preview ? { preview: context.preview } : {}) },
    [scope, context.preview, context.attached],
  );
  const targetKey = JSON.stringify(target);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      if (!busy) onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  useEffect(() => {
    if (step === 0 || flarepunkOnly || planFor === targetKey) return;
    const controller = { aborted: false };
    setPlan(null);
    setPlanError("");
    setEmptyBuckets(new Set());
    setResults(null);
    void connectTeardownPlan(cloudOrigin, target)
      .then((next) => {
        if (controller.aborted) return;
        setPlan(next);
        setPlanFor(targetKey);
      })
      .catch((error: unknown) => {
        if (controller.aborted) return;
        const code = error instanceof Error ? error.message : "request_failed";
        setPlanError(PLAN_ERRORS[code] ?? "Could not read what would be deleted. Try again.");
      });
    return () => {
      controller.aborted = true;
    };
  }, [step, flarepunkOnly, targetKey, planFor, cloudOrigin, target]);

  const subject = scope === "project" ? context.projectName : envLabel;
  const confirmName = plan?.confirm ?? "";
  const deletable = (plan?.resources ?? []).filter((row) => row.status === "delete" || (row.status === "not_empty" && emptyBuckets.has(row.id)));
  const kept = (plan?.resources ?? []).filter((row) => !deletable.includes(row));
  const canDelete = Boolean(plan && (plan.workers.length > 0 || deletable.length > 0));
  const confirmed = flarepunkOnly || typed.trim() === confirmName;
  const failed = results?.filter((row) => !row.ok) ?? [];

  async function finishFlarepunk() {
    if (scope === "project") await onRemoveProject();
    else await onEnvironmentRemoved({ preview: context.preview, script: context.scriptName });
  }

  async function run(onlyFailed = false) {
    setBusy(true);
    setNotice("");
    try {
      if (flarepunkOnly) {
        await finishFlarepunk();
        onClose();
        return;
      }
      if (!plan) return;
      const retryKeys = onlyFailed ? new Set(failed.map((row) => row.key)) : null;
      const workers = plan.workers
        .filter((row) => !retryKeys || retryKeys.has(row.preview ? `preview:${row.script}#${row.preview}` : `worker:${row.script}`))
        .map((row) => ({ script: row.script, ...(row.preview ? { preview: row.preview } : {}) }));
      const resources = deletable
        .filter((row) => !retryKeys || retryKeys.has(row.key))
        .map((row) => ({ kind: row.kind, id: row.id, ...(row.jurisdiction ? { jurisdiction: row.jurisdiction } : {}) }));
      const response = await connectTeardown(cloudOrigin, target, {
        confirm: confirmName,
        workers,
        resources,
        emptyBuckets: [...emptyBuckets],
      });
      const merged = new Map((results ?? []).map((row) => [row.key, row]));
      for (const row of response.results) merged.set(row.key, row);
      const next = [...merged.values()];
      setResults(next);
      if (next.every((row) => row.ok)) {
        await finishFlarepunk();
        onClose();
      }
    } catch (error) {
      const code = error instanceof Error ? error.message : "request_failed";
      setNotice(code === "confirm_mismatch" ? "The confirmation name no longer matches. Close and try again." : code === "reconnect" ? "Reconnect Cloudflare and try again." : "Delete failed. Nothing further was changed.");
    } finally {
      setBusy(false);
    }
  }

  const resultFor = (key: string) => results?.find((row) => row.key === key);

  return (
    <div className="fp-scrim z-50 flex items-start justify-center overflow-y-auto p-6" role="presentation">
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
              Delete {subject}?
            </h2>
          </div>
          <button type="button" className="flex size-7 shrink-0 items-center justify-center text-hyper-subtle hover:text-hyper-ink disabled:opacity-40" aria-label="Close" disabled={busy} onClick={onClose}>
            <XIcon size={16} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-4 pb-5">
          {step === 0 ? (
            <div className="flex flex-col gap-3">
              <ScopeCard
                selected={scope === "environment"}
                disabled={!envAvailable}
                title={envAvailable ? `Delete the ${envLabel} only` : "Delete this environment only"}
                body={envAvailable ? "Removes this deployment and any services only it uses." : "Production is the whole project. Choose a preview or another environment to delete it on its own."}
                onSelect={() => setScope("environment")}
              />
              <ScopeCard
                selected={scope === "project"}
                title="Delete this entire project"
                body="Every Worker, environment, preview, and the services only they use."
                onSelect={() => setScope("project")}
              />
              <label className="mt-1 flex items-start gap-2.5 px-1 text-[13px] text-hyper-ink">
                <input
                  type="checkbox"
                  className="mt-0.5 size-4 shrink-0 accent-hyper-ink"
                  checked={flarepunkOnly}
                  onChange={(event) => {
                    setFlarepunkOnly(event.target.checked);
                    setTyped("");
                  }}
                />
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="font-medium">Remove from Flarepunk only</span>
                  <span className={`text-[12px] leading-snug ${flarepunkOnly ? "text-hyper-subtle" : "text-hyper-danger"}`}>
                    {flarepunkOnly ? "Cloudflare resources stay in your account." : "Also permanently deletes from Cloudflare. This can't be undone."}
                  </span>
                </span>
              </label>
            </div>
          ) : flarepunkOnly ? (
            <FlarepunkSummary scope={scope} context={context} envLabel={envLabel} />
          ) : planError ? (
            <ModalAlert tone="danger" title="Couldn’t load the delete plan" body={planError} />
          ) : !plan ? (
            <div className="flex flex-col gap-2">
              <Skeleton className="h-4 w-32" />
              <Skeleton className="h-9 w-full" />
              <Skeleton className="h-9 w-full" />
              <Skeleton className="h-4 w-28" />
              <Skeleton className="h-9 w-full" />
            </div>
          ) : (
            <div className="flex flex-col gap-5">
              <PlanView
                plan={plan}
                deletable={deletable}
                kept={kept}
                emptyBuckets={emptyBuckets}
                disabled={busy || Boolean(results)}
                onToggleEmpty={(id, on) =>
                  setEmptyBuckets((current) => {
                    const next = new Set(current);
                    if (on) next.add(id);
                    else next.delete(id);
                    return next;
                  })
                }
              />
              {canDelete ? (
                <div className="flex flex-col gap-3 border-t border-hyper-line pt-4">
                  <p className="text-[12px] leading-5 text-hyper-subtle">{summaryLine(plan, deletable)}</p>
                  <label className="flex flex-col gap-1.5">
                    <span className="text-[12px] font-medium text-hyper-ink">
                      Type <span className="font-mono">{confirmName}</span> to confirm
                    </span>
                    <input
                      className="h-[34px] w-full bg-hyper-canvas px-2.5 font-mono text-[12px] text-hyper-ink outline outline-1 -outline-offset-1 outline-hyper-ring placeholder:text-hyper-muted focus:outline-hyper-primary disabled:opacity-40"
                      value={typed}
                      disabled={busy || Boolean(results)}
                      spellCheck={false}
                      autoComplete="off"
                      onChange={(event) => setTyped(event.target.value)}
                    />
                  </label>
                </div>
              ) : null}
              {results ? (
                <ul className="flex flex-col">
                  {results.map((row) => (
                    <li key={row.key} className="flex items-center gap-2 border-t border-hyper-line py-2 text-[12px] first:border-t-0">
                      {row.ok ? <CheckCircleIcon size={14} className="shrink-0 text-hyper-success" /> : <WarningCircleIcon size={14} className="shrink-0 text-hyper-danger" />}
                      <span className="min-w-0 flex-1 truncate font-mono text-hyper-ink">{row.label}</span>
                      {!row.ok ? <span className="shrink-0 text-hyper-danger">{errorCopy(row)}</span> : null}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          )}
          {notice ? (
            <div className="pt-4">
              <ModalAlert tone="danger" title="Couldn’t delete" body={notice} />
            </div>
          ) : null}
        </div>

        <div className="flex items-center gap-2 border-t border-hyper-line bg-hyper-sidebar px-5 py-3">
          {step > 0 && !busy && !results ? (
            <button type="button" className="fp-btn h-[34px] bg-transparent px-3 text-[13px] font-medium text-hyper-subtle hover:text-hyper-soft" onClick={() => setStep(0)}>
              Back
            </button>
          ) : null}
          <span className="flex-1" />
          <button type="button" className="fp-btn h-[34px] bg-transparent px-3 text-[13px] font-medium text-hyper-subtle hover:text-hyper-soft" disabled={busy} onClick={onClose}>
            {results && failed.length ? "Close" : "Cancel"}
          </button>
          {step === 0 ? (
            <button
              type="button"
              className="fp-btn fp-btn-secondary h-[34px] px-3 text-[13px] font-medium"
              onClick={() => setStep(1)}
            >
              Continue
            </button>
          ) : results && failed.length ? (
            <button
              type="button"
              className="fp-btn h-[34px] bg-hyper-danger px-3 text-[13px] font-medium text-hyper-on-primary"
              disabled={busy}
              aria-busy={busy || undefined}
              onClick={() => void run(true)}
            >
              {busy ? <CircleNotchIcon size={14} className="fp-connect-spin" aria-hidden /> : null}
              Retry failed
            </button>
          ) : (
            <button
              type="button"
              className="fp-btn h-[34px] bg-hyper-danger px-3 text-[13px] font-medium text-hyper-on-primary disabled:opacity-40"
              disabled={busy || !confirmed || (!flarepunkOnly && !canDelete)}
              aria-busy={busy || undefined}
              onClick={() => void run()}
            >
              {busy ? <CircleNotchIcon size={14} className="fp-connect-spin" aria-hidden /> : null}
              {flarepunkOnly ? "Remove from Flarepunk" : "Delete"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function errorCopy(row: TeardownResult): string {
  const base = (row.error && ERROR_COPY[row.error]) || row.error || "Failed";
  return row.remaining ? `${base} (${row.remaining}+ left)` : base;
}

function summaryLine(plan: TeardownPlan | null, deletable: TeardownResource[]): string {
  if (!plan) return "";
  const workers = plan.workers.filter((row) => !row.preview).length;
  const previews = plan.workers.filter((row) => row.preview).length + plan.workers.reduce((sum, row) => sum + row.previews, 0);
  const emptied = deletable.filter((row) => row.status === "not_empty");
  const parts = [
    workers ? `${workers} Worker${workers === 1 ? "" : "s"}` : "",
    previews ? `${previews} preview${previews === 1 ? "" : "s"}` : "",
    deletable.length ? `${deletable.length} resource${deletable.length === 1 ? "" : "s"}` : "",
  ].filter(Boolean);
  const emptyNote = emptied.length ? ` ${emptied.length} bucket${emptied.length === 1 ? "" : "s"} will be emptied first.` : "";
  return `Permanently deletes ${parts.join(", ") || "nothing"} from Cloudflare.${emptyNote}`;
}

function ScopeCard({ selected, disabled = false, title, body, onSelect }: { selected: boolean; disabled?: boolean; title: string; body: string; onSelect: () => void }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      disabled={disabled}
      onClick={onSelect}
      className={`flex w-full items-start gap-3 px-3.5 py-3 text-left outline outline-1 -outline-offset-1 disabled:cursor-default disabled:opacity-40 ${
        selected ? "bg-hyper-tint outline-hyper-subtle" : "outline-hyper-ring hover:bg-hyper-tint"
      }`}
    >
      <span className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full outline outline-1 -outline-offset-1 ${selected ? "outline-hyper-ink" : "outline-hyper-subtle"}`}>
        {selected ? <span className="size-1.5 rounded-full bg-hyper-ink" /> : null}
      </span>
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="text-[13px] font-medium text-hyper-ink">{title}</span>
        <span className="text-[12px] leading-snug text-hyper-subtle">{body}</span>
      </span>
    </button>
  );
}

function FlarepunkSummary({ scope, context, envLabel }: { scope: TeardownScope; context: DeleteContext; envLabel: string }) {
  const rows =
    scope === "project"
      ? [`Project ${context.projectName}`, ...context.attached.map((name) => `Worker link · ${name}`)]
      : context.preview
        ? [`Preview selection · ${context.preview}`]
        : [`Worker link · ${context.scriptName}`];
  return (
    <div className="flex flex-col gap-3">
      <SectionLabel text="Removed from Flarepunk" count={rows.length} />
      <ul className="flex flex-col">
        {rows.map((row) => (
          <li key={row} className="flex items-center gap-2 border-t border-hyper-line py-2 font-mono text-[12px] text-hyper-ink first:border-t-0">
            <CheckIcon size={12} className="shrink-0 text-hyper-subtle" />
            {row}
          </li>
        ))}
      </ul>
      <p className="text-[12px] text-hyper-subtle">
        Nothing is deleted in Cloudflare.{scope === "environment" && context.preview ? ` The ${envLabel} keeps running at its URL.` : ""}
      </p>
    </div>
  );
}

function SectionLabel({ text, count }: { text: string; count?: number }) {
  return (
    <p className="font-mono text-[10px] tracking-[0.08em] text-hyper-subtle uppercase">
      {text}
      {count !== undefined ? <span className="ml-1.5 text-hyper-muted">{count}</span> : null}
    </p>
  );
}

function PlanView({
  plan,
  deletable,
  kept,
  emptyBuckets,
  disabled = false,
  onToggleEmpty,
}: {
  plan: TeardownPlan;
  deletable: TeardownResource[];
  kept: TeardownResource[];
  emptyBuckets: Set<string>;
  disabled?: boolean;
  onToggleEmpty: (id: string, on: boolean) => void;
}) {
  const nonEmpty = plan.resources.filter((row) => row.status === "not_empty");
  return (
    <div className="flex flex-col gap-4">
      {plan.partial ? <ModalAlert title="Some usage couldn’t be checked" body="Resources we couldn’t verify are kept, never deleted." /> : null}

      <section className="flex flex-col gap-1.5">
        <SectionLabel text={plan.scope === "environment" && plan.workers[0]?.preview ? "Preview" : "Workers"} count={plan.workers.length} />
        <ul className="flex flex-col">
          {plan.workers.map((row) => (
            <Row
              key={`${row.script}#${row.preview ?? ""}`}
              tag={row.preview ? "Preview" : row.kind === "primary" ? "Production" : row.kind === "attached" ? "Attached" : "Environment"}
              name={row.preview ?? row.script}
              detail={[
                row.previews ? `+ ${row.previews} preview${row.previews === 1 ? "" : "s"}` : "",
                row.domains.length ? `${row.domains.length} domain${row.domains.length === 1 ? "" : "s"}` : "",
                row.calledBy.length ? `called by ${row.calledBy.slice(0, 2).join(", ")}` : "",
              ]
                .filter(Boolean)
                .join(" · ")}
              warn={row.calledBy.length > 0}
            />
          ))}
        </ul>
      </section>

      <section className="flex flex-col gap-1.5">
        <SectionLabel text="Resources" count={deletable.length} />
        {deletable.length ? (
          <ul className="flex flex-col">
            {deletable.map((row) => (
              <Row key={row.key} tag={KIND_LABEL[row.kind]} name={row.name} detail={row.status === "not_empty" ? `${objectCount(row)} · emptied first` : row.name !== row.id ? row.id : ""} />
            ))}
          </ul>
        ) : (
          <p className="text-[12px] text-hyper-subtle">No resources are used only by this {plan.scope === "project" ? "project" : "environment"}.</p>
        )}
      </section>

      {nonEmpty.length ? (
        <section className="flex flex-col gap-1.5">
          <SectionLabel text="Buckets with objects" count={nonEmpty.length} />
          <ul className="flex flex-col">
            {nonEmpty.map((row) => (
              <li key={row.key} className="flex items-center gap-2.5 border-t border-hyper-line py-2 first:border-t-0">
                <label className="flex min-w-0 flex-1 items-center gap-2.5 text-[12px] text-hyper-ink">
                  <input type="checkbox" className="size-4 shrink-0 accent-hyper-danger" checked={emptyBuckets.has(row.id)} disabled={disabled} onChange={(event) => onToggleEmpty(row.id, event.target.checked)} />
                  <span className="min-w-0 flex-1 truncate font-mono">{row.name}</span>
                  <span className="shrink-0 text-hyper-subtle">Empty and delete · {objectCount(row)}</span>
                </label>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {kept.filter((row) => row.status !== "not_empty").length || plan.account.length || plan.outbound.length ? (
        <section className="flex flex-col gap-1.5">
          <SectionLabel text="Kept" />
          <ul className="flex flex-col opacity-50">
            {kept
              .filter((row) => row.status !== "not_empty")
              .map((row) => (
                <Row key={row.key} tag={KIND_LABEL[row.kind]} name={row.name} detail={keptReason(row)} muted />
              ))}
            {plan.outbound.map((name) => (
              <Row key={`out:${name}`} tag="Worker" name={name} detail="Separate Worker · not deleted" muted />
            ))}
            {plan.account.map((row) => (
              <Row key={`acct:${row.label}`} tag="Account" name={row.label} detail="Account service · not deleted" muted />
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

function objectCount(row: TeardownResource): string {
  const count = row.objects ?? 0;
  return `${count.toLocaleString()}${row.objectsMore ? "+" : ""} object${count === 1 && !row.objectsMore ? "" : "s"}`;
}

function keptReason(row: TeardownResource): string {
  if (row.status === "unverified") return "Can't verify usage";
  const users = row.usedBy ?? [];
  if (!users.length) return "Kept";
  const first = users[0]!;
  const label = first.preview ? `${first.script} · preview ${first.preview}` : first.script;
  return `In use by ${label}${users.length > 1 ? ` +${users.length - 1}` : ""}`;
}

function Row({ tag, name, detail, warn = false, muted = false }: { tag: string; name: string; detail?: string; warn?: boolean; muted?: boolean }) {
  return (
    <li className="flex min-w-0 items-center gap-2.5 border-t border-hyper-line py-2 first:border-t-0">
      <span className="w-[74px] shrink-0 bg-hyper-tint px-1.5 py-0.5 text-center font-mono text-[10px] text-hyper-soft uppercase">{tag}</span>
      <span className={`min-w-0 flex-1 truncate font-mono text-[12px] ${muted ? "text-hyper-subtle" : "text-hyper-ink"}`} title={name}>
        {name}
      </span>
      {detail ? <span className={`max-w-[55%] shrink-0 truncate text-right text-[11px] ${warn ? "text-hyper-warning" : "text-hyper-subtle"}`} title={detail}>{detail}</span> : null}
    </li>
  );
}
