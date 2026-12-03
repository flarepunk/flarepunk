import { useEffect, useMemo, useRef, useState } from "react";
import {
  connectObjectHealth,
  connectObjectObjects,
  type ObjectHealth,
  type ObjectPage,
  type ObjectRow,
} from "../../../service-apis/object.ts";
import { IdRow, NameRow, SectionHead, Skeleton, StatusDot, type ServicePaneProps } from "./shared.tsx";
import { cloudflareDashUrl } from "../dash-url.ts";

// Documented Workers Free plan Durable Objects limits. The account plan is not readable with
// this grant, so the caps are labelled as free-plan numbers instead of being guessed.
const REQUEST_DAY = 100_000;
const DURATION_DAY = 13_000;
const STORAGE_FREE = 5 * 1024 ** 3;
const MEMORY_DEFAULT_MB = 128;
const OBJECTS_PAGE = 100;
const CHART_SKELETON = [42, 38, 33, 28, 26, 24, 27, 34, 46, 58, 68, 72, 78, 74, 70, 73, 86, 88, 82, 68, 60, 56, 48, 44];

// "objects" is a header tab for this kind (see ResourceHeader in inspector.tsx).
export function ObjectPane(props: ServicePaneProps) {
  const { resource, workers, cloudOrigin, preview, productionTarget, onHeader } = props;
  const tab = props.tab;
  const objectsTab = tab === "objects";
  const resourceId = resource.resourceId ?? "";
  const scriptHint = owningScript(workers, resourceId);
  const [health, setHealth] = useState<ObjectHealth | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">(cloudOrigin && resourceId ? "loading" : "ready");
  const [notice, setNotice] = useState("");
  const [tick, setTick] = useState(0);
  const [objectsVisited, setObjectsVisited] = useState(objectsTab);
  const hasHealth = useRef(false);
  hasHealth.current = health != null;

  useEffect(() => {
    if (objectsTab) setObjectsVisited(true);
  }, [objectsTab]);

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
    void connectObjectHealth(cloudOrigin, resourceId, scriptHint, controller.signal)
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
  }, [cloudOrigin, resourceId, scriptHint, tick]);

  const loading = status === "loading" && !health;
  const live = health;
  const requests = sum(live?.ops24h?.requests);
  const errors = sum(live?.ops24h?.errors);
  const errorRate = requests != null && requests > 0 && errors != null ? errors / requests : null;
  const memoryHits = live?.failures24h?.exceededMemory ?? 0;

  const header = useMemo(() => {
    if (!live) {
      // Never let the shell fall back to its green default when the read failed.
      return status === "error" ? { healthTone: "danger" as const, healthLabel: "Unavailable" } : null;
    }
    const backend = live.useSqlite === true ? "SQLite" : live.useSqlite === false ? "Key-value" : null;
    const subtitle = [live.class || resource.name, live.script, backend].filter(Boolean).join(" · ");
    if (memoryHits > 0) return { subtitle, healthTone: "danger" as const, healthLabel: `${compactCount(memoryHits)} mem limit` };
    if (errorRate != null && errorRate > 0.01) return { subtitle, healthTone: "danger" as const, healthLabel: `${formatRate(errorRate)} errors` };
    if (errors != null && errors > 0) return { subtitle, healthTone: "warning" as const, healthLabel: `${compactCount(errors)} errors` };
    return { subtitle, healthTone: "ok" as const, healthLabel: "Healthy" };
  }, [live, status, memoryHits, errorRate, errors, resource.name]);

  useEffect(() => {
    onHeader?.(header);
    return () => onHeader?.(null);
  }, [header, onHeader]);

  return (
    <div className="h-full">
      <div className={objectsTab ? "hidden" : "h-full"}>
        <div className="grid h-full grid-cols-1 divide-y divide-hyper-line overflow-x-auto overflow-y-hidden lg:grid-cols-[18.75rem_minmax(18rem,1fr)_18.75rem] lg:divide-x lg:divide-y-0">
          <NamespaceColumn resourceName={resource.name} health={live} loading={loading} />
          <Last24Hours health={live} loading={loading} />
          <HealthColumn
            health={live}
            loading={loading}
            notice={notice}
            failed={status === "error"}
            onRetry={() => setTick((current) => current + 1)}
            preview={preview}
            productionTarget={productionTarget}
          />
        </div>
      </div>
      {objectsVisited ? (
        <div className={objectsTab ? "h-full" : "hidden"}>
          <ObjectsTab key={resourceId} cloudOrigin={cloudOrigin} resourceId={resourceId} scriptHint={scriptHint} />
        </div>
      ) : null}
    </div>
  );
}

function NamespaceColumn({
  resourceName,
  health,
  loading,
}: {
  resourceName: string;
  health: ObjectHealth | null;
  loading: boolean;
}) {
  const bytes = health?.storage?.bytes ?? null;
  const percent = bytes != null ? (bytes / STORAGE_FREE) * 100 : null;
  const backend = health?.useSqlite === true ? "SQLite" : health?.useSqlite === false ? "Key-value" : null;
  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden px-5 py-4">
      <SectionHead title="Namespace" />
      <ul className="flex shrink-0 flex-col">
        <NameRow value={health?.name || resourceName} href={cloudflareDashUrl("object")} loading={loading} />
        <IdRow value={health?.id || undefined} loading={loading} />
        <InfoRow label="Class" value={health?.class ?? ""} loading={loading} mono />
        <InfoRow label="Script" value={health?.script ?? ""} loading={loading} mono />
        <BackendRow value={backend} loading={loading} />
        <MemoryLimitRow value={health?.memory24h?.limitMb ?? null} loading={loading} />
      </ul>
      <div className="h-1 shrink-0" />
      <SectionHead title="Storage" aside={<span className="font-mono text-[11px] font-medium text-hyper-subtle">24h peak</span>} />
      <div className="flex flex-col gap-2 bg-hyper-base p-3">
        {loading ? (
          <>
            <div className="flex items-end justify-between gap-2">
              <Skeleton className="h-5 w-24" />
              <Skeleton className="h-3 w-8" />
            </div>
            <Skeleton className="h-1.5 w-full" />
            <Skeleton className="h-3 w-44" />
          </>
        ) : bytes == null ? (
          <p className="text-[12px] leading-5 text-hyper-subtle">Not reported by Cloudflare</p>
        ) : (
          <>
            <div className="flex items-end justify-between gap-2">
              <span className="flex items-end gap-1.5">
                <span className="text-[20px] leading-none font-semibold text-hyper-ink">{formatBytes(bytes)}</span>
                <span className="text-[12px] leading-[23px] text-hyper-subtle">/ {formatBytes(STORAGE_FREE, 0)}</span>
              </span>
              <span className="font-mono text-[12px] font-semibold text-hyper-success">{percent == null ? "—" : formatPct(percent)}</span>
            </div>
            <span className="relative h-1.5 w-full overflow-hidden rounded-sm bg-hyper-line">
              <span className="absolute inset-y-0 left-0 rounded-sm bg-hyper-success" style={{ width: `${Math.min(100, percent ?? 0)}%` }} />
            </span>
          </>
        )}
      </div>
    </div>
  );
}

function Last24Hours({ health, loading }: { health: ObjectHealth | null; loading: boolean }) {
  const requests = sum(health?.ops24h?.requests);
  const errors = sum(health?.ops24h?.errors);
  const wsIn = sum(health?.ops24h?.wsIn);
  const wsOut = sum(health?.ops24h?.wsOut);
  const duration = health?.duration24h?.gbSeconds ?? null;
  const avgCpu = health?.cpu24h?.avgMs ?? null;
  const requestPct = health?.today?.requests != null ? (health.today.requests / REQUEST_DAY) * 100 : null;
  const durationPct = health?.today?.durationGbSeconds != null ? (health.today.durationGbSeconds / DURATION_DAY) * 100 : null;
  const rate = requests != null && requests > 0 && errors != null ? errors / requests : null;
  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
      <SectionHead title="Last 24 hours" />
      <div className="grid shrink-0 grid-cols-2 divide-x divide-y divide-hyper-line outline outline-1 -outline-offset-1 outline-hyper-line md:grid-cols-3 lg:grid-cols-6 lg:divide-y-0" aria-busy={loading}>
        <UsageStat
          label="Requests"
          value={loading ? "—" : compactCount(requests)}
          detail="of 100K / day"
          bar={requestPct ?? undefined}
          barColor="bg-[#3DA9FC]"
          pct={requestPct}
          loading={loading}
        />
        <UsageStat
          label="Errors"
          value={loading ? "—" : compactCount(errors)}
          detail={loading ? "invoke failures" : rate == null ? "invoke failures" : `${formatRate(rate)} of requests`}
          danger={errors != null && errors > 0}
          loading={loading}
        />
        <UsageStat label="WS in" value={loading ? "—" : compactCount(wsIn)} detail="messages in" loading={loading} />
        <UsageStat label="WS out" value={loading ? "—" : compactCount(wsOut)} detail="messages out" loading={loading} />
        <UsageStat label="CPU" value={loading ? "—" : formatMs(avgCpu)} detail="avg per request" loading={loading} />
        <UsageStat
          label="Duration"
          value={loading ? "—" : formatGbSeconds(duration)}
          detail="of 13K GB-s / day"
          bar={durationPct ?? undefined}
          barColor="bg-[#A64DFF]"
          pct={durationPct}
          loading={loading}
        />
      </div>
      <UsageChart
        requests={health?.ops24h?.requests ?? []}
        errors={health?.ops24h?.errors ?? []}
        wsIn={health?.ops24h?.wsIn ?? []}
        wsOut={health?.ops24h?.wsOut ?? []}
        loading={loading}
      />
    </div>
  );
}

function HealthColumn({
  health,
  loading,
  notice,
  failed,
  onRetry,
  preview,
  productionTarget,
}: {
  health: ObjectHealth | null;
  loading: boolean;
  notice: string;
  failed?: boolean;
  onRetry?: () => void;
  preview: boolean;
  productionTarget: string | null;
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
          This namespace belongs to a preview{productionTarget ? ` · production ${productionTarget}` : "."} Metrics mix preview and production invocations.
        </p>
      ) : null}
      <FailuresCard health={health} loading={loading} />
      <MemoryCard health={health} loading={loading} />
      <ConnectionsCard health={health} loading={loading} />
    </div>
  );
}

function FailuresCard({ health, loading }: { health: ObjectHealth | null; loading: boolean }) {
  const row = health?.failures24h ?? null;
  return (
    <div className="flex flex-col gap-2">
      <SectionHead title="Runtime failures · 24h" />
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
                <span className={`text-[20px] leading-none font-semibold ${row.total > 0 ? "text-hyper-danger" : "text-hyper-ink"}`}>{compactCount(row.total)}</span>
                <span className="text-[11px] leading-[22px] text-hyper-subtle">failed invocations</span>
              </span>
            </div>
            <SparkBars values={row.bars} color="bg-hyper-danger" />
            <p className="text-[11px] leading-snug text-hyper-subtle">{failureHint(row)}</p>
          </>
        )}
      </div>
    </div>
  );
}

function MemoryCard({ health, loading }: { health: ObjectHealth | null; loading: boolean }) {
  const row = health?.memory24h ?? null;
  const limit = (row?.limitMb ?? MEMORY_DEFAULT_MB) * 1024 * 1024;
  const percent = row?.p99 != null ? (row.p99 / limit) * 100 : null;
  const tight = percent != null && percent >= 85;
  return (
    <div className="flex shrink-0 flex-col gap-2">
      <SectionHead title="Memory · 24h" />
      <div className="flex min-h-0 flex-col gap-2 bg-hyper-base p-3" aria-busy={loading}>
        {loading ? (
          <>
            <div className="flex items-end justify-between gap-2">
              <Skeleton className="h-5 w-24" />
              <Skeleton className="h-4 w-16" />
            </div>
            <Skeleton className="h-1.5 w-full" />
            <Skeleton className="h-3 w-48" />
          </>
        ) : row?.p99 == null ? (
          <p className="text-[12px] leading-5 text-hyper-subtle">Not reported by Cloudflare</p>
        ) : (
          <>
            <div className="flex items-end justify-between gap-2">
              <span className="flex items-end gap-1.5">
                <span className={`text-[20px] leading-none font-semibold ${tight ? "text-hyper-warning" : "text-hyper-ink"}`}>{formatBytes(row.p99)}</span>
                <span className="text-[11px] leading-[22px] text-hyper-subtle">p99 · isolate</span>
              </span>
              <span className={`font-mono text-[12px] font-semibold ${tight ? "text-hyper-warning" : "text-hyper-soft"}`}>
                {percent == null ? "—" : formatPct(percent)}
              </span>
            </div>
            <span className="relative h-1.5 w-full overflow-hidden rounded-sm bg-hyper-line">
              <span
                className={`absolute inset-y-0 left-0 rounded-sm ${tight ? "bg-hyper-warning" : "bg-[#F472B6]"}`}
                style={{ width: `${Math.min(100, percent ?? 0)}%` }}
              />
            </span>
            <p className="text-[11px] leading-snug text-hyper-subtle">
              p50 {row.p50 == null ? "—" : formatBytes(row.p50)} · p90 {row.p90 == null ? "—" : formatBytes(row.p90)} · limit {row.limitMb ?? MEMORY_DEFAULT_MB} MB
            </p>
          </>
        )}
      </div>
    </div>
  );
}

function ConnectionsCard({ health, loading }: { health: ObjectHealth | null; loading: boolean }) {
  const row = health?.ws24h ?? null;
  const peak = row?.peakConnections ?? null;
  return (
    <div className="flex flex-col gap-2">
      <SectionHead title="WebSockets · 24h" />
      <div className="flex flex-col gap-1 bg-hyper-base p-3" aria-busy={loading}>
        {loading ? (
          <>
            <Skeleton className="h-5 w-16" />
            <Skeleton className="h-3 w-40" />
          </>
        ) : (
          <>
            <span className="flex items-end gap-1.5">
              <span className="text-[20px] leading-none font-semibold text-hyper-ink">{peak == null ? "—" : compactCount(peak)}</span>
              <span className="text-[11px] leading-[22px] text-hyper-subtle">peak connections</span>
            </span>
            <p className="text-[11px] leading-snug text-hyper-subtle">
              {row?.inbound == null && row?.outbound == null
                ? "No WebSocket messages in this window."
                : `${compactCount(row?.inbound ?? 0)} in · ${compactCount(row?.outbound ?? 0)} out`}
            </p>
          </>
        )}
      </div>
    </div>
  );
}

function ObjectsTab({
  cloudOrigin,
  resourceId,
  scriptHint,
}: {
  cloudOrigin: string;
  resourceId: string;
  scriptHint: string | null;
}) {
  const [page, setPage] = useState<ObjectPage | null>(null);
  const [rows, setRows] = useState<ObjectRow[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">(cloudOrigin && resourceId ? "loading" : "ready");
  const [notice, setNotice] = useState("");
  const [tick, setTick] = useState(0);
  const [more, setMore] = useState(false);
  const hasPage = useRef(false);
  hasPage.current = page != null;

  useEffect(() => {
    setPage(null);
    setRows([]);
    setCursor(null);
    setNotice("");
    setStatus(cloudOrigin && resourceId ? "loading" : "ready");
  }, [cloudOrigin, resourceId]);

  useEffect(() => {
    if (!cloudOrigin || !resourceId) return;
    const controller = new AbortController();
    if (!hasPage.current) setStatus("loading");
    setNotice("");
    void connectObjectObjects(cloudOrigin, resourceId, { script: scriptHint, limit: OBJECTS_PAGE }, controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return;
        setPage(next);
        setRows(next.objects);
        setCursor(next.cursor);
        setStatus("ready");
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
        if (hasPage.current) {
          setStatus("ready");
          return;
        }
        setStatus("error");
      });
    return () => controller.abort();
  }, [cloudOrigin, resourceId, scriptHint, tick]);

  async function loadMore() {
    if (!cursor || more || !cloudOrigin) return;
    setMore(true);
    setNotice("");
    try {
      const next = await connectObjectObjects(cloudOrigin, resourceId, { script: scriptHint, cursor, limit: OBJECTS_PAGE });
      setRows((current) => [...current, ...next.objects]);
      setCursor(next.cursor);
    } catch (reason: unknown) {
      setNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
    } finally {
      setMore(false);
    }
  }

  const loading = status === "loading" && !page;
  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
      <SectionHead
        title={`Objects${rows.length > 0 ? ` · ${rows.length}${cursor ? "+" : ""}` : ""}`}
        aside={
          <span className="flex items-center gap-2">
            {page?.metrics === "unavailable" ? <span className="text-[11px] text-hyper-subtle">metrics unavailable</span> : null}
            {cursor ? (
              <button type="button" className="text-[12px] font-medium text-hyper-primary" disabled={more} onClick={() => void loadMore()}>
                {more ? "Loading…" : "Load more"}
              </button>
            ) : null}
          </span>
        }
      />
      {notice ? (
        <p className="text-[11px] text-hyper-danger">
          {notice}
          {status === "error" ? (
            <>
              {" "}
              <button type="button" className="font-medium text-hyper-primary" onClick={() => setTick((current) => current + 1)}>
                Retry
              </button>
            </>
          ) : null}
        </p>
      ) : null}
      <div className="grid shrink-0 grid-cols-[minmax(0,1fr)_4.5rem_4rem_3.5rem_4.5rem_3.5rem] items-center gap-2 border-b border-hyper-line pb-1 text-[11px] text-hyper-subtle">
        <span>Object ID</span>
        <span>Stored data</span>
        <span className="text-right">Requests</span>
        <span className="text-right">Errors</span>
        <span className="text-right">Memory p99</span>
        <span className="text-right">WS peak</span>
      </div>
      <ul className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        {loading ? (
          Array.from({ length: 8 }, (_, index) => (
            <li key={index} className="grid grid-cols-[minmax(0,1fr)_4.5rem_4rem_3.5rem_4.5rem_3.5rem] items-center gap-2 border-b border-hyper-line py-1.5">
              <Skeleton className="h-3 w-48" />
              <Skeleton className="h-3 w-10" />
              <Skeleton className="h-3 w-10" />
              <Skeleton className="h-3 w-8" />
              <Skeleton className="h-3 w-12" />
              <Skeleton className="h-3 w-8" />
            </li>
          ))
        ) : rows.length === 0 ? (
          <li className="py-2 text-[12px] text-hyper-subtle">{status === "error" ? "Could not list objects." : "No objects in this namespace."}</li>
        ) : (
          rows.map((row) => (
            <li
              key={row.id}
              className="grid grid-cols-[minmax(0,1fr)_4.5rem_4rem_3.5rem_4.5rem_3.5rem] items-center gap-2 border-b border-hyper-line py-1.5"
            >
              <span className="truncate font-mono text-[11px] text-hyper-ink" title={row.id}>
                {row.id || "—"}
              </span>
              <span className="flex items-center gap-1.5 text-[11px] text-hyper-subtle">
                <StatusDot className={row.hasStoredData ? "bg-hyper-success" : "bg-hyper-muted"} />
                {row.hasStoredData ? "Yes" : "No"}
              </span>
              <span className="text-right font-mono text-[11px] text-hyper-ink">{row.requests == null ? "—" : compactCount(row.requests)}</span>
              <span className={`text-right font-mono text-[11px] ${row.errors != null && row.errors > 0 ? "text-hyper-danger" : "text-hyper-ink"}`}>
                {row.errors == null ? "—" : compactCount(row.errors)}
              </span>
              <span className="text-right font-mono text-[11px] text-hyper-ink">{row.memoryP99 == null ? "—" : formatBytes(row.memoryP99)}</span>
              <span className="text-right font-mono text-[11px] text-hyper-ink">{row.peakConnections == null ? "—" : compactCount(row.peakConnections)}</span>
            </li>
          ))
        )}
      </ul>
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

function MemoryLimitRow({ value, loading }: { value: number | null; loading: boolean }) {
  return (
    <li className="flex h-[31px] items-center justify-between gap-2 border-b border-hyper-line">
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="truncate text-[12px] text-hyper-subtle">Memory limit</span>
      </span>
      {loading ? <Skeleton className="h-3 w-12" /> : <span className="font-mono text-[11px] font-medium text-hyper-ink">{value == null ? "—" : `${value} MB`}</span>}
    </li>
  );
}

function BackendRow({ value, loading }: { value: string | null; loading: boolean }) {
  return (
    <li className="flex h-[31px] items-center justify-between gap-2 border-b border-hyper-line">
      <span className="text-[12px] text-hyper-subtle">Backend</span>
      {loading ? (
        <Skeleton className="h-4 w-14" />
      ) : value ? (
        <span className="bg-hyper-tint px-1.5 py-px font-mono text-[11px] font-medium text-hyper-ink">{value}</span>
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
  requests,
  errors,
  wsIn,
  wsOut,
  loading,
}: {
  requests: number[];
  errors: number[];
  wsIn: number[];
  wsOut: number[];
  loading?: boolean;
}) {
  const req = pad(requests);
  const err = pad(errors);
  const inbound = pad(wsIn);
  const outbound = pad(wsOut);
  const max = Math.max(1, ...req.map((value, index) => value + err[index] + inbound[index] + outbound[index]));
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-hidden" aria-busy={loading}>
      <div className="flex shrink-0 gap-3.5 text-[11px] text-hyper-subtle">
        <Legend swatch="bg-[#3DA9FC]" label="Requests" />
        <Legend swatch="bg-[#2DD4BF]" label="WS in" />
        <Legend swatch="bg-[#A64DFF]" label="WS out" />
        <Legend swatch="bg-[#FF4D4D]" label="Errors" />
      </div>
      <div className="flex min-h-0 flex-1 items-end gap-[3px]" role={loading ? "status" : undefined} aria-label={loading ? "Loading chart" : "Durable Object requests, WebSocket messages, and errors over 24 hours"}>
        {(loading ? CHART_SKELETON : req).map((value, index) => {
          const request = loading ? Math.max(4, value / 3) : req[index];
          const errorValue = loading ? 0 : err[index];
          const inValue = loading ? Math.max(3, value / 4) : inbound[index];
          const outValue = loading ? Math.max(3, value / 5) : outbound[index];
          const total = request + errorValue + inValue + outValue;
          const height = loading ? value : Math.max(8, (total / max) * 100);
          return (
            <span key={index} className="flex min-w-0 flex-1 flex-col justify-end gap-px" style={{ height: `${height}%` }}>
              {errorValue > 0 ? <span className="w-full bg-[#FF4D4D]" style={{ height: `${Math.max(2, (errorValue / Math.max(total, 1)) * 100)}%` }} /> : null}
              {outValue > 0 || loading ? (
                <span className={loading ? "fp-skeleton-rect w-full" : "w-full bg-[#A64DFFB3]"} style={{ height: `${Math.max(4, (outValue / Math.max(total, 1)) * 100)}%` }} />
              ) : null}
              {inValue > 0 || loading ? (
                <span className={loading ? "fp-skeleton-rect w-full" : "w-full bg-[#2DD4BF99]"} style={{ height: `${Math.max(4, (inValue / Math.max(total, 1)) * 100)}%` }} />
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

function Legend({ swatch, label }: { swatch: string; label: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className={`size-2 ${swatch}`} />
      {label}
    </span>
  );
}

// The pane only knows which Workers bind the class, not which one declares it. Passing the
// single binder lets the cloud route pick the right namespace when two scripts share a class name.
function owningScript(workers: ServicePaneProps["workers"], resourceId: string): string | null {
  if (!resourceId) return null;
  const scripts = new Set(
    workers
      .filter((worker) => worker.resources.some((item) => item.kind === "object" && (item.resourceId?.trim() || item.name) === resourceId))
      .map((worker) => worker.script),
  );
  return scripts.size === 1 ? [...scripts][0]! : null;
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

function formatMs(ms: number | null): string {
  if (ms == null || !Number.isFinite(ms)) return "—";
  if (ms >= 1000) return `${trimDecimal(ms / 1000)} s`;
  if (ms < 1) return `${(ms * 1000).toFixed(0)} µs`;
  return `${ms >= 10 ? Math.round(ms) : ms.toFixed(1)} ms`;
}

function formatGbSeconds(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return "—";
  if (value >= 10_000) return `${trimDecimal(value / 1000)}K GB-s`;
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} GB-s`;
}

function formatPct(percent: number): string {
  if (percent > 0 && percent < 0.1) return "<0.1%";
  return `${percent.toFixed(1)}%`;
}

function formatRate(rate: number): string {
  const percent = rate * 100;
  if (percent > 0 && percent < 0.01) return "<0.01%";
  return `${percent.toFixed(percent < 1 ? 2 : 1)}%`;
}


function failureHint(row: NonNullable<ObjectHealth["failures24h"]>): string {
  const parts: string[] = [];
  if (row.fatal > 0) parts.push(`${compactCount(row.fatal)} fatal`);
  if (row.exceededCpu > 0) parts.push(`${compactCount(row.exceededCpu)} CPU limit`);
  if (row.exceededMemory > 0) parts.push(`${compactCount(row.exceededMemory)} memory limit`);
  if (parts.length === 0) return "No fatal or limit errors in this window.";
  return parts.join(" · ");
}

function errorCopy(code: string): string {
  if (code === "reconnect") return "Reconnect Cloudflare to see this namespace.";
  if (code === "object_unauthorized") return "Cloudflare refused the query. The connect grant needs Workers Scripts read.";
  if (code === "not_found") return "This class is not in the connected Worker scan, or the namespace no longer exists.";
  if (code === "invalid_input") return "That class name is not valid.";
  if (code === "cursor_expired") return "The object list moved on. Reload it.";
  if (code === "worker_not_selected") return "Choose a Worker on the Connect screen.";
  if (code === "not_connected") return "Connect Cloudflare and choose a Worker.";
  if (code === "cloudflare_request_failed") return "Couldn't load usage from Cloudflare.";
  return "Could not load this namespace.";
}
