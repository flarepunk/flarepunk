import { CircleNotchIcon, DotsThreeVerticalIcon, TrashIcon, WarningIcon, XIcon } from "@phosphor-icons/react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { describeCron, isCronExpression } from "./cron.ts";
import type { WorkerRateLimit } from "./model.ts";

const FIELD = "h-[34px] w-full bg-hyper-canvas px-2.5 font-mono text-[12px] text-hyper-ink outline outline-1 -outline-offset-1 outline-hyper-ring placeholder:text-hyper-muted hover:outline-hyper-subtle focus:outline-hyper-primary";
const INPUT = "h-[34px] w-full bg-hyper-canvas px-2.5 text-[13px] text-hyper-ink outline outline-1 -outline-offset-1 outline-hyper-ring placeholder:text-hyper-muted hover:outline-hyper-subtle focus:outline-hyper-primary";
const AREA = "min-h-[72px] w-full resize-y bg-hyper-canvas px-2.5 py-2 font-mono text-[12px] leading-snug text-hyper-ink outline outline-1 -outline-offset-1 outline-hyper-ring placeholder:text-hyper-muted focus:outline-hyper-primary";

export function VariableModal({
  name,
  value,
  busy,
  notice,
  onClose,
  onSubmit,
}: {
  name: string;
  value: string;
  busy: boolean;
  notice: string;
  onClose: () => void;
  onSubmit: (name: string, value: string) => void;
}) {
  const editing = Boolean(name);
  const [nextName, setNextName] = useState(name);
  const [nextValue, setNextValue] = useState(value);
  const canSave = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(nextName.trim());
  return (
    <FormDialog
      title={editing ? "Edit variable" : "Add variable"}
      subtitle="Plaintext environment variable on this Worker."
      alert={<OverwriteAlert />}
      busy={busy}
      submitLabel="Save"
      submitDisabled={!canSave}
      notice={notice}
      onClose={onClose}
      onSubmit={() => onSubmit(nextName.trim(), nextValue)}
    >
      <Field label="Name">
        <input value={nextName} disabled={editing} autoComplete="off" spellCheck={false} className={FIELD} onChange={(event) => setNextName(event.target.value)} />
      </Field>
      <Field label="Value">
        <textarea value={nextValue} rows={3} className={AREA} onChange={(event) => setNextValue(event.target.value)} />
      </Field>
    </FormDialog>
  );
}

export function SecretModal({
  name,
  busy,
  notice,
  onClose,
  onSubmit,
}: {
  name: string;
  busy: boolean;
  notice: string;
  onClose: () => void;
  onSubmit: (name: string, value: string) => void;
}) {
  const editing = Boolean(name);
  const [nextName, setNextName] = useState(name);
  const [nextValue, setNextValue] = useState("");
  const canSave = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(nextName.trim()) && nextValue.length > 0;
  return (
    <FormDialog
      title={editing ? "Rotate secret" : "Add secret"}
      subtitle={editing ? "Enter a new value. The current one is never shown." : "Stored by Cloudflare. The value is never shown again."}
      busy={busy}
      submitLabel="Save"
      submitDisabled={!canSave}
      notice={notice}
      onClose={onClose}
      onSubmit={() => onSubmit(nextName.trim(), nextValue)}
    >
      <Field label="Name">
        <input value={nextName} disabled={editing} autoComplete="off" spellCheck={false} className={FIELD} onChange={(event) => setNextName(event.target.value)} />
      </Field>
      <Field label={editing ? "New value" : "Value"}>
        <textarea value={nextValue} rows={3} className={AREA} onChange={(event) => setNextValue(event.target.value)} />
      </Field>
    </FormDialog>
  );
}

export function CronModal({
  expression,
  busy,
  notice,
  onClose,
  onSubmit,
  onDelete,
}: {
  expression: string;
  busy: boolean;
  notice: string;
  onClose: () => void;
  onSubmit: (expression: string) => void;
  onDelete?: () => void;
}) {
  const [next, setNext] = useState(expression);
  const valid = isCronExpression(next);
  return (
    <FormDialog
      title={expression ? "Edit cron" : "Add cron"}
      subtitle="Five-field expression in UTC. Needs a scheduled handler to run."
      alert={<OverwriteAlert />}
      busy={busy}
      submitLabel="Save"
      submitDisabled={!valid}
      notice={notice}
      deleteLabel={expression ? "Delete" : undefined}
      onDelete={onDelete}
      onClose={onClose}
      onSubmit={() => onSubmit(next.trim())}
    >
      <Field label="Expression">
        <input value={next} autoComplete="off" spellCheck={false} placeholder="0 * * * *" className={FIELD} onChange={(event) => setNext(event.target.value)} />
      </Field>
      <p className="text-[12px] text-hyper-subtle">{valid ? describeCron(next) : "Use five fields, like 0 * * * *."}</p>
    </FormDialog>
  );
}

const DEFAULT_RATE_LABEL = "RATE_LIMITER";

export function RateLimitModal({
  limits,
  busy,
  notice,
  onClose,
  onSubmit,
}: {
  limits: WorkerRateLimit[];
  busy: boolean;
  notice: string;
  onClose: () => void;
  onSubmit: (limits: { name: string; limit: number; period: number; namespaceId?: string }[]) => void;
}) {
  const initial = seedRateLimit(limits);
  const [label, setLabel] = useState(initial.label);
  const [ten, setTen] = useState(initial.ten);
  const [sixty, setSixty] = useState(initial.sixty);
  const binding = bindingFromLabel(label);
  const tenLimit = Number(ten.limit);
  const sixtyLimit = Number(sixty.limit);
  const tenOk = ten.on && Number.isInteger(tenLimit) && tenLimit >= 1;
  const sixtyOk = sixty.on && Number.isInteger(sixtyLimit) && sixtyLimit >= 1;
  const canSave = tenOk || sixtyOk;
  return (
    <FormDialog
      title="Rate limit"
      subtitle="Per-key limit, counted separately in each Cloudflare location."
      busy={busy}
      submitLabel="Save"
      submitDisabled={!canSave}
      notice={notice}
      onClose={onClose}
      onSubmit={() => {
        const both = ten.on && sixty.on;
        const next: { name: string; limit: number; period: number; namespaceId?: string }[] = [];
        if (ten.on && Number.isInteger(tenLimit) && tenLimit >= 1) {
          next.push({ name: periodBinding(binding, 10, both), limit: tenLimit, period: 10, namespaceId: ten.namespaceId });
        }
        if (sixty.on && Number.isInteger(sixtyLimit) && sixtyLimit >= 1) {
          next.push({ name: periodBinding(binding, 60, both), limit: sixtyLimit, period: 60, namespaceId: sixty.namespaceId });
        }
        onSubmit(next);
      }}
    >
      <Field label="Label" hint={`Used as env.${binding}`}>
        <input
          value={label}
          placeholder={DEFAULT_RATE_LABEL}
          autoComplete="off"
          spellCheck={false}
          className={INPUT}
          onChange={(event) => setLabel(event.target.value)}
        />
      </Field>
      <PeriodRow
        label="10 seconds"
        enabled={ten.on}
        limit={ten.limit}
        onEnabled={(on) => setTen((current) => ({ ...current, on }))}
        onLimit={(limit) => setTen((current) => ({ ...current, limit }))}
      />
      <PeriodRow
        label="60 seconds"
        enabled={sixty.on}
        limit={sixty.limit}
        onEnabled={(on) => setSixty((current) => ({ ...current, on }))}
        onLimit={(limit) => setSixty((current) => ({ ...current, limit }))}
      />
    </FormDialog>
  );
}

export function CpuModal({
  cpuMs,
  freeTier,
  busy,
  notice,
  onClose,
  onSubmit,
}: {
  cpuMs: number | null;
  freeTier: boolean;
  busy: boolean;
  notice: string;
  onClose: () => void;
  onSubmit: (cpuMs: number) => void;
}) {
  const [next, setNext] = useState(cpuMs != null ? String(cpuMs) : freeTier ? "10" : "30");
  const value = Number(next);
  const canSave = Number.isInteger(value) && value >= 5 && value <= 30_000;
  return (
    <FormDialog
      title="CPU max time"
      subtitle="Maximum CPU time per request."
      alert={
        freeTier ? (
          <ModalAlert title="Free plan allows 10 ms" body="Going over the limit throws error 1102." />
        ) : undefined
      }
      busy={busy}
      submitLabel="Save"
      submitDisabled={!canSave}
      notice={notice}
      onClose={onClose}
      onSubmit={() => onSubmit(value)}
    >
      <Field label="Milliseconds">
        <input value={next} inputMode="numeric" className={FIELD} onChange={(event) => setNext(event.target.value)} />
      </Field>
    </FormDialog>
  );
}

export function RuntimeModal({
  date,
  nodejs,
  busy,
  notice,
  onClose,
  onSubmit,
}: {
  date: string | null;
  nodejs: boolean;
  busy: boolean;
  notice: string;
  onClose: () => void;
  onSubmit: (date: string, nodejs: boolean) => void;
}) {
  const [nextDate, setNextDate] = useState(date || "");
  const [nextNode, setNextNode] = useState(nodejs);
  const canSave = /^\d{4}-\d{2}-\d{2}$/.test(nextDate.trim());
  return (
    <FormDialog
      title="Runtime"
      subtitle="Compatibility date and Node.js APIs."
      alert={<ModalAlert title="This can change Worker behavior" body="A different compatibility date may break APIs this Worker uses." />}
      busy={busy}
      submitLabel="Save"
      submitDisabled={!canSave}
      notice={notice}
      onClose={onClose}
      onSubmit={() => onSubmit(nextDate.trim(), nextNode)}
    >
      <Field label="Compatibility date">
        <input value={nextDate} placeholder="2024-09-23" autoComplete="off" className={FIELD} onChange={(event) => setNextDate(event.target.value)} />
      </Field>
      <div className="flex w-full items-center justify-between gap-3">
        <span className="text-[12px] font-medium text-hyper-ink">Node.js compatibility</span>
        <button
          type="button"
          role="switch"
          aria-checked={nextNode}
          className="defaults-switch"
          onClick={() => setNextNode((current) => !current)}
        />
      </div>
    </FormDialog>
  );
}

function OverwriteAlert() {
  return (
    <ModalAlert
      title="Deploys can overwrite this"
      body="A Wrangler or git deploy that includes a value here will overwrite it."
    />
  );
}

export function ModalAlert({
  title,
  body,
  tone = "warning",
}: {
  title: string;
  body: string;
  tone?: "warning" | "danger";
}) {
  const warning = tone === "warning";
  return (
    <div
      className={`flex w-full items-start gap-3 border-l-2 px-3.5 py-3 ${warning ? "border-hyper-warning bg-hyper-warning/[0.06]" : "border-hyper-danger bg-hyper-danger/[0.06]"}`}
    >
      <WarningIcon size={16} className={`mt-px shrink-0 ${warning ? "text-hyper-warning" : "text-hyper-danger"}`} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p className="text-[13px] font-medium text-hyper-ink">{title}</p>
        <p className="text-[12px] text-hyper-subtle">{body}</p>
      </div>
    </div>
  );
}

export function FormDialog({
  title,
  subtitle,
  alert,
  busy,
  submitLabel,
  submitDisabled,
  notice,
  deleteLabel,
  onDelete,
  onClose,
  onSubmit,
  children,
}: {
  title: string;
  subtitle: string;
  alert?: ReactNode;
  busy?: boolean;
  submitLabel: string;
  submitDisabled?: boolean;
  notice: string;
  deleteLabel?: string;
  onDelete?: () => void;
  onClose: () => void;
  onSubmit: () => void;
  children: ReactNode;
}) {
  const titleId = useId();
  const blocked = Boolean(busy || submitDisabled);
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      if (!busy) onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);
  return (
    <div className="fp-scrim z-50 flex items-start justify-center p-6" role="presentation" onClick={busy ? undefined : onClose}>
      <form
        role="dialog"
        aria-modal="true"
        aria-busy={busy || undefined}
        aria-labelledby={titleId}
        className="fp-modal mt-16 w-full max-w-[448px] shadow-[0_24px_64px_#000000CC]"
        onClick={(event) => event.stopPropagation()}
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          if (!blocked) onSubmit();
        }}
      >
        <div className="flex items-start gap-3 px-5 pt-[18px]">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <h2 id={titleId} className="text-[16px] font-semibold text-hyper-ink">
              {title}
            </h2>
            <p className="text-[13px] leading-5 text-hyper-subtle">{subtitle}</p>
          </div>
          <button type="button" className="flex size-7 shrink-0 items-center justify-center text-hyper-subtle" aria-label="Close" disabled={busy} onClick={onClose}>
            <XIcon size={16} />
          </button>
        </div>
        <div className="flex flex-col gap-4 px-5 pt-5 pb-6">
          {alert}
          {children}
          {notice ? <ModalAlert tone="danger" title="Couldn’t save" body={notice} /> : null}
        </div>
        <div className="flex items-center gap-2 border-t border-hyper-line bg-hyper-sidebar px-5 py-3">
          {deleteLabel && onDelete ? (
            <button type="button" className="text-[13px] font-medium text-hyper-danger" onClick={onDelete} disabled={busy}>
              {deleteLabel}
            </button>
          ) : null}
          <span className="flex-1" />
          <button type="button" className="fp-btn fp-btn-secondary h-[34px] px-3 text-[13px] font-medium" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="fp-btn fp-btn-primary h-[34px] px-3 text-[13px] font-medium" disabled={blocked} aria-busy={busy || undefined}>
            {busy ? <CircleNotchIcon size={14} className="fp-connect-spin" aria-hidden /> : null}
            {submitLabel}
          </button>
        </div>
      </form>
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="flex w-full flex-col gap-1.5">
      <span className="flex items-baseline justify-between gap-3">
        <span className="text-[12px] font-medium text-hyper-ink">{label}</span>
        {hint ? <span className="font-mono text-[11px] text-hyper-muted">{hint}</span> : null}
      </span>
      {children}
    </label>
  );
}

type PeriodDraft = { on: boolean; limit: string; namespaceId?: string };

function PeriodRow({
  label,
  enabled,
  limit,
  onEnabled,
  onLimit,
}: {
  label: string;
  enabled: boolean;
  limit: string;
  onEnabled: (on: boolean) => void;
  onLimit: (limit: string) => void;
}) {
  return (
    <div className="flex w-full items-center gap-3">
      <span className="w-[5.5rem] shrink-0 text-[12px] font-medium text-hyper-ink">{label}</span>
      <input
        value={limit}
        inputMode="numeric"
        disabled={!enabled}
        aria-label={`${label} requests`}
        className={`${INPUT} min-w-0 flex-1 ${enabled ? "" : "opacity-40"}`}
        onChange={(event) => onLimit(event.target.value)}
      />
      <button type="button" role="switch" aria-checked={enabled} aria-label={label} className="defaults-switch" onClick={() => onEnabled(!enabled)} />
    </div>
  );
}

function seedRateLimit(limits: WorkerRateLimit[]): { label: string; ten: PeriodDraft; sixty: PeriodDraft } {
  const tenRow = limits.find((row) => row.period === 10);
  const sixtyRow = limits.find((row) => row.period === 60) ?? (!tenRow ? limits[0] : undefined);
  const ten = tenRow ? { on: true, limit: String(tenRow.limit ?? 100), namespaceId: tenRow.namespaceId || undefined } : { on: false, limit: "100" };
  const sixty = sixtyRow && sixtyRow.period !== 10 ? { on: true, limit: String(sixtyRow.limit ?? 100), namespaceId: sixtyRow.namespaceId || undefined } : { on: limits.length === 0, limit: "100" };
  return { label: labelFromLimits(limits), ten, sixty };
}

function labelFromLimits(limits: WorkerRateLimit[]): string {
  const names = limits.map((row) => row.name.trim()).filter(Boolean);
  if (names.length === 0) return DEFAULT_RATE_LABEL;
  const stripped = names.map((name) => name.replace(/_10$|_60$/, ""));
  if (stripped.every((name) => name === stripped[0]) && stripped[0]) return stripped[0];
  return names[0] || DEFAULT_RATE_LABEL;
}

function bindingFromLabel(value: string): string {
  const compact = value
    .trim()
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/_+/g, "_")
    .toUpperCase();
  if (!compact) return DEFAULT_RATE_LABEL;
  const named = compact[0]?.match(/[A-Z]/) ? compact : `B_${compact}`;
  return named.slice(0, 64);
}

function periodBinding(base: string, period: 10 | 60, both: boolean): string {
  if (!both) return base;
  const suffix = period === 10 ? "_10" : "_60";
  return `${base.slice(0, 64 - suffix.length)}${suffix}`;
}

export function KebabMenu({
  label,
  disabled,
  items,
  onDelete,
}: {
  label: string;
  disabled?: boolean;
  items?: { label: string; icon?: ReactNode; danger?: boolean; onClick: () => void }[];
  onDelete?: () => void;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ top: 0, left: 0 });
  const itemCount = (items?.length ?? 0) + (onDelete ? 1 : 0);
  useEffect(() => {
    if (!open) return;
    function onDoc(event: MouseEvent) {
      const target = event.target as Node;
      if (buttonRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onDoc);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);
  useLayoutEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    const button = buttonRef.current;
    if (!menu || !button) return;
    const box = button.getBoundingClientRect();
    const width = menu.offsetWidth || 200;
    const height = menu.offsetHeight || 8 + 30 * itemCount;
    const pad = 8;
    const gap = 4;
    const left = Math.min(Math.max(pad, box.right - width), Math.max(pad, window.innerWidth - width - pad));
    let top = box.bottom + gap;
    if (top + height > window.innerHeight - pad) top = box.top - height - gap;
    top = Math.min(Math.max(pad, top), Math.max(pad, window.innerHeight - height - pad));
    setPos({ top, left });
  }, [open, itemCount]);
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="flex size-6 shrink-0 items-center justify-center text-hyper-subtle"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={(event) => {
          event.stopPropagation();
          if (open) {
            setOpen(false);
            return;
          }
          const box = buttonRef.current?.getBoundingClientRect();
          if (box) {
            const width = 200;
            const height = 8 + 30 * itemCount;
            const pad = 8;
            const gap = 4;
            const left = Math.min(Math.max(pad, box.right - width), Math.max(pad, window.innerWidth - width - pad));
            let top = box.bottom + gap;
            if (top + height > window.innerHeight - pad) top = box.top - height - gap;
            top = Math.min(Math.max(pad, top), Math.max(pad, window.innerHeight - height - pad));
            setPos({ top, left });
          }
          setOpen(true);
        }}
      >
        <DotsThreeVerticalIcon size={14} />
      </button>
      {open
        ? createPortal(
            <div
              ref={menuRef}
              role="menu"
              className="fixed z-[200] w-[200px] bg-hyper-base p-1 shadow-[0_16px_40px_#000000B3] outline outline-1 -outline-offset-1 outline-hyper-ring"
              style={{ top: pos.top, left: pos.left }}
            >
              {(items ?? []).map((item) => (
                <button
                  key={item.label}
                  type="button"
                  role="menuitem"
                  className={`flex h-[30px] w-full items-center gap-2 px-2 text-left text-[13px] ${item.danger ? "text-hyper-danger" : "text-hyper-ink"}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    setOpen(false);
                    item.onClick();
                  }}
                >
                  {item.icon}
                  {item.label}
                </button>
              ))}
              {onDelete ? (
                <button
                  type="button"
                  role="menuitem"
                  className="flex h-[30px] w-full items-center gap-2 px-2 text-left text-[13px] text-hyper-danger"
                  onClick={(event) => {
                    event.stopPropagation();
                    setOpen(false);
                    onDelete();
                  }}
                >
                  <TrashIcon size={14} />
                  Delete
                </button>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

export function ConfirmDialog({
  title,
  subtitle,
  busy,
  notice,
  onClose,
  onConfirm,
}: {
  title: string;
  subtitle: string;
  busy: boolean;
  notice: string;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const titleId = useId();
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      if (!busy) onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);
  return (
    <div className="fp-scrim z-50 flex items-start justify-center p-6" role="presentation">
      <div role="dialog" aria-modal="true" aria-busy={busy || undefined} aria-labelledby={titleId} className="fp-modal mt-16 w-full max-w-[400px] shadow-[0_24px_64px_#000000CC]">
        <div className="flex items-start gap-3 px-5 pt-[18px]">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <h2 id={titleId} className="text-[16px] font-semibold text-hyper-ink">
              {title}
            </h2>
            <p className="text-[13px] leading-5 text-hyper-subtle">{subtitle}</p>
          </div>
          <button type="button" className="flex size-7 shrink-0 items-center justify-center text-hyper-subtle" aria-label="Close" disabled={busy} onClick={onClose}>
            <XIcon size={16} />
          </button>
        </div>
        {notice ? (
          <div className="px-5 pt-5 pb-6">
            <ModalAlert tone="danger" title="Couldn’t delete" body={notice} />
          </div>
        ) : (
          <div className="h-5" />
        )}
        <div className="flex items-center gap-2 border-t border-hyper-line bg-hyper-sidebar px-5 py-3">
          <span className="flex-1" />
          <button type="button" className="fp-btn fp-btn-secondary h-[34px] px-3 text-[13px] font-medium" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="fp-btn h-[34px] bg-hyper-danger px-3 text-[13px] font-medium text-hyper-canvas" disabled={busy} aria-busy={busy || undefined} onClick={onConfirm}>
            {busy ? <CircleNotchIcon size={14} className="fp-connect-spin" aria-hidden /> : null}
            Delete
          </button>
        </div>
      </div>
    </div>
  );
}
