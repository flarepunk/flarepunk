import { useEffect, useRef, useState } from "react";
import { connectKvHealth, type KvHealth } from "../../../service-apis/kv.ts";
import { IdRow, NameRow, SectionHead, Skeleton, type ServicePaneProps } from "./shared.tsx";
import { cloudflareDashUrl } from "../dash-url.ts";

const READ_DAY = 100_000;
const WRITE_DAY = 1_000;
const DELETE_DAY = 1_000;
const LIST_DAY = 1_000;
const NS_CAP = 1024 ** 3;
const ACCOUNT_CAP = 1024 ** 3;
const CHART_SKELETON = [42, 38, 33, 28, 26, 24, 27, 34, 46, 58, 68, 72, 78, 74, 70, 73, 86, 88, 82, 68, 60, 56, 48, 44];

type StorageScope = "ns" | "account";

export function KvPane({ resource, cloudOrigin, preview, productionTarget }: ServicePaneProps) {
  const resourceId = resource.resourceId ?? "";
  const [health, setHealth] = useState<KvHealth | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">(cloudOrigin && resourceId ? "loading" : "ready");
  const [notice, setNotice] = useState("");
  const [tick, setTick] = useState(0);
  const [storage, setStorage] = useState<StorageScope>("ns");
  const hasHealth = useRef(false);
  hasHealth.current = health != null;

  useEffect(() => {
    setHealth(null);
    setNotice("");
    setStorage("ns");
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
    void connectKvHealth(cloudOrigin, resourceId, controller.signal)
      .then((row) => {
        if (controller.signal.aborted) return;
        setHealth(row);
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
  const showFailed = loading || live?.failures24h != null;
  const showHit = loading || live?.readHit24h?.rate != null;
  const showHealth = showFailed || showHit || notice !== "" || preview;

  return (
    <div
      className={`grid h-full grid-cols-1 divide-y divide-hyper-line overflow-x-auto overflow-y-hidden lg:divide-x lg:divide-y-0 ${showHealth ? "lg:grid-cols-[18.75rem_minmax(18rem,1fr)_18.75rem]" : "lg:grid-cols-[18.75rem_minmax(18rem,1fr)]"}`}
    >
      <NamespaceColumn
        resourceName={resource.name}
        resourceId={resourceId}
        health={live}
        loading={loading}
        storage={storage}
        onStorage={setStorage}
      />
      <Last24Hours health={live} loading={loading} />
      {showHealth ? (
        <HealthColumn
          health={live}
          loading={loading}
          showFailed={showFailed}
          showHit={showHit}
          preview={preview}
          productionTarget={productionTarget}
          notice={notice}
          failed={status === "error"}
          onRetry={() => setTick((current) => current + 1)}
        />
      ) : null}
    </div>
  );
}

function NamespaceColumn({
  resourceName,
  resourceId,
  health,
  loading,
  storage,
  onStorage,
}: {
  resourceName: string;
  resourceId: string;
  health: KvHealth | null;
  loading: boolean;
  storage: StorageScope;
  onStorage: (scope: StorageScope) => void;
}) {
  const nsBytes = health?.byteCount ?? null;
  const accountBytes = health?.accountByteCount ?? null;
  const used = storage === "ns" ? nsBytes : accountBytes;
  const cap = storage === "ns" ? NS_CAP : ACCOUNT_CAP;
  const percent = used != null ? (used / cap) * 100 : null;
  const keys = storage === "ns" ? health?.keyCount : health?.accountKeyCount;
  const avg = used != null && keys != null && keys > 0 ? used / keys : null;
  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden px-5 py-4">
      <SectionHead title="Namespace" />
      <ul className="flex shrink-0 flex-col">
        <NameRow value={health?.name || resourceName} href={cloudflareDashUrl("kv", resourceId)} loading={loading} />
        <IdRow value={resourceId || undefined} loading={loading} />
        <InfoRow label="Keys" value={formatCount(health?.keyCount)} loading={loading} mono />
        <InfoRow label="Created" value={formatDate(health?.createdAt)} loading={loading} mono />
      </ul>
      <div className="h-1 shrink-0" />
      <SectionHead
        title="Storage"
        aside={
          <div className="flex gap-0.5 bg-hyper-base p-0.5 outline outline-1 -outline-offset-1 outline-hyper-ring">
            <ScopeTab label="This DB" current={storage === "ns"} onClick={() => onStorage("ns")} />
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
            {avg != null ? <p className="text-[11px] leading-snug text-hyper-subtle">avg value {formatBytes(avg)}</p> : null}
          </>
        )}
      </div>
    </div>
  );
}

function Last24Hours({ health, loading }: { health: KvHealth | null; loading: boolean }) {
  const reads = sum(health?.ops24h?.reads);
  const writes = sum(health?.ops24h?.writes);
  const deletes = sum(health?.ops24h?.deletes);
  const lists = sum(health?.ops24h?.lists);
  const readPct = reads == null ? null : (reads / READ_DAY) * 100;
  const writePct = writes == null ? null : (writes / WRITE_DAY) * 100;
  const deletePct = deletes == null ? null : (deletes / DELETE_DAY) * 100;
  const listPct = lists == null ? null : (lists / LIST_DAY) * 100;
  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
      <SectionHead title="Last 24 hours" />
      <div className="grid shrink-0 grid-cols-4 divide-x divide-hyper-line outline outline-1 -outline-offset-1 outline-hyper-line" aria-busy={loading}>
        <UsageStat label="Reads" value={loading ? "—" : compactCount(reads)} bar={readPct ?? undefined} barColor="bg-[#3DA9FC]" pct={readPct} detail="of 100K / day" loading={loading} />
        <UsageStat label="Writes" value={loading ? "—" : compactCount(writes)} bar={writePct ?? undefined} barColor="bg-hyper-secondary" pct={writePct} detail="of 1K / day" loading={loading} />
        <UsageStat label="Deletes" value={loading ? "—" : compactCount(deletes)} bar={deletePct ?? undefined} barColor="bg-hyper-warning" pct={deletePct} detail="of 1K / day" loading={loading} />
        <UsageStat label="Lists" value={loading ? "—" : compactCount(lists)} bar={listPct ?? undefined} barColor="bg-hyper-success" pct={listPct} detail="of 1K / day" loading={loading} />
      </div>
      <UsageChart
        reads={health?.ops24h?.reads ?? []}
        writes={health?.ops24h?.writes ?? []}
        failed={health?.ops24h?.failed ?? null}
        loading={loading}
      />
    </div>
  );
}

function HealthColumn({
  health,
  loading,
  showFailed,
  showHit,
  preview,
  productionTarget,
  notice,
  failed,
  onRetry,
}: {
  health: KvHealth | null;
  loading: boolean;
  showFailed: boolean;
  showHit: boolean;
  preview: boolean;
  productionTarget: string | null;
  notice: string;
  failed?: boolean;
  onRetry?: () => void;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden px-5 py-4">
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
          This namespace is read-only in preview{productionTarget ? ` · production ${productionTarget}` : "."}
        </p>
      ) : null}
      {showFailed ? <FailedCard health={health} loading={loading} /> : null}
      {showHit ? <HitCard health={health} loading={loading} /> : null}
    </div>
  );
}

function FailedCard({ health, loading }: { health: KvHealth | null; loading: boolean }) {
  const row = health?.failures24h ?? null;
  const delta = row && row.prior != null ? row.total - row.prior : null;
  return (
    <div className="flex flex-col gap-2">
      <SectionHead title="Failed operations · 24h" />
      <div className="flex flex-col gap-2 bg-hyper-base p-3" aria-busy={loading}>
        {loading ? (
          <>
            <div className="flex items-end justify-between gap-2">
              <Skeleton className="h-5 w-24" />
              <Skeleton className="h-4 w-16" />
            </div>
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-3 w-40" />
          </>
        ) : row == null ? (
          <p className="text-[12px] leading-5 text-hyper-subtle">Not reported by Cloudflare</p>
        ) : (
          <>
            <div className="flex items-end justify-between gap-2">
              <span className="flex items-end gap-1.5">
                <span className="text-[20px] leading-none font-semibold text-hyper-ink">{compactCount(row.total)}</span>
                <span className="text-[11px] leading-[22px] text-hyper-subtle">failed ops</span>
              </span>
              {delta != null && delta !== 0 ? <TrendBadge value={delta} danger={delta > 0} label={`${delta > 0 ? "+" : ""}${compactCount(Math.abs(delta))} vs prior`} /> : null}
            </div>
            <SparkBars values={row.bars} color="bg-hyper-danger" />
            {row.latest ? <p className="text-[11px] leading-snug text-hyper-subtle">Mostly {row.latest}</p> : null}
          </>
        )}
      </div>
    </div>
  );
}

function HitCard({ health, loading }: { health: KvHealth | null; loading: boolean }) {
  const row = health?.readHit24h ?? null;
  const rate = row?.rate ?? null;
  const prior = row?.prior ?? null;
  const pts = rate != null && prior != null ? (rate - prior) * 100 : null;
  const cold = rate != null ? 1 - rate : null;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden">
      <SectionHead title="Read hit rate · 24h" />
      <div className="flex min-h-0 flex-col gap-2 bg-hyper-base p-3" aria-busy={loading}>
        {loading ? (
          <>
            <div className="flex items-end justify-between gap-2">
              <Skeleton className="h-5 w-24" />
              <Skeleton className="h-4 w-16" />
            </div>
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-3 w-48" />
          </>
        ) : rate == null || !row ? (
          <p className="text-[12px] leading-5 text-hyper-subtle">
            {row?.latencyMs != null ? `Avg ${formatMs(row.latencyMs)}. Hit rate not reported by Cloudflare.` : "Not reported by Cloudflare"}
          </p>
        ) : (
          <>
            <div className="flex items-end justify-between gap-2">
              <span className="flex items-end gap-1.5">
                <span className="text-[20px] leading-none font-semibold text-hyper-ink">{(rate * 100).toFixed(1)}%</span>
                <span className="text-[11px] leading-[22px] text-hyper-subtle">hot reads</span>
              </span>
              {pts != null && Math.abs(pts) >= 0.05 ? (
                <TrendBadge value={pts} danger={pts < 0} label={`${pts > 0 ? "+" : ""}${pts.toFixed(1)} pts vs prior`} />
              ) : null}
            </div>
            <SparkBars values={row.bars.map((value) => value * 100)} color="bg-[#3DA9FC]" fill />
            {hitHint(cold, row.latencyMs) ? <p className="text-[11px] leading-snug text-hyper-subtle">{hitHint(cold, row.latencyMs)}</p> : null}
          </>
        )}
      </div>
    </div>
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
}: {
  label: string;
  value: string;
  detail: string;
  bar?: number;
  barColor?: string;
  pct?: number | null;
  loading?: boolean;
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
          <span className="text-[11px] text-hyper-subtle">{detail}</span>
        </>
      )}
    </div>
  );
}

function UsageChart({ reads, writes, failed, loading }: { reads: number[]; writes: number[]; failed: number[] | null; loading?: boolean }) {
  const req = pad(reads);
  const wrt = pad(writes);
  const fail = failed ? pad(failed) : null;
  const max = Math.max(1, ...req.map((value, index) => value + wrt[index] + (fail?.[index] ?? 0)));
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-hidden" aria-busy={loading}>
      <div className="flex shrink-0 gap-3.5 text-[11px] text-hyper-subtle">
        <Legend swatch="bg-[#3DA9FC]" label="Reads" />
        <Legend swatch="bg-hyper-secondary" label="Writes" />
        {fail ? <Legend swatch="bg-hyper-danger" label="Failed" /> : null}
      </div>
      <div className="flex min-h-0 flex-1 items-end gap-[3px]" role={loading ? "status" : undefined} aria-label={loading ? "Loading chart" : "Reads, writes, and failed operations over 24 hours"}>
        {(loading ? CHART_SKELETON : req).map((value, index) => {
          const write = loading ? Math.max(4, value / 6) : wrt[index];
          const read = loading ? value : req[index];
          const failValue = loading ? Math.max(2, value / 12) : (fail?.[index] ?? 0);
          const total = read + write + failValue;
          const height = loading ? value : Math.max(8, (total / max) * 100);
          return (
            <span key={index} className="flex min-w-0 flex-1 flex-col justify-end gap-px" style={{ height: `${height}%` }}>
              {failValue > 0 || loading ? (
                <span className={loading ? "fp-skeleton-rect w-full" : "w-full bg-hyper-danger"} style={{ height: `${Math.max(4, (failValue / Math.max(total, 1)) * 100)}%` }} />
              ) : null}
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

function SparkBars({ values, color, fill }: { values: number[]; color: string; fill?: boolean }) {
  const bars = pad(values);
  const max = Math.max(1, ...bars);
  return (
    <div className="flex h-8 items-end gap-px" aria-hidden>
      {bars.map((value, index) => (
        <span
          key={index}
          className={`min-w-0 flex-1 ${value > 0 ? color : "bg-hyper-line"}`}
          style={{ height: `${fill ? Math.max(8, (value / Math.max(max, 1)) * 100) : value > 0 ? Math.max(12, (value / max) * 100) : 8}%` }}
        />
      ))}
    </div>
  );
}

function TrendBadge({ value, danger, label }: { value: number; danger: boolean; label: string }) {
  return (
    <span
      className={`flex shrink-0 items-center gap-1 px-1.5 py-px text-[10px] font-medium outline outline-1 -outline-offset-1 ${
        danger ? "bg-hyper-danger/10 text-hyper-danger outline-hyper-danger/25" : "bg-hyper-success/10 text-hyper-success outline-hyper-success/25"
      }`}
    >
      {value > 0 ? "↗" : "↘"} {label}
    </span>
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

function formatCount(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return value.toLocaleString();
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




function hitHint(cold: number | null, latencyMs: number | null): string {
  const parts: string[] = [];
  if (cold != null) parts.push(`Cold reads ${(cold * 100).toFixed(1)}%`);
  if (latencyMs != null) parts.push(`avg ${formatMs(latencyMs)} from central store`);
  return parts.join(" · ");
}

function errorCopy(code: string): string {
  if (code === "reconnect") return "Reconnect Cloudflare to see this namespace.";
  if (code === "kv_unauthorized" || code === "kv_write_unauthorized") return "Cloudflare refused the query. The connect grant needs KV read.";
  if (code === "not_found") return "This namespace is not in the connected Worker scan.";
  if (code === "invalid_input") return "That namespace id is not valid.";
  if (code === "worker_not_selected") return "Choose a Worker on the Connect screen.";
  if (code === "not_connected") return "Connect Cloudflare and choose a Worker.";
  if (code === "cloudflare_request_failed") return "Couldn't load usage from Cloudflare.";
  return "Could not load that namespace.";
}
