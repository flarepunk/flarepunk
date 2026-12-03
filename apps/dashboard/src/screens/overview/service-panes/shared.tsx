import { ArrowSquareOutIcon, CaretDownIcon, CheckIcon, CopySimpleIcon } from "@phosphor-icons/react";
import { useState, type ReactNode } from "react";
import type { Resource, Worker } from "../model.ts";
import type { SelectionView } from "../selection.ts";
import { KindIcon, Skeleton, StatusDot } from "../parts.tsx";
import { cloudflareDashUrl } from "../dash-url.ts";

export { KindIcon, Skeleton, StatusDot };

/** Small icon button that copies the full value (e.g. a resource ID) to the clipboard. */
export function CopyButton({ value, label = "ID", size = 11 }: { value: string | null | undefined; label?: string; size?: number }) {
  const [copied, setCopied] = useState(false);
  if (!value) return null;
  return (
    <button
      type="button"
      className={`shrink-0 ${copied ? "text-hyper-success" : "text-hyper-subtle hover:text-hyper-ink"}`}
      aria-label={copied ? "Copied" : `Copy ${label}`}
      title={copied ? "Copied" : `Copy ${label}`}
      onClick={(event) => {
        event.stopPropagation();
        void navigator.clipboard.writeText(value).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1200);
        });
      }}
    >
      {copied ? <CheckIcon size={size} /> : <CopySimpleIcon size={size} />}
    </button>
  );
}

/** Opens the resource in the Cloudflare dashboard (new tab). */
export function DashLink({ href, size = 12 }: { href?: string | null; size?: number }) {
  if (!href) return null;
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="shrink-0 text-hyper-subtle hover:text-hyper-ink"
      aria-label="Open in Cloudflare dashboard"
      title="Open in Cloudflare dashboard"
    >
      <ArrowSquareOutIcon size={size} />
    </a>
  );
}

/**
 * First row of every service pane's identity column: the resource name plus a
 * link out to the Cloudflare dashboard. Keep this consistent across panes.
 */
export function NameRow({ value, href, loading, label = "Name" }: { value: string; href?: string | null; loading?: boolean; label?: string }) {
  return (
    <li className="flex h-[27px] items-center justify-between gap-2 border-b border-hyper-line">
      <span className="shrink-0 text-[12px] text-hyper-subtle">{label}</span>
      {loading ? (
        <Skeleton className="h-3 w-24" />
      ) : (
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-mono text-[11px] font-medium text-hyper-ink" title={value || undefined}>
            {value || "—"}
          </span>
          <DashLink href={href} />
        </span>
      )}
    </li>
  );
}

/** Shortens long IDs for display; the copy button always copies the full value. */
export function shortId(id: string): string {
  if (id.length <= 16) return id;
  return `${id.slice(0, 8)}…${id.slice(-4)}`;
}

/** Second row of every identity column: the Cloudflare ID with a copy button. */
export function IdRow({ value, loading, label = "ID" }: { value: string | null | undefined; loading?: boolean; label?: string }) {
  return (
    <li className="flex h-[27px] items-center justify-between gap-2 border-b border-hyper-line">
      <span className="shrink-0 text-[12px] text-hyper-subtle">{label}</span>
      {loading && !value ? (
        <Skeleton className="h-3 w-24" />
      ) : (
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-mono text-[11px] font-medium text-hyper-ink" title={value || undefined}>
            {value ? shortId(value) : "—"}
          </span>
          <CopyButton value={value} label={label} />
        </span>
      )}
    </li>
  );
}

export type ResourceTab = "overview" | "runs" | "objects";

export type PaneHeader = {
  subtitle?: string;
  healthTone?: "ok" | "warning" | "danger";
  healthLabel?: string;
};

export type ServicePaneProps = {
  view: SelectionView;
  tab?: ResourceTab;
  resource: Resource;
  workers: Worker[];
  cloudOrigin: string;
  /** Connected Cloudflare account ID, for account-level services with no resource ID. */
  accountId?: string;
  preview: boolean;
  productionTarget: string | null;
  onRefresh?: () => void;
  // For panes whose health only exists after a fetch: pushes the shell subtitle + health chip.
  onHeader?: (next: PaneHeader | null) => void;
};

export function SectionHead({ title, aside }: { title: string; aside?: ReactNode }) {
  return (
    <div className="flex shrink-0 items-center justify-between gap-2">
      <h3 className="text-[11px] font-semibold tracking-[0.08em] text-hyper-subtle uppercase">{title}</h3>
      {aside}
    </div>
  );
}

export function LiveFact({ icon, label, value, tone }: { icon: ReactNode; label: string; value: string; tone?: "info" }) {
  return (
    <div className="flex items-center gap-2 text-[11px] leading-none">
      <span className="shrink-0 text-hyper-subtle">{icon}</span>
      <span className="w-14 shrink-0 text-hyper-subtle">{label}</span>
      <span className={`min-w-0 truncate ${tone === "info" ? "text-hyper-info" : "text-hyper-ink"}`}>{value}</span>
    </div>
  );
}

export function LiveFactSkeleton({ icon, label, valueClass }: { icon: ReactNode; label: string; valueClass: string }) {
  return (
    <div className="flex items-center gap-2 text-[11px] leading-none">
      <span className="shrink-0 text-hyper-muted">{icon}</span>
      <span className="w-14 shrink-0 text-hyper-muted">{label}</span>
      <Skeleton className={`h-3 ${valueClass}`} />
    </div>
  );
}

export function MetricStat({
  label,
  value,
  detail,
  warning,
  success,
  bar,
  loading,
}: {
  label: string;
  value: string;
  detail: string;
  warning?: boolean;
  success?: boolean;
  bar?: number;
  loading?: boolean;
}) {
  return (
    <div className="flex min-h-[97px] flex-col justify-center gap-1 bg-hyper-sidebar px-3 py-2">
      <span className="text-[11px] text-hyper-subtle">{label}</span>
      {loading ? (
        <>
          <Skeleton className="h-5 w-16" />
          <Skeleton className="h-[11px] w-[4.75rem]" />
        </>
      ) : (
        <>
          <span className={`text-[20px] leading-none font-semibold ${warning ? "text-hyper-warning" : "text-hyper-ink"}`}>{value}</span>
          {bar != null ? (
            <span className="relative mt-1 h-[3px] w-full bg-hyper-tint">
              <span className={`absolute inset-y-0 left-0 ${warning ? "bg-hyper-warning" : "bg-hyper-secondary"}`} style={{ width: `${bar}%` }} />
            </span>
          ) : null}
          <span className={`text-[11px] ${warning ? "text-hyper-warning" : success ? "text-hyper-success" : "text-hyper-subtle"}`}>{detail}</span>
        </>
      )}
    </div>
  );
}

export function SettingRow({
  label,
  value,
  on,
  toggle,
  toggleBusy,
  onToggle,
  onEdit,
  trailing,
}: {
  label: string;
  value?: string;
  on?: boolean;
  toggle?: boolean;
  toggleBusy?: boolean;
  onToggle?: (next: boolean) => void;
  onEdit?: () => void;
  trailing?: ReactNode;
}) {
  return (
    <li className="flex min-h-[27px] items-center justify-between gap-3">
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="truncate text-[12px] text-hyper-subtle">{label}</span>
      </span>
      <span className="flex shrink-0 items-center gap-1.5">
        {onToggle ? (
          <button
            type="button"
            role="switch"
            aria-checked={toggle === true}
            aria-label={label}
            disabled={toggleBusy}
            className="defaults-switch"
            onClick={() => onToggle(!(toggle === true))}
          />
        ) : onEdit ? (
          <button type="button" className="flex items-center gap-1.5 text-[11px] font-medium text-hyper-ink" onClick={onEdit}>
            {on != null ? <StatusDot className={on ? "bg-hyper-success" : "bg-hyper-muted"} /> : null}
            {value}
          </button>
        ) : (
          <span className="flex items-center gap-1.5 text-[11px] font-medium text-hyper-ink">
            {on != null ? <StatusDot className={on ? "bg-hyper-success" : "bg-hyper-muted"} /> : null}
            {value}
          </span>
        )}
        {trailing}
      </span>
    </li>
  );
}

export function SelectField({
  label,
  value,
  onChange,
  children,
  disabled,
  compact,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  children: ReactNode;
  disabled?: boolean;
  compact?: boolean;
}) {
  return (
    <label className={compact ? "relative inline-flex items-center" : "flex flex-col gap-1.5"}>
      <span className={compact ? "sr-only" : "text-[12px] font-medium text-hyper-ink"}>{label}</span>
      <span className="relative">
        <select
          className={
            compact
              ? "h-[28px] appearance-none bg-hyper-base py-0 pr-7 pl-2 text-[12px] text-hyper-ink outline outline-1 -outline-offset-[0.5px] outline-hyper-ring focus:outline-hyper-primary disabled:opacity-40"
              : "h-[34px] w-full appearance-none bg-hyper-base px-2.5 pr-8 text-[13px] text-hyper-ink outline outline-1 -outline-offset-[0.5px] outline-hyper-ring focus:outline-hyper-primary disabled:opacity-40"
          }
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
        >
          {children}
        </select>
        <CaretDownIcon
          size={compact ? 12 : 14}
          className={`pointer-events-none absolute top-1/2 -translate-y-1/2 text-hyper-subtle ${compact ? "right-2" : "right-2.5"}`}
          aria-hidden
        />
      </span>
    </label>
  );
}

function FactLine({ label, value, copy, href }: { label: string; value: string; copy?: string; href?: string | null }) {
  return (
    <li className="flex items-center gap-2">
      <span className="w-24 shrink-0 text-[11px] text-hyper-muted">{label}</span>
      <span className="min-w-0 truncate font-mono text-[11px] text-hyper-ink">{value}</span>
      <CopyButton value={copy} label={label} />
      <DashLink href={href} />
    </li>
  );
}

export function PaneNotImplemented({ view, resource, workers, label }: ServicePaneProps & { label: string }) {
  return (
    <div className="grid h-full grid-cols-1 divide-y divide-hyper-line overflow-y-auto lg:grid-cols-[20.5rem_minmax(18rem,1fr)_21.25rem] lg:divide-x lg:divide-y-0">
      <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
        <SectionHead title={label} />
        <div className="flex min-h-0 flex-col gap-2 border-l-2 border-hyper-primary pl-3">
          <span className="truncate text-[15px] font-semibold leading-none text-hyper-ink">{resource.name}</span>
          <span className="text-[12px] leading-snug text-hyper-subtle">This service's inspector pane is not implemented yet.</span>
          <span className="truncate text-[11px] text-hyper-muted">{view.subtitle}</span>
        </div>
      </div>
      <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
        <SectionHead title="Binding" />
        <ul className="flex min-h-0 flex-col gap-1.5">
          <FactLine label="Name" value={resource.name} href={cloudflareDashUrl(resource.kind, resource.resourceId)} />
          <FactLine label="Kind" value={resource.kind} />
          <FactLine label="Variable" value={resource.variable || "—"} />
          <FactLine label="Resource ID" value={resource.resourceId || "—"} copy={resource.resourceId} />
          <FactLine label="Summary" value={resource.summary} />
        </ul>
      </div>
      <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
        <SectionHead title={`Used by · ${workers.length}`} />
        <ul className="flex min-h-0 flex-col gap-1.5">
          {workers.length === 0 ? (
            <li className="text-[12px] text-hyper-subtle">Not bound to any Worker.</li>
          ) : (
            workers.map((worker) => (
              <li key={worker.script} className="truncate font-mono text-[11px] text-hyper-info">
                {worker.script}
              </li>
            ))
          )}
        </ul>
      </div>
    </div>
  );
}