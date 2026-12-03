import { CopySimpleIcon, GlobeSimpleIcon, LockSimpleIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { connectR2Health, connectR2Managed, type R2Health } from "../../../service-apis/r2.ts";
import { FormDialog } from "./modal-shell.tsx";
import { IdRow, NameRow, SectionHead, Skeleton, type ServicePaneProps } from "./shared.tsx";
import { cloudflareDashUrl } from "../dash-url.ts";

const CLASS_A_MONTH = 1_000_000;
const CLASS_B_MONTH = 10_000_000;
const FREE_STORAGE = 10 * 1024 ** 3;
const CHART_SKELETON = [42, 38, 33, 28, 26, 24, 27, 34, 46, 58, 68, 72, 78, 74, 70, 73, 86, 88, 82, 68, 60, 56, 48, 44];

type Modal = { kind: "enable" } | { kind: "disable" };

export function R2Pane({ resource, cloudOrigin, preview, productionTarget }: ServicePaneProps) {
  const resourceId = resource.resourceId ?? "";
  const writesAllowed = preview === false && cloudOrigin !== "" && resourceId !== "";
  const [health, setHealth] = useState<R2Health | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">(cloudOrigin && resourceId ? "loading" : "ready");
  const [notice, setNotice] = useState("");
  const [tick, setTick] = useState(0);
  const [publicOn, setPublicOn] = useState<boolean | null>(null);
  const [publicHost, setPublicHost] = useState<string | null>(null);
  const [toggleBusy, setToggleBusy] = useState(false);
  const [modal, setModal] = useState<Modal | null>(null);
  const [modalNotice, setModalNotice] = useState("");
  const hasHealth = useRef(false);
  hasHealth.current = health != null;

  useEffect(() => {
    setHealth(null);
    setPublicOn(null);
    setPublicHost(null);
    setNotice("");
    setModal(null);
    setStatus(cloudOrigin && resourceId ? "loading" : "ready");
  }, [cloudOrigin, resourceId]);

  useEffect(() => {
    if (!cloudOrigin || !resourceId) {
      setHealth(null);
      setStatus("ready");
      return;
    }
    const controller = new AbortController();
    if (!hasHealth.current) setStatus("loading");
    setNotice("");
    void connectR2Health(cloudOrigin, resourceId, controller.signal)
      .then((row) => {
        if (controller.signal.aborted) return;
        setHealth(row);
        setPublicOn(row.publicDev?.enabled ?? null);
        setPublicHost(row.publicDev?.domain ?? null);
        setStatus("ready");
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
        if (hasHealth.current) {
          setStatus("ready");
          return;
        }
        setHealth(null);
        setStatus("error");
      });
    return () => controller.abort();
  }, [cloudOrigin, resourceId, tick]);

  const loading = status === "loading" && !health;
  const live = health;
  const enabled = publicOn ?? live?.publicDev?.enabled ?? null;

  async function saveManaged(next: boolean) {
    if (!writesAllowed || toggleBusy) return;
    const previous = enabled;
    const previousHost = publicHost;
    setToggleBusy(true);
    setModalNotice("");
    setNotice("");
    setPublicOn(next);
    try {
      const result = await connectR2Managed(cloudOrigin, resourceId, next);
      setPublicOn(result.enabled);
      setPublicHost(result.domain);
      setModal(null);
    } catch (reason: unknown) {
      setPublicOn(previous);
      setPublicHost(previousHost);
      setModalNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
    } finally {
      setToggleBusy(false);
    }
  }

  return (
    <div className="grid h-full grid-cols-1 divide-y divide-hyper-line overflow-x-auto overflow-y-hidden lg:grid-cols-[18.75rem_minmax(18rem,1fr)_18.75rem] lg:divide-x lg:divide-y-0">
      <BucketColumn resourceName={resource.name} health={live} loading={loading} />
      <Last24Hours health={live} loading={loading} />
      <PublicAccessColumn
        health={live}
        loading={loading}
        enabled={enabled}
        host={publicHost ?? live?.publicDev?.domain ?? null}
        writesAllowed={writesAllowed}
        preview={preview}
        productionTarget={productionTarget}
        toggleBusy={toggleBusy}
        notice={notice}
        failed={status === "error"}
        onRetry={() => setTick((current) => current + 1)}
        onToggle={(next) => {
          if (!writesAllowed) return;
          setModalNotice("");
          setModal({ kind: next ? "enable" : "disable" });
        }}
      />
      {modal?.kind === "enable" ? (
        <FormDialog
          title="Turn on public development URL?"
          subtitle="Every object in this bucket becomes world-readable at the r2.dev host. It is rate-limited and not for production."
          busy={toggleBusy}
          submitLabel="Turn on"
          notice={modalNotice}
          onClose={() => !toggleBusy && setModal(null)}
          onSubmit={() => void saveManaged(true)}
        >
          <p className="text-[12px] leading-5 text-hyper-subtle">Disable later by typing “disallow”.</p>
        </FormDialog>
      ) : null}
      {modal?.kind === "disable" ? (
        <DisableModal
          busy={toggleBusy}
          notice={modalNotice}
          onClose={() => !toggleBusy && setModal(null)}
          onSubmit={() => void saveManaged(false)}
        />
      ) : null}
    </div>
  );
}

function BucketColumn({ resourceName, health, loading }: { resourceName: string; health: R2Health | null; loading: boolean }) {
  const used = health?.payloadSize ?? null;
  const account = health?.accountSizeBytes ?? null;
  const percent = account != null ? (account / FREE_STORAGE) * 100 : null;
  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden px-5 py-4">
      <SectionHead title="Bucket" />
      <ul className="flex shrink-0 flex-col">
        <NameRow value={health?.name || resourceName} href={cloudflareDashUrl("r2", health?.name || resourceName)} loading={loading} />
        <IdRow value={health?.name || resourceName} loading={loading} />
        <InfoRow label="Created" value={formatDate(health?.createdAt)} loading={loading} mono />
        <InfoRow label="Location" value={locationLabel(health?.location)} loading={loading} mono />
        <JurisdictionRow value={health?.jurisdiction ?? null} loading={loading} />
        <InfoRow label="Storage class" value={storageClassLabel(health?.storageClass ?? null)} loading={loading} />
        <InfoRow label="Objects" value={formatCount(health?.objectCount)} loading={loading} mono />
      </ul>
      <div className="h-0.5 shrink-0" />
      <SectionHead title="Storage" aside={<span className="font-mono text-[11px] font-medium text-hyper-subtle">max · 24h</span>} />
      <div className="flex flex-col gap-2 bg-hyper-base p-3">
        {loading ? (
          <>
            <div className="flex items-end justify-between gap-2">
              <Skeleton className="h-5 w-24" />
              <Skeleton className="h-3 w-8" />
            </div>
            <Skeleton className="h-1.5 w-full" />
            <Skeleton className="h-3 w-48" />
          </>
        ) : (
          <>
            <div className="flex items-end justify-between gap-2">
              <span className="flex items-end gap-1.5">
                <span className="text-[20px] leading-none font-semibold text-hyper-ink">{used == null ? "—" : formatBytes(used)}</span>
                <span className="text-[12px] leading-[23px] text-hyper-subtle">this bucket · no cap</span>
              </span>
              <span className="font-mono text-[12px] font-semibold text-hyper-warning">{percent == null ? "—" : `${Math.round(percent)}%`}</span>
            </div>
            <span className="relative h-1.5 w-full overflow-hidden rounded-sm bg-hyper-line">
              <span className="absolute inset-y-0 left-0 rounded-sm bg-hyper-warning" style={{ width: `${Math.min(100, percent ?? 0)}%` }} />
            </span>
            {account != null ? <p className="text-[11px] leading-snug text-hyper-subtle">Account {formatBytes(account)}</p> : null}
          </>
        )}
      </div>
    </div>
  );
}

function Last24Hours({ health, loading }: { health: R2Health | null; loading: boolean }) {
  const classA = sum(health?.ops24h?.classA);
  const classB = sum(health?.ops24h?.classB);
  const errors = health?.errors24h ?? null;
  const monthA = health?.month?.classA ?? null;
  const monthB = health?.month?.classB ?? null;
  const monthAPct = monthA == null ? null : (monthA / CLASS_A_MONTH) * 100;
  const monthBPct = monthB == null ? null : (monthB / CLASS_B_MONTH) * 100;
  const errorDetail =
    errors == null
      ? loading
        ? "—"
        : "Not reported by Cloudflare"
      : `${errors.user.toLocaleString()} user · ${errors.internal.toLocaleString()} internal`;
  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
      <SectionHead title="Last 24 hours" />
      <div className="grid shrink-0 grid-cols-5 divide-x divide-hyper-line outline outline-1 -outline-offset-1 outline-hyper-line" aria-busy={loading}>
        <UsageStat label="Class A" value={loading ? "—" : compactCount(classA)} detail="Put · List · Copy" loading={loading} />
        <UsageStat label="Class B" value={loading ? "—" : compactCount(classB)} detail="Get · Head" loading={loading} />
        <UsageStat
          label="Errors"
          value={loading ? "—" : errors == null ? "—" : compactCount(errors.total)}
          detail={errorDetail}
          loading={loading}
          danger={errors != null && errors.total > 0}
        />
        <UsageStat
          label="Class A · month"
          value={loading ? "—" : compactCount(monthA)}
          detail="of 1M / month"
          loading={loading}
          bar={monthAPct ?? undefined}
          barColor="bg-[#3DDC97]"
          pct={monthAPct}
        />
        <UsageStat
          label="Class B · month"
          value={loading ? "—" : compactCount(monthB)}
          detail="of 10M / month"
          loading={loading}
          bar={monthBPct ?? undefined}
          barColor="bg-[#3DDC97]"
          pct={monthBPct}
        />
      </div>
      <UsageChart classA={health?.ops24h?.classA ?? []} classB={health?.ops24h?.classB ?? []} errors={health?.ops24h?.errors ?? []} loading={loading} />
    </div>
  );
}

function PublicAccessColumn({
  health,
  loading,
  enabled,
  host,
  writesAllowed,
  preview,
  productionTarget,
  toggleBusy,
  notice,
  failed,
  onRetry,
  onToggle,
}: {
  health: R2Health | null;
  loading: boolean;
  enabled: boolean | null;
  host: string | null;
  writesAllowed: boolean;
  preview: boolean;
  productionTarget: string | null;
  toggleBusy: boolean;
  notice: string;
  failed?: boolean;
  onRetry?: () => void;
  onToggle: (next: boolean) => void;
}) {
  const on = enabled === true;
  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden px-5 py-4">
      <SectionHead title="Public access" />
      {notice ? (
        <p className="text-[11px] text-hyper-danger">
          {notice}
          {failed && onRetry ? (
            <>
              {" "}
              <button type="button" className="font-medium text-hyper-primary" onClick={onRetry}>
                Retry
              </button>
            </>
          ) : null}
        </p>
      ) : null}
      <div className="flex flex-col outline outline-1 -outline-offset-1 outline-hyper-line">
        <div className="flex items-center gap-3 px-3 py-2.5">
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-[13px] font-medium text-hyper-ink">Public development URL</span>
            <span className="text-[11px] text-hyper-subtle">r2.dev · rate-limited, not for production</span>
          </span>
          {loading ? (
            <Skeleton className="h-4 w-8" />
          ) : (
            <button
              type="button"
              role="switch"
              aria-checked={on}
              aria-label="Public development URL"
              disabled={!writesAllowed || toggleBusy || health?.publicDev == null}
              className="defaults-switch"
              onClick={() => onToggle(!on)}
            />
          )}
        </div>
        {on || loading ? (
          <div className="flex h-[31px] items-center justify-between gap-2 border-t border-hyper-line px-3">
            <span className="text-[12px] text-hyper-subtle">Host</span>
            {loading ? (
              <Skeleton className="h-3 w-28" />
            ) : (
              <HostValue host={host} />
            )}
          </div>
        ) : null}
        {on && !loading ? (
          <p className="flex items-start gap-2 bg-[#F5A5240F] px-2.5 py-1.5 text-[11px] leading-[15px] text-hyper-soft outline outline-1 -outline-offset-1 outline-[#F5A52433]">
            <GlobeSimpleIcon size={12} className="mt-px shrink-0 text-hyper-warning" />
            Every object is world-readable at this host. Disabling asks you to type “disallow”.
          </p>
        ) : null}
      </div>
      {health?.publicDev == null && !loading ? <p className="text-[11px] text-hyper-subtle">Not reported by Cloudflare</p> : null}
      <div className="min-h-0 flex-1" />
      {preview ? (
        <p className="flex items-center gap-2 bg-hyper-base px-2.5 py-1.5 text-[11px] text-hyper-subtle outline outline-1 -outline-offset-1 outline-hyper-line">
          <LockSimpleIcon size={12} className="shrink-0" />
          Preview · read-only, no writes{productionTarget ? ` · production ${productionTarget}` : ""}
        </p>
      ) : null}
    </div>
  );
}

function DisableModal({
  busy,
  notice,
  onClose,
  onSubmit,
}: {
  busy: boolean;
  notice: string;
  onClose: () => void;
  onSubmit: () => void;
}) {
  const [value, setValue] = useState("");
  const allowed = value.trim().toLowerCase() === "disallow";
  return (
    <FormDialog
      title="Turn off public development URL?"
      subtitle="Objects will no longer be reachable at the r2.dev host. Type “disallow” to confirm."
      busy={busy}
      submitLabel="Turn off"
      submitDisabled={!allowed}
      notice={notice}
      onClose={onClose}
      onSubmit={onSubmit}
    >
      <label className="flex flex-col gap-1.5">
        <span className="text-[12px] font-medium text-hyper-ink">Type disallow</span>
        <input
          value={value}
          autoComplete="off"
          spellCheck={false}
          className="h-[34px] w-full bg-hyper-canvas px-2.5 text-[13px] text-hyper-ink outline outline-1 -outline-offset-1 outline-hyper-ring focus:outline-hyper-primary"
          onChange={(event) => setValue(event.target.value)}
        />
      </label>
    </FormDialog>
  );
}

function HostValue({ host }: { host: string | null }) {
  const [copied, setCopied] = useState(false);
  if (!host) return <span className="font-mono text-[11px] font-medium text-hyper-ink">—</span>;
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className="truncate font-mono text-[11px] font-medium text-hyper-ink" title={host}>
        {shortHost(host)}
      </span>
      <button
        type="button"
        className="shrink-0 text-hyper-subtle hover:text-hyper-ink"
        aria-label={copied ? "Copied" : "Copy host"}
        onClick={() => {
          void navigator.clipboard.writeText(host).then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1200);
          });
        }}
      >
        <CopySimpleIcon size={11} />
      </button>
    </span>
  );
}

function InfoRow({ label, value, loading, mono }: { label: string; value: string; loading?: boolean; mono?: boolean }) {
  return (
    <li className="flex h-[27px] items-center justify-between gap-2 border-b border-hyper-line">
      <span className="text-[12px] text-hyper-subtle">{label}</span>
      {loading ? (
        <Skeleton className="h-3 w-24" />
      ) : (
        <span className={`truncate text-[11px] font-medium text-hyper-ink ${mono ? "font-mono" : ""}`}>{value || "—"}</span>
      )}
    </li>
  );
}

function JurisdictionRow({ value, loading }: { value: string | null; loading: boolean }) {
  return (
    <li className="flex h-[31px] items-center justify-between gap-2 border-b border-hyper-line">
      <span className="text-[12px] text-hyper-subtle">Jurisdiction</span>
      {loading ? (
        <Skeleton className="h-4 w-8" />
      ) : value ? (
        <span className="bg-hyper-tint px-[6px] py-[2px] font-mono text-[11px] font-medium text-hyper-ink">{value}</span>
      ) : (
        <span className="font-mono text-[11px] font-medium text-hyper-ink">—</span>
      )}
    </li>
  );
}

function UsageStat({
  label,
  value,
  detail,
  bar,
  barColor,
  pct,
  loading,
  danger,
}: {
  label: string;
  value: string;
  detail: string;
  bar?: number;
  barColor?: string;
  pct?: number | null;
  loading?: boolean;
  danger?: boolean;
}) {
  return (
    <div className="flex min-h-[97px] flex-col justify-center gap-1.5 bg-hyper-sidebar px-3 py-2.5">
      <span className="text-[11px] text-hyper-subtle">{label}</span>
      {loading ? (
        <>
          <Skeleton className="h-5 w-16" />
          <Skeleton className="h-[11px] w-[4.75rem]" />
        </>
      ) : (
        <>
          <span className="text-[20px] leading-none font-semibold text-hyper-ink">{value}</span>
          {bar != null ? (
            <span className="flex items-center gap-1.5">
              <span className="relative h-1 min-w-0 flex-1 overflow-hidden rounded-sm bg-hyper-line">
                <span className={`absolute inset-y-0 left-0 rounded-sm ${barColor ?? "bg-hyper-secondary"}`} style={{ width: `${Math.min(100, bar)}%` }} />
              </span>
              <span className="font-mono text-[10px] font-medium text-hyper-soft">{pct == null ? "—" : `${Math.round(pct)}%`}</span>
            </span>
          ) : null}
          <span className={`text-[11px] ${danger ? "text-hyper-danger" : "text-hyper-subtle"}`}>{detail}</span>
        </>
      )}
    </div>
  );
}

function UsageChart({
  classA,
  classB,
  errors,
  loading,
}: {
  classA: number[];
  classB: number[];
  errors: number[];
  loading?: boolean;
}) {
  const a = pad(classA);
  const b = pad(classB);
  const err = pad(errors);
  const max = Math.max(1, ...a.map((value, index) => value + b[index] + err[index]));
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-hidden" aria-busy={loading}>
      <div className="flex shrink-0 gap-3.5 text-[11px] text-hyper-subtle">
        <Legend swatch="bg-[#A64DFF]" label="Class A" />
        <Legend swatch="bg-[#3DA9FC]" label="Class B" />
        <Legend swatch="bg-[#FF4D4D]" label="Errors" />
      </div>
      <div className="flex min-h-0 flex-1 items-end gap-[3px]" role={loading ? "status" : undefined} aria-label={loading ? "Loading chart" : "Class A, Class B, and errors over 24 hours"}>
        {(loading ? CHART_SKELETON : a).map((value, index) => {
          const write = loading ? Math.max(4, value / 8) : a[index];
          const read = loading ? value : b[index];
          const fail = loading ? 0 : err[index];
          const total = write + read + fail;
          const height = loading ? value : Math.max(8, (total / max) * 100);
          return (
            <span key={index} className="flex min-w-0 flex-1 flex-col justify-end gap-px" style={{ height: `${height}%` }}>
              {fail > 0 ? <span className="w-full bg-[#FF4D4D]" style={{ height: `${Math.max(2, (fail / Math.max(total, 1)) * 100)}%` }} /> : null}
              {write > 0 || loading ? (
                <span className={loading ? "fp-skeleton-rect w-full" : "w-full bg-[#A64DFFB3]"} style={{ height: `${Math.max(3, (write / Math.max(total, 1)) * 100)}%` }} />
              ) : null}
              <span className={loading ? "fp-skeleton-rect w-full flex-1" : "w-full flex-1 bg-[#3DA9FC8C]"} />
            </span>
          );
        })}
      </div>
      <div className="flex shrink-0 justify-between text-[10px] text-hyper-muted">
        <span>24h ago</span>
        <span>18h</span>
        <span>12h</span>
        <span>6h</span>
        <span>Now</span>
      </div>
    </div>
  );
}

function Legend({ swatch, label }: { swatch: string; label: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className={`size-2 ${swatch}`} />
      {label}
    </span>
  );
}

function pad(values: number[]): number[] {
  const next = values.slice(-24);
  while (next.length < 24) next.unshift(0);
  return next;
}

function sum(values: number[] | undefined): number | null {
  if (!values) return null;
  return values.reduce((total, value) => total + value, 0);
}

function formatDate(value: string | null | undefined): string {
  if (!value) return "—";
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return "—";
  return new Date(ms).toISOString().slice(0, 10);
}

function locationLabel(value: string | null | undefined): string {
  if (!value) return "—";
  return `${value.toLowerCase()} · hint`;
}

function storageClassLabel(value: string | null): string {
  if (!value) return "—";
  if (value === "InfrequentAccess") return "Infrequent Access";
  if (value.toLowerCase() === "standard") return "Standard";
  return value;
}

function formatCount(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return value.toLocaleString();
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const places = value >= 10 ? 0 : 2;
  return `${value.toFixed(places).replace(/\.0+$/, "")} ${units[unit]}`;
}

function compactCount(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  if (value >= 1_000_000) return `${trimDecimal(value / 1_000_000)}M`;
  if (value >= 10_000) return `${Math.round(value / 1000)}K`;
  if (value >= 1000) return `${trimDecimal(value / 1000)}K`;
  return value.toLocaleString();
}

function trimDecimal(value: number): string {
  return value.toFixed(value >= 10 ? 0 : 1).replace(/\.0$/, "");
}

function shortHost(host: string): string {
  const suffix = ".r2.dev";
  if (host.endsWith(suffix)) {
    const sub = host.slice(0, -suffix.length);
    if (sub.length > 12) return `${sub.slice(0, 8)}…${sub.slice(-3)}${suffix}`;
  }
  return host;
}

function errorCopy(code: string): string {
  if (code === "reconnect") return "Reconnect Cloudflare to change this bucket.";
  if (code === "r2_unauthorized") return "Cloudflare refused the query. The connect grant needs R2 read.";
  if (code === "r2_write_unauthorized") return "Cloudflare refused the write. Reconnect so the grant includes R2 write.";
  if (code === "not_found") return "This bucket is not in the connected Worker scan.";
  if (code === "invalid_input") return "Check the bucket name and try again.";
  if (code === "worker_not_selected") return "Choose a Worker on the Connect screen.";
  if (code === "not_connected") return "Connect Cloudflare and choose a Worker.";
  if (code === "cloudflare_request_failed") return "Couldn't load usage from Cloudflare.";
  return "Could not save that change.";
}
