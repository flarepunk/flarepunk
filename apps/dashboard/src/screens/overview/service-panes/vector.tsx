import { useEffect, useRef, useState } from "react";
import { connectVectorHealth, type Percentile, type VectorHealth } from "../../../service-apis/vector.ts";
import { IdRow, NameRow, SectionHead, Skeleton, type ServicePaneProps } from "./shared.tsx";
import { cloudflareDashUrl } from "../dash-url.ts";

const CHART_SKELETON = [42, 38, 33, 28, 26, 24, 27, 34, 46, 58, 68, 72, 78, 74, 70, 73, 86, 88, 82, 68, 60, 56, 48, 44];
const PERCENTILES: Percentile[] = ["p50", "p75", "p95"];
const METRICS: Record<string, string> = { cosine: "Cosine", euclidean: "Euclidean", "dot-product": "Dot product" };

export function VectorPane({ resource, cloudOrigin, preview, productionTarget }: ServicePaneProps) {
  const resourceId = resource.resourceId ?? "";
  const [health, setHealth] = useState<VectorHealth | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">(cloudOrigin && resourceId ? "loading" : "ready");
  const [notice, setNotice] = useState("");
  const [tick, setTick] = useState(0);
  const hasHealth = useRef(false);
  hasHealth.current = health != null;

  useEffect(() => {
    setHealth(null);
    setNotice("");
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
    void connectVectorHealth(cloudOrigin, resourceId, controller.signal)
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

  return (
    <div className="grid h-full grid-cols-1 divide-y divide-hyper-line overflow-x-auto overflow-y-hidden lg:grid-cols-[18.75rem_minmax(18rem,1fr)_18.75rem] lg:divide-x lg:divide-y-0">
      <IndexColumn resourceName={resource.name} resourceId={resourceId} health={health} loading={loading} />
      <Last24Hours health={health} loading={loading} />
      <HealthColumn
        health={health}
        loading={loading}
        preview={preview}
        productionTarget={productionTarget}
        notice={notice}
        failed={status === "error"}
        onRetry={() => setTick((current) => current + 1)}
      />
    </div>
  );
}

function IndexColumn({
  resourceName,
  resourceId,
  health,
  loading,
}: {
  resourceName: string;
  resourceId: string;
  health: VectorHealth | null;
  loading: boolean;
}) {
  const vectors = health?.vectorCount ?? health?.storage?.vectors ?? null;
  const dims = health?.dimensions ?? null;
  const stored = health?.storage?.storedDimensions ?? (vectors != null && dims != null ? vectors * dims : null);
  const growth = storageGrowth(health?.storage?.bars ?? []);
  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden px-5 py-4">
      <SectionHead title="Index" />
      <ul className="flex shrink-0 flex-col">
        <NameRow value={health?.name || resourceName || resourceId} href={cloudflareDashUrl("vector")} loading={loading} />
        <IdRow value={health?.id || resourceId} loading={loading} />
        <InfoRow label="Dimensions" value={dims == null ? "—" : dims.toLocaleString()} loading={loading} mono />
        <InfoRow label="Metric" value={health?.metric ? (METRICS[health.metric] ?? health.metric) : "—"} loading={loading} mono />
        {health?.preset ? <InfoRow label="Preset" value={health.preset} title={health.preset} loading={loading} mono /> : null}
        <InfoRow label="Created" value={formatDate(health?.createdAt)} loading={loading} mono />
      </ul>
      <div className="h-1 shrink-0" />
      <SectionHead title="Stored vectors" />
      <div className="flex flex-col gap-2 bg-hyper-base p-3" aria-busy={loading}>
        {loading ? (
          <>
            <div className="flex items-end justify-between gap-2">
              <Skeleton className="h-5 w-24" />
              <Skeleton className="h-3 w-14" />
            </div>
            <Skeleton className="h-3 w-28" />
            <Skeleton className="h-3 w-40" />
          </>
        ) : (
          <>
            <div className="flex items-end justify-between gap-2">
              <span className="flex items-end gap-1.5">
                <span className="text-[20px] leading-none font-semibold text-hyper-ink">{vectors == null ? "—" : compactCount(vectors)}</span>
                <span className="text-[11px] leading-[22px] text-hyper-subtle">vectors</span>
              </span>
              <span className="font-mono text-[11px] text-hyper-soft" title="Stored vector dimensions">
                {stored == null ? "—" : `${compactCount(stored)} dims`}
              </span>
            </div>
            {growth != null ? (
              <span className={`text-[11px] ${growth > 0 ? "text-hyper-success" : growth < 0 ? "text-hyper-warning" : "text-hyper-subtle"}`}>
                {growth === 0 ? "No change in 24h" : `${growth > 0 ? "+" : "−"}${compactCount(Math.abs(growth))} vectors in 24h`}
              </span>
            ) : null}
            {health?.processedUpTo ? <p className="text-[11px] leading-snug text-hyper-subtle">Writes processed up to {formatTime(health.processedUpTo)}</p> : null}
          </>
        )}
      </div>
    </div>
  );
}

function Last24Hours({ health, loading }: { health: VectorHealth | null; loading: boolean }) {
  const queries = health?.queries24h ?? null;
  const writes = health?.writes24h ?? null;
  const delta = queries && queries.prior != null && queries.prior > 0 ? ((queries.total - queries.prior) / queries.prior) * 100 : null;
  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
      <SectionHead title="Last 24 hours" />
      <div className="grid shrink-0 grid-cols-4 divide-x divide-hyper-line outline outline-1 -outline-offset-1 outline-hyper-line" aria-busy={loading}>
        <UsageStat
          label="Queries"
          value={compactCount(queries?.total)}
          detail={queries == null ? "Not reported" : delta == null ? "No prior day" : `${delta >= 0 ? "+" : ""}${delta.toFixed(0)}% vs prior day`}
          loading={loading}
        />
        <UsageStat label="Vectors returned" value={compactCount(queries?.servedVectors)} detail={queries == null ? "Not reported" : "matches served"} loading={loading} />
        <UsageStat
          label="Writes"
          value={compactCount(writes?.total)}
          detail={writes == null ? "Not reported" : `+${compactCount(writes.added)} / −${compactCount(writes.deleted)} vectors`}
          loading={loading}
        />
        <UsageStat
          label="Queried dims"
          value={compactCount(queries?.queriedDimensions)}
          detail={queries == null ? "Not reported" : "billable dimensions"}
          loading={loading}
        />
      </div>
      <ActivityChart health={health} loading={loading} />
    </div>
  );
}

function ActivityChart({ health, loading }: { health: VectorHealth | null; loading: boolean }) {
  const ok = pad(health?.queries24h?.ok ?? []);
  const client = pad(health?.queries24h?.client ?? []);
  const server = pad(health?.queries24h?.server ?? []);
  const writes = pad(health?.writes24h?.ops ?? []);
  const totals = ok.map((value, index) => value + client[index] + server[index] + writes[index]);
  const max = Math.max(1, ...totals);
  const empty = !loading && totals.every((value) => value === 0);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-hidden" aria-busy={loading}>
      <div className="flex shrink-0 gap-3.5 text-[11px] text-hyper-subtle">
        <Legend swatch="bg-[#3DA9FC]" label="Queries" />
        <Legend swatch="bg-hyper-secondary" label="Writes" />
        <Legend swatch="bg-hyper-warning" label="Client errors" />
        <Legend swatch="bg-hyper-danger" label="Server errors" />
      </div>
      <div
        className="relative flex min-h-0 flex-1 items-end gap-[3px]"
        role={loading ? "status" : "img"}
        aria-label={loading ? "Loading chart" : "Queries, writes, client errors, and server errors per hour over 24 hours"}
      >
        {empty ? (
          <span className="absolute inset-0 flex items-center justify-center text-[11px] text-hyper-muted">
            {health?.queries24h == null && health?.writes24h == null ? "Not reported by Cloudflare" : "No traffic in the last 24 hours"}
          </span>
        ) : null}
        {(loading ? CHART_SKELETON : totals).map((value, index) => {
          if (loading) {
            return (
              <span key={index} className="flex min-w-0 flex-1 flex-col justify-end gap-px" style={{ height: `${value}%` }}>
                <span className="fp-skeleton-rect w-full" style={{ height: "18%" }} />
                <span className="fp-skeleton-rect w-full flex-1" />
              </span>
            );
          }
          const total = value;
          const height = total > 0 ? Math.max(6, (total / max) * 100) : 2;
          const part = (amount: number) => `${Math.max(amount > 0 ? 4 : 0, (amount / Math.max(total, 1)) * 100)}%`;
          return (
            <span
              key={index}
              className="flex min-w-0 flex-1 flex-col justify-end gap-px"
              style={{ height: `${height}%` }}
              title={`${ok[index]} queries · ${writes[index]} writes · ${client[index]} 4xx · ${server[index]} 5xx`}
            >
              {total === 0 ? <span className="h-full w-full bg-hyper-line" /> : null}
              {server[index] > 0 ? <span className="w-full bg-hyper-danger" style={{ height: part(server[index]) }} /> : null}
              {client[index] > 0 ? <span className="w-full bg-hyper-warning" style={{ height: part(client[index]) }} /> : null}
              {writes[index] > 0 ? <span className="w-full bg-hyper-secondary/70" style={{ height: part(writes[index]) }} /> : null}
              {ok[index] > 0 ? <span className="w-full flex-1 bg-[#3DA9FC8C]" /> : null}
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

function HealthColumn({
  health,
  loading,
  preview,
  productionTarget,
  notice,
  failed,
  onRetry,
}: {
  health: VectorHealth | null;
  loading: boolean;
  preview: boolean;
  productionTarget: string | null;
  notice: string;
  failed: boolean;
  onRetry: () => void;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden px-5 py-4">
      {notice ? (
        <p className="text-[11px] text-hyper-danger">
          {notice}
          {failed ? (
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
          This index is read-only in preview{productionTarget ? ` · production ${productionTarget}` : "."}
        </p>
      ) : null}
      <ErrorsCard health={health} loading={loading} />
      <LatencyCard health={health} loading={loading} />
    </div>
  );
}

function ErrorsCard({ health, loading }: { health: VectorHealth | null; loading: boolean }) {
  const errors = health?.errors24h ?? null;
  return (
    <div className="flex shrink-0 flex-col gap-2">
      <SectionHead title="Query errors · 24h" />
      <div className="flex flex-col gap-2.5 bg-hyper-base p-3" aria-busy={loading}>
        {loading ? (
          <>
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-5 w-full" />
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-5 w-full" />
          </>
        ) : errors == null ? (
          <p className="text-[12px] leading-5 text-hyper-subtle">Not reported by Cloudflare</p>
        ) : (
          <>
            <ErrorRow label="Client" code="4xx" row={errors.client} color="bg-hyper-warning" />
            <ErrorRow label="Server" code="5xx" row={errors.server} color="bg-hyper-danger" />
          </>
        )}
      </div>
    </div>
  );
}

function ErrorRow({ label, code, row, color }: { label: string; code: string; row: { total: number; bars: number[]; prior: number | null }; color: string }) {
  const delta = row.prior != null ? row.total - row.prior : null;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-end justify-between gap-2">
        <span className="flex items-end gap-1.5">
          <span className="text-[16px] leading-none font-semibold text-hyper-ink">{compactCount(row.total)}</span>
          <span className="text-[11px] leading-[16px] text-hyper-subtle">
            {label} <span className="font-mono text-hyper-muted">{code}</span>
          </span>
        </span>
        {delta != null && delta !== 0 ? (
          <TrendBadge value={delta} danger={delta > 0} label={`${delta > 0 ? "+" : "−"}${compactCount(Math.abs(delta))} vs prior`} />
        ) : null}
      </div>
      <SparkBars values={row.bars} color={color} short />
    </div>
  );
}

function LatencyCard({ health, loading }: { health: VectorHealth | null; loading: boolean }) {
  const [view, setView] = useState<Percentile>("p95");
  const latency = health?.latency24h ?? null;
  const value = latency ? latency[view] : null;
  const bars = latency?.bars[view] ?? [];
  const hasBars = bars.some((bar) => bar != null);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden">
      <SectionHead
        title="Latency · 24h"
        aside={
          <div className="flex gap-0.5 bg-hyper-base p-0.5 outline outline-1 -outline-offset-1 outline-hyper-ring" role="group" aria-label="Latency percentile">
            {PERCENTILES.map((key) => (
              <button
                key={key}
                type="button"
                className={`px-2 py-0.5 text-[11px] ${view === key ? "bg-hyper-tint font-medium text-hyper-ink" : "font-normal text-hyper-subtle"}`}
                aria-pressed={view === key}
                onClick={() => setView(key)}
              >
                {key}
              </button>
            ))}
          </div>
        }
      />
      <div className="flex min-h-0 flex-1 flex-col gap-2 bg-hyper-base p-3" aria-busy={loading}>
        {loading ? (
          <>
            <Skeleton className="h-5 w-20" />
            <span className="flex min-h-8 flex-1 items-center">
              <Skeleton className="h-1.5 w-full" />
            </span>
            <Skeleton className="h-3 w-40" />
          </>
        ) : value == null ? (
          <p className="text-[12px] leading-5 text-hyper-subtle">{latency == null ? "Not reported by Cloudflare" : "No queries in the last 24 hours"}</p>
        ) : (
          <>
            <span className="flex items-end gap-1.5">
              <span className="text-[20px] leading-none font-semibold text-hyper-ink">{formatMs(value)}</span>
              <span className="text-[11px] leading-[22px] text-hyper-subtle">{view} · 24h</span>
            </span>
            {hasBars ? <LatencyLine values={bars} /> : <span className="min-h-0 flex-1" />}
            <p className="text-[11px] leading-snug text-hyper-subtle">{latencyHint(latency)}</p>
          </>
        )}
      </div>
    </div>
  );
}

function LatencyLine({ values }: { values: (number | null)[] }) {
  const bars = padNullable(values);
  const max = Math.max(1, ...bars.map((value) => value ?? 0));
  const segments: string[] = [];
  let current: string[] = [];
  bars.forEach((value, index) => {
    if (value == null) {
      if (current.length) segments.push(current.join(" "));
      current = [];
      return;
    }
    const x = (index / (bars.length - 1)) * 100;
    const y = 38 - (value / max) * 34;
    current.push(`${x.toFixed(2)},${y.toFixed(2)}`);
  });
  if (current.length) segments.push(current.join(" "));
  return (
    <svg viewBox="0 0 100 40" className="min-h-8 w-full flex-1 text-hyper-warning" aria-hidden preserveAspectRatio="none">
      <line x1="0" y1="38" x2="100" y2="38" className="stroke-hyper-line" strokeWidth="1" vectorEffect="non-scaling-stroke" />
      {segments.map((points, index) =>
        points.includes(" ") ? (
          <polyline
            key={index}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
            points={points}
          />
        ) : (
          <circle key={index} cx={points.split(",")[0]} cy={points.split(",")[1]} r="1" fill="currentColor" />
        ),
      )}
    </svg>
  );
}

function InfoRow({ label, value, title, loading, mono }: { label: string; value: string; title?: string; loading?: boolean; mono?: boolean }) {
  return (
    <li className="flex h-[27px] items-center justify-between gap-2 border-b border-hyper-line">
      <span className="shrink-0 text-[12px] text-hyper-subtle">{label}</span>
      {loading ? (
        <Skeleton className="h-3 w-24" />
      ) : (
        <span className={`truncate text-[11px] font-medium text-hyper-ink ${mono ? "font-mono" : ""}`} title={title ?? value}>
          {value || "—"}
        </span>
      )}
    </li>
  );
}

function UsageStat({ label, value, detail, loading }: { label: string; value: string; detail: string; loading?: boolean }) {
  return (
    <div className="flex min-h-[97px] min-w-0 flex-col justify-center gap-1.5 bg-hyper-sidebar px-3 py-2.5">
      <span className="truncate text-[11px] text-hyper-subtle">{label}</span>
      {loading ? (
        <>
          <Skeleton className="h-5 w-16" />
          <Skeleton className="h-[11px] w-[4.75rem]" />
        </>
      ) : (
        <>
          <span className="text-[20px] leading-none font-semibold text-hyper-ink">{value}</span>
          <span className="truncate text-[11px] text-hyper-subtle">{detail}</span>
        </>
      )}
    </div>
  );
}

function SparkBars({ values, color, short }: { values: number[]; color: string; short?: boolean }) {
  const bars = pad(values);
  const max = Math.max(1, ...bars);
  return (
    <div className={`flex items-end gap-px ${short ? "h-5" : "h-8"}`} aria-hidden>
      {bars.map((value, index) => (
        <span
          key={index}
          className={`min-w-0 flex-1 ${value > 0 ? color : "bg-hyper-line"}`}
          style={{ height: `${value > 0 ? Math.max(14, (value / max) * 100) : 10}%` }}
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

function padNullable(values: (number | null)[]): (number | null)[] {
  const next = values.slice(-24);
  while (next.length < 24) next.unshift(null);
  return next;
}

function storageGrowth(bars: number[]): number | null {
  const seen = bars.filter((value) => value > 0);
  if (seen.length < 2) return null;
  return seen[seen.length - 1] - seen[0];
}



function latencyHint(latency: VectorHealth["latency24h"]): string {
  if (!latency) return "";
  return `p50 ${formatMsOr(latency.p50)} · p75 ${formatMsOr(latency.p75)} · p95 ${formatMsOr(latency.p95)}`;
}

function formatDate(value: string | null | undefined): string {
  if (!value) return "—";
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return "—";
  return new Date(ms).toISOString().slice(0, 10);
}

function formatTime(value: string): string {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return "—";
  const iso = new Date(ms).toISOString();
  const today = new Date().toISOString().slice(0, 10);
  return iso.slice(0, 10) === today ? `${iso.slice(11, 16)} UTC` : `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

function compactCount(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  if (value >= 1_000_000_000) return `${trimDecimal(value / 1_000_000_000)}B`;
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
  if (ms < 10) return `${ms.toFixed(1).replace(/\.0$/, "")} ms`;
  return `${Math.round(ms)} ms`;
}

function formatMsOr(ms: number | null): string {
  return ms == null ? "—" : formatMs(ms);
}

function errorCopy(code: string): string {
  if (code === "reconnect") return "Reconnect Cloudflare to see this index.";
  if (code === "vectorize_unauthorized") return "Cloudflare refused the query. The connect grant needs Vectorize read.";
  if (code === "not_found") return "This index is not in the connected Worker scan.";
  if (code === "invalid_input") return "That index name is not valid.";
  if (code === "worker_not_selected") return "Choose a Worker on the Connect screen.";
  if (code === "not_connected") return "Connect Cloudflare and choose a Worker.";
  if (code === "cloudflare_request_failed") return "Couldn't load this index from Cloudflare.";
  return "Could not load that index.";
}
