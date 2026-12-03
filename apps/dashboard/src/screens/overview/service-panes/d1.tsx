import { ClockCounterClockwiseIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  connectD1Health,
  connectD1Replication,
  connectD1Restore,
  type D1Health,
  type D1Replication,
} from "../../../service-apis/d1.ts";
import { FormDialog, KebabMenu } from "./modal-shell.tsx";
import { IdRow, NameRow, SectionHead, Skeleton, type ServicePaneProps } from "./shared.tsx";
import { cloudflareDashUrl } from "../dash-url.ts";

const READ_DAY = 5_000_000;
const WRITE_DAY = 100_000;
const DB_CAP = 10 * 1024 ** 3;
const ACCOUNT_CAP = 1024 ** 4;
const ACCOUNT_DBS = 50_000;
const CHART_SKELETON = [42, 38, 33, 28, 26, 24, 27, 34, 46, 58, 68, 72, 78, 74, 70, 73, 86, 88, 82, 68, 60, 56, 48, 44];
const REGIONS: Record<string, string> = {
  ENAM: "ENAM · Ashburn",
  WNAM: "WNAM · Portland",
  WEUR: "WEUR · London",
  EEUR: "EEUR · Vienna",
  APAC: "APAC · Tokyo",
  OC: "OC · Sydney",
};

type StorageScope = "db" | "account";
type LatencyView = "p50" | "p95" | "p99";
type Modal = { kind: "restore" } | { kind: "replication"; enable: boolean } | { kind: "undo"; bookmark: string };

export function D1Pane({ resource, cloudOrigin, preview, productionTarget, onRefresh }: ServicePaneProps) {
  const resourceId = resource.resourceId ?? "";
  const writesAllowed = preview === false && cloudOrigin !== "" && resourceId !== "";
  const [health, setHealth] = useState<D1Health | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">(cloudOrigin && resourceId ? "loading" : "ready");
  const [notice, setNotice] = useState("");
  const [tick, setTick] = useState(0);
  const [storage, setStorage] = useState<StorageScope>("db");
  const [replication, setReplication] = useState<D1Replication | null>(null);
  const [toggleBusy, setToggleBusy] = useState(false);
  const [modal, setModal] = useState<Modal | null>(null);
  const [busy, setBusy] = useState(false);
  const [modalNotice, setModalNotice] = useState("");
  const [undoBookmark, setUndoBookmark] = useState<string | null>(null);
  const hasHealth = useRef(false);
  hasHealth.current = health != null;

  useEffect(() => {
    setHealth(null);
    setReplication(null);
    setNotice("");
    setModal(null);
    setUndoBookmark(null);
    setStorage("db");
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
    void connectD1Health(cloudOrigin, resourceId, controller.signal)
      .then((row) => {
        if (controller.signal.aborted) return;
        setHealth(row);
        setReplication(row.replication);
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
  const replicationMode = replication ?? live?.replication ?? null;

  async function saveReplication(mode: D1Replication) {
    if (!writesAllowed || toggleBusy) return;
    const previous = replicationMode;
    setToggleBusy(true);
    setModalNotice("");
    setNotice("");
    setReplication(mode);
    try {
      const result = await connectD1Replication(cloudOrigin, resourceId, mode);
      setReplication(result.mode);
      setModal(null);
    } catch (reason: unknown) {
      setReplication(previous);
      setModalNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
    } finally {
      setToggleBusy(false);
    }
  }

  async function restore(next: { timestamp?: string; bookmark?: string }) {
    if (!writesAllowed || busy) return;
    setBusy(true);
    setModalNotice("");
    try {
      const result = await connectD1Restore(cloudOrigin, resourceId, next);
      setUndoBookmark(result.previousBookmark);
      setModal(null);
      setNotice(result.previousBookmark ? "Database restored. You can undo this restore from Settings." : "Database restored.");
      setTick((current) => current + 1);
      onRefresh?.();
    } catch (reason: unknown) {
      setModalNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid h-full grid-cols-1 divide-y divide-hyper-line overflow-x-auto overflow-y-hidden lg:grid-cols-[18.75rem_minmax(18rem,1fr)_18.75rem] lg:divide-x lg:divide-y-0">
      <DatabaseColumn resourceName={resource.name} resourceId={resourceId} health={live} loading={loading} storage={storage} onStorage={setStorage} />
      <Last24Hours health={live} loading={loading} />
      <SettingsColumn
        health={live}
        loading={loading}
        replication={replicationMode}
        writesAllowed={writesAllowed}
        preview={preview}
        productionTarget={productionTarget}
        toggleBusy={toggleBusy}
        notice={notice}
        failed={status === "error"}
        onRetry={() => setTick((current) => current + 1)}
        undoBookmark={undoBookmark}
        onRestore={() => {
          setModalNotice("");
          setModal({ kind: "restore" });
        }}
        onUndo={() => {
          if (!undoBookmark) return;
          setModalNotice("");
          setModal({ kind: "undo", bookmark: undoBookmark });
        }}
        onToggle={(enable) => {
          if (!writesAllowed) return;
          setModalNotice("");
          setModal({ kind: "replication", enable });
        }}
      />
      {modal?.kind === "restore" && live ? (
        <RestoreModal
          earliest={live.earliestRestoreAt}
          days={live.timeTravelDays}
          busy={busy}
          notice={modalNotice}
          onClose={() => !busy && setModal(null)}
          onSubmit={(timestamp) => void restore({ timestamp })}
        />
      ) : null}
      {modal?.kind === "undo" ? (
        <FormDialog
          title="Undo restore?"
          subtitle="This puts the database back to the bookmark taken just before the last restore."
          busy={busy}
          submitLabel="Undo restore"
          notice={modalNotice}
          onClose={() => !busy && setModal(null)}
          onSubmit={() => void restore({ bookmark: modal.bookmark })}
        >
          <p className="text-[12px] leading-5 text-hyper-subtle">Anything written since that restore will be lost.</p>
        </FormDialog>
      ) : null}
      {modal?.kind === "replication" ? (
        <FormDialog
          title={modal.enable ? "Turn on read replication?" : "Turn off read replication?"}
          subtitle={
            modal.enable
              ? "Reads may be served from copies near your users and can be a few seconds behind."
              : "All reads will go to the main database."
          }
          busy={toggleBusy}
          submitLabel={modal.enable ? "Turn on" : "Turn off"}
          notice={modalNotice}
          onClose={() => !toggleBusy && setModal(null)}
          onSubmit={() => void saveReplication(modal.enable ? "auto" : "disabled")}
        >
          <p className="text-[12px] leading-5 text-hyper-subtle">Workers must use D1 Sessions for replicas to take effect.</p>
        </FormDialog>
      ) : null}
    </div>
  );
}

function DatabaseColumn({
  resourceName,
  resourceId,
  health,
  loading,
  storage,
  onStorage,
}: {
  resourceName: string;
  resourceId: string;
  health: D1Health | null;
  loading: boolean;
  storage: StorageScope;
  onStorage: (scope: StorageScope) => void;
}) {
  const dbBytes = health?.sizeBytes ?? null;
  const accountBytes = health?.accountSizeBytes ?? null;
  const used = storage === "db" ? dbBytes : accountBytes;
  const cap = storage === "db" ? DB_CAP : ACCOUNT_CAP;
  const percent = used != null ? (used / cap) * 100 : null;
  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden px-5 py-4">
      <SectionHead title="Database" />
      <ul className="flex shrink-0 flex-col">
        <NameRow value={health?.name || resourceName} href={cloudflareDashUrl("d1", resourceId)} loading={loading} />
        <IdRow value={resourceId || undefined} loading={loading} />
        <InfoRow label="Created" value={formatDate(health?.createdAt)} loading={loading} mono />
        <InfoRow label="Region" value={regionLabel(health?.region)} loading={loading} mono />
      </ul>
      <div className="h-1 shrink-0" />
      <SectionHead
        title="Storage"
        aside={
          <div className="flex gap-0.5 bg-hyper-base p-0.5 outline outline-1 -outline-offset-1 outline-hyper-ring">
            <ScopeTab label="This DB" current={storage === "db"} onClick={() => onStorage("db")} />
            <ScopeTab label="Account" current={storage === "account"} onClick={() => onStorage("account")} />
          </div>
        }
      />
      <div className="flex flex-col gap-2 bg-hyper-base p-3">
        {loading ? (
          <>
            <div className="flex items-end justify-between gap-2">
              <Skeleton className="h-5 w-24" />
              <Skeleton className="h-3 w-8" />
            </div>
            <Skeleton className="h-1.5 w-full" />
            <Skeleton className="h-3 w-40" />
          </>
        ) : (
          <>
            <div className="flex items-end justify-between gap-2">
              <span className="flex items-end gap-1.5">
                <span className="text-[20px] leading-none font-semibold text-hyper-ink">{used == null ? "—" : formatBytes(used)}</span>
                <span className="text-[12px] leading-[23px] text-hyper-subtle">/ {formatBytes(cap, 0)}</span>
              </span>
              <span className="font-mono text-[12px] font-semibold text-hyper-success">{percent == null ? "—" : `${percent.toFixed(1)}%`}</span>
            </div>
            <span className="relative h-1.5 w-full overflow-hidden rounded-sm bg-hyper-line">
              <span className="absolute inset-y-0 left-0 rounded-sm bg-hyper-success" style={{ width: `${Math.min(100, percent ?? 0)}%` }} />
            </span>
            {storage === "db" ? (
              <p className="text-[11px] leading-snug text-hyper-subtle">
                {`${health?.accountDatabases == null ? "—" : health.accountDatabases.toLocaleString()} of ${compactCount(ACCOUNT_DBS)} databases`}
              </p>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

function Last24Hours({ health, loading }: { health: D1Health | null; loading: boolean }) {
  const rowsRead = sum(health?.queries24h?.rowsRead);
  const rowsWritten = sum(health?.queries24h?.rowsWritten);
  const queries = health?.queriesToday;
  const prior = health?.queriesPrior;
  const queryDelta = queries != null && prior != null && prior > 0 ? ((queries - prior) / prior) * 100 : null;
  const readPct = rowsRead == null ? null : (rowsRead / READ_DAY) * 100;
  const writePct = rowsWritten == null ? null : (rowsWritten / WRITE_DAY) * 100;
  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
      <SectionHead title="Last 24 hours" />
      <div className="grid shrink-0 grid-cols-4 divide-x divide-hyper-line outline outline-1 -outline-offset-1 outline-hyper-line" aria-busy={loading}>
        <UsageStat label="Rows read" value={loading ? "—" : compactCount(rowsRead)} bar={readPct ?? undefined} barColor="bg-[#3DA9FC]" pct={readPct} detail="of 5M / day" loading={loading} />
        <UsageStat label="Rows written" value={loading ? "—" : compactCount(rowsWritten)} bar={writePct ?? undefined} barColor="bg-hyper-secondary" pct={writePct} detail="of 100K / day" loading={loading} />
        <UsageStat
          label="Queries"
          value={loading ? "—" : compactCount(queries)}
          detail={queryDelta == null ? (loading ? "—" : "No prior day") : `${queryDelta >= 0 ? "+" : ""}${queryDelta.toFixed(0)}% vs prior day`}
          loading={loading}
          success={queryDelta != null && queryDelta < 0}
        />
        <LatencyStat latency={health?.latency24h ?? null} loading={loading} />
      </div>
      <UsageChart reads={health?.queries24h?.reads ?? []} writes={health?.queries24h?.writes ?? []} loading={loading} />
    </div>
  );
}

function SettingsColumn({
  health,
  loading,
  replication,
  writesAllowed,
  preview,
  productionTarget,
  toggleBusy,
  notice,
  failed,
  onRetry,
  undoBookmark,
  onRestore,
  onUndo,
  onToggle,
}: {
  health: D1Health | null;
  loading: boolean;
  replication: D1Replication | null;
  writesAllowed: boolean;
  preview: boolean;
  productionTarget: string | null;
  toggleBusy: boolean;
  notice: string;
  failed?: boolean;
  onRetry?: () => void;
  undoBookmark: string | null;
  onRestore: () => void;
  onUndo: () => void;
  onToggle: (enable: boolean) => void;
}) {
  const replicaOn = replication === "auto";
  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden px-5 py-4">
      <SectionHead title="Settings" />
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
      {preview ? (
        <p className="text-[11px] leading-snug text-hyper-warning">
          Settings are read-only in preview{productionTarget ? ` · production ${productionTarget}` : "."}
        </p>
      ) : null}
      <ul className="flex min-h-0 flex-1 flex-col">
        <SettingBlock
          label="Time Travel retention"
          loading={loading}
          value={health ? `${health.timeTravelDays} days` : "—"}
        />
        <SettingBlock
          label="Point-in-time restore"
          hint={health?.earliestRestoreAt ? `Earliest ${formatUtc(health.earliestRestoreAt)}` : undefined}
          loading={loading}
          trailing={
            writesAllowed ? (
              <KebabMenu
                label="Restore actions"
                items={[
                  { label: "Restore…", icon: <ClockCounterClockwiseIcon size={14} />, onClick: onRestore },
                  ...(undoBookmark ? [{ label: "Undo last restore", icon: <ClockCounterClockwiseIcon size={14} />, onClick: onUndo }] : []),
                ]}
              />
            ) : undefined
          }
        />
        <SettingBlock
          label="Read replication"
          badge="Beta"
          hint={replicaOn ? "Auto · replicas near users" : "Off · primary only"}
          loading={loading}
          trailing={
            <button
              type="button"
              role="switch"
              aria-checked={replicaOn}
              aria-label="Read replication"
              disabled={!writesAllowed || toggleBusy || loading}
              className="defaults-switch"
              onClick={() => onToggle(!replicaOn)}
            />
          }
        />

      </ul>
    </div>
  );
}

function RestoreModal({
  earliest,
  days,
  busy,
  notice,
  onClose,
  onSubmit,
}: {
  earliest: string | null;
  days: number;
  busy: boolean;
  notice: string;
  onClose: () => void;
  onSubmit: (timestamp: string) => void;
}) {
  const min = toLocalInput(earliest);
  const max = toLocalInput(new Date().toISOString());
  const [value, setValue] = useState(max);
  return (
    <FormDialog
      title="Restore this database?"
      subtitle={`This replaces all current data with the copy from the time you pick. Anything written after that is lost. Time Travel keeps ${days} days.`}
      busy={busy}
      submitLabel="Restore"
      submitDisabled={!value}
      notice={notice}
      onClose={onClose}
      onSubmit={() => {
        const iso = fromLocalInput(value);
        if (iso) onSubmit(iso);
      }}
    >
      <label className="flex flex-col gap-1.5">
        <span className="text-[12px] font-medium text-hyper-ink">Restore to</span>
        <input
          type="datetime-local"
          className="h-[34px] w-full bg-hyper-canvas px-2.5 text-[13px] text-hyper-ink outline outline-1 -outline-offset-1 outline-hyper-ring focus:outline-hyper-primary"
          min={min}
          max={max}
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
      </label>
    </FormDialog>
  );
}

function InfoRow({ label, value, title, loading, mono }: { label: string; value: string; title?: string; loading?: boolean; mono?: boolean }) {
  return (
    <li className="flex h-[27px] items-center justify-between gap-2 border-b border-hyper-line">
      <span className="text-[12px] text-hyper-subtle">{label}</span>
      {loading ? (
        <Skeleton className="h-3 w-24" />
      ) : (
        <span className={`truncate text-[11px] font-medium text-hyper-ink ${mono ? "font-mono" : ""}`} title={title}>
          {value || "—"}
        </span>
      )}
    </li>
  );
}

function ScopeTab({ label, current, onClick }: { label: string; current: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      className={`px-2 py-0.5 text-[11px] ${current ? "bg-hyper-tint font-medium text-hyper-ink" : "font-normal text-hyper-subtle"}`}
      aria-pressed={current}
      onClick={onClick}
    >
      {label}
    </button>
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
  success,
}: {
  label: string;
  value: string;
  detail: string;
  bar?: number;
  barColor?: string;
  pct?: number | null;
  loading?: boolean;
  success?: boolean;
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
          <span className={`text-[11px] ${success ? "text-hyper-success" : "text-hyper-subtle"}`}>{detail}</span>
        </>
      )}
    </div>
  );
}

function LatencyStat({ latency, loading }: { latency: D1Health["latency24h"]; loading: boolean }) {
  const [view, setView] = useState<LatencyView>("p95");
  const value = latency ? latency[view] : null;
  const bars = latency?.bars[view] ?? [];
  return (
    <div className="flex min-h-[97px] flex-col justify-center gap-1.5 bg-hyper-sidebar px-3 py-2.5">
      <span className="flex items-center justify-between gap-1">
        <span className="text-[11px] text-hyper-subtle">Latency</span>
        <span className="flex gap-0.5 bg-hyper-base p-0.5 outline outline-1 -outline-offset-1 outline-hyper-ring">
          {(["p50", "p95", "p99"] as const).map((key) => (
            <button
              key={key}
              type="button"
              className={`px-1.5 py-px text-[10px] ${view === key ? "bg-hyper-tint font-medium text-hyper-ink" : "font-normal text-hyper-subtle"}`}
              aria-pressed={view === key}
              onClick={() => setView(key)}
            >
              {key}
            </button>
          ))}
        </span>
      </span>
      {loading ? (
        <>
          <Skeleton className="h-5 w-12" />
          <Skeleton className="h-6 w-full" />
        </>
      ) : (
        <>
          <span className="text-[20px] leading-none font-semibold text-hyper-ink">{value == null ? "—" : formatMs(value)}</span>
          <LatencyLine values={bars} />
        </>
      )}
    </div>
  );
}

function LatencyLine({ values }: { values: number[] }) {
  const bars = pad(values);
  const max = Math.max(1, ...bars);
  const points = bars
    .map((value, index) => {
      const x = bars.length === 1 ? 0 : (index / (bars.length - 1)) * 100;
      const y = 22 - (value / max) * 20;
      return `${x.toFixed(2)},${y.toFixed(2)}`;
    })
    .join(" ");
  return (
    <svg viewBox="0 0 100 24" className="h-6 w-full text-hyper-warning" aria-hidden preserveAspectRatio="none">
      <polyline fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" points={points} />
    </svg>
  );
}

function UsageChart({ reads, writes, loading }: { reads: number[]; writes: number[]; loading?: boolean }) {
  const req = pad(reads);
  const wrt = pad(writes);
  const max = Math.max(1, ...req.map((value, index) => value + wrt[index]));
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-hidden" aria-busy={loading}>
      <div className="flex shrink-0 gap-3.5 text-[11px] text-hyper-subtle">
        <Legend swatch="bg-[#3DA9FC]" label="Reads" />
        <Legend swatch="bg-hyper-secondary" label="Writes" />
      </div>
      <div className="flex min-h-0 flex-1 items-end gap-[3px]" role={loading ? "status" : undefined} aria-label={loading ? "Loading chart" : "Reads and writes over 24 hours"}>
        {(loading ? CHART_SKELETON : req).map((value, index) => {
          const write = loading ? Math.max(4, value / 6) : wrt[index];
          const read = loading ? value : req[index];
          const total = read + write;
          const height = loading ? value : Math.max(8, (total / max) * 100);
          return (
            <span key={index} className="flex min-w-0 flex-1 flex-col justify-end gap-px" style={{ height: `${height}%` }}>
              {write > 0 || loading ? (
                <span className={loading ? "fp-skeleton-rect w-full" : "w-full bg-hyper-secondary/70"} style={{ height: `${Math.max(4, (write / Math.max(total, 1)) * 100)}%` }} />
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

function SettingBlock({
  label,
  badge,
  hint,
  value,
  trailing,
  loading,
}: {
  label: string;
  badge?: string;
  hint?: string;
  value?: string;
  trailing?: ReactNode;
  loading?: boolean;
}) {
  return (
    <li className="flex min-h-[48px] items-center justify-between gap-2 border-b border-hyper-line py-2">
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[12px] text-hyper-ink">{label}</span>
          {badge ? (
            <span className="shrink-0 bg-hyper-info/10 px-1.5 py-px text-[10px] font-medium text-hyper-info outline outline-1 -outline-offset-1 outline-hyper-info/25">
              {badge}
            </span>
          ) : null}
        </span>
        {hint ? <span className="text-[11px] text-hyper-subtle">{hint}</span> : null}
      </span>
      {loading ? <Skeleton className="h-3 w-12" /> : trailing ? trailing : <span className="shrink-0 font-mono text-[11px] font-medium text-hyper-ink">{value}</span>}
    </li>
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

function formatUtc(value: string): string {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return value;
  const date = new Date(ms);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())} ${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())} UTC`;
}

function regionLabel(region: string | null | undefined): string {
  if (!region) return "—";
  return REGIONS[region.toUpperCase()] ?? region;
}

function formatBytes(bytes: number, digits?: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const places = digits ?? (value >= 10 ? 0 : 1);
  return `${value.toFixed(places).replace(/\.0$/, "")} ${units[unit]}`;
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

function formatMs(ms: number): string {
  if (ms >= 1000) return `${trimDecimal(ms / 1000)} s`;
  return `${Math.round(ms)} ms`;
}


function toLocalInput(iso: string | null): string {
  const ms = iso ? Date.parse(iso) : Date.now();
  const date = new Date(Number.isNaN(ms) ? Date.now() : ms);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function fromLocalInput(value: string): string | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function errorCopy(code: string): string {
  if (code === "reconnect") return "Reconnect Cloudflare to change this database.";
  if (code === "d1_unauthorized") return "Cloudflare refused the query. The connect grant needs D1 read.";
  if (code === "d1_write_unauthorized") return "Cloudflare refused the write. Reconnect so the grant includes D1 write.";
  if (code === "not_found") return "This database is not in the connected Worker scan.";
  if (code === "invalid_input") return "Check the time and try again.";
  if (code === "worker_not_selected") return "Choose a Worker on the Connect screen.";
  if (code === "not_connected") return "Connect Cloudflare and choose a Worker.";
  if (code === "cloudflare_request_failed") return "Couldn't load usage from Cloudflare.";
  return "Could not save that change.";
}
