import { PencilSimpleIcon, TextAaIcon, TimerIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  connectHyperdriveHealth,
  connectHyperdriveUpdate,
  type HyperdriveConfig,
  type HyperdriveHealth,
  type HyperdrivePatch,
} from "../../../service-apis/hyperdrive.ts";
import { FormDialog, KebabMenu } from "./modal-shell.tsx";
import { IdRow, NameRow, SectionHead, Skeleton, type ServicePaneProps } from "./shared.tsx";
import { cloudflareDashUrl } from "../dash-url.ts";

const CHART_SKELETON = [42, 38, 33, 28, 26, 24, 27, 34, 46, 58, 68, 72, 78, 74, 70, 73, 86, 88, 82, 68, 60, 56, 48, 44];
const FIELD =
  "h-[34px] w-full bg-hyper-canvas px-2.5 font-mono text-[12px] text-hyper-ink outline outline-1 -outline-offset-1 outline-hyper-ring placeholder:text-hyper-muted hover:outline-hyper-subtle focus:outline-hyper-primary disabled:opacity-50";
const SCHEMES: Record<string, string> = { postgres: "PostgreSQL", postgresql: "PostgreSQL", mysql: "MySQL" };

type Modal = { kind: "origin" } | { kind: "cache" } | { kind: "limit" } | { kind: "rename" };

export function HyperdrivePane({ resource, cloudOrigin, preview, productionTarget, onRefresh }: ServicePaneProps) {
  const resourceId = resource.resourceId ?? "";
  const writesAllowed = preview === false && cloudOrigin !== "" && resourceId !== "";
  const [health, setHealth] = useState<HyperdriveHealth | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">(cloudOrigin && resourceId ? "loading" : "ready");
  const [notice, setNotice] = useState("");
  const [tick, setTick] = useState(0);
  const [modal, setModal] = useState<Modal | null>(null);
  const [busy, setBusy] = useState(false);
  const [toggleBusy, setToggleBusy] = useState(false);
  const [modalNotice, setModalNotice] = useState("");
  const hasHealth = useRef(false);
  hasHealth.current = health != null;

  useEffect(() => {
    setHealth(null);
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
    void connectHyperdriveHealth(cloudOrigin, resourceId, controller.signal)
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

  function applyConfig(config: HyperdriveConfig) {
    setHealth((current) => (current ? { ...current, ...config } : current));
  }

  async function save(patch: HyperdrivePatch, refreshName = false) {
    if (!writesAllowed || busy) return;
    setBusy(true);
    setModalNotice("");
    try {
      applyConfig(await connectHyperdriveUpdate(cloudOrigin, resourceId, patch));
      setModal(null);
      if (refreshName) onRefresh?.();
    } catch (reason: unknown) {
      setModalNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
    } finally {
      setBusy(false);
    }
  }

  async function toggleCache(enable: boolean) {
    if (!writesAllowed || toggleBusy || !health) return;
    const previous = health.caching;
    const maxAge = previous.maxAge ?? 60;
    const swr = previous.staleWhileRevalidate ?? 15;
    setToggleBusy(true);
    setNotice("");
    setHealth({ ...health, caching: enable ? { disabled: false, maxAge, staleWhileRevalidate: swr } : { ...previous, disabled: true } });
    try {
      applyConfig(
        await connectHyperdriveUpdate(cloudOrigin, resourceId, {
          caching: enable ? { disabled: false, maxAge, staleWhileRevalidate: swr } : { disabled: true },
        }),
      );
    } catch (reason: unknown) {
      setHealth((current) => (current ? { ...current, caching: previous } : current));
      setNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
    } finally {
      setToggleBusy(false);
    }
  }

  function open(kind: Modal["kind"]) {
    setModalNotice("");
    setModal({ kind } as Modal);
  }

  return (
    <div className="grid h-full grid-cols-1 divide-y divide-hyper-line overflow-x-auto overflow-y-hidden lg:grid-cols-[17.5rem_minmax(22rem,1fr)_17.5rem_18.75rem] lg:divide-x lg:divide-y-0">
      <ConfigColumn resourceName={resource.name} resourceId={resourceId} health={health} loading={loading} />
      <Last24Hours health={health} loading={loading} />
      <HealthColumn health={health} loading={loading} />
      <SettingsColumn
        health={health}
        loading={loading}
        writesAllowed={writesAllowed}
        preview={preview}
        productionTarget={productionTarget}
        toggleBusy={toggleBusy}
        notice={notice}
        failed={status === "error"}
        onRetry={() => setTick((current) => current + 1)}
        onToggleCache={(enable) => void toggleCache(enable)}
        onOpen={open}
      />
      {modal?.kind === "origin" && health ? (
        <OriginModal health={health} busy={busy} notice={modalNotice} onClose={() => !busy && setModal(null)} onSubmit={(origin) => void save({ origin })} />
      ) : null}
      {modal?.kind === "cache" && health ? (
        <CacheModal health={health} busy={busy} notice={modalNotice} onClose={() => !busy && setModal(null)} onSubmit={(caching) => void save({ caching })} />
      ) : null}
      {modal?.kind === "limit" && health ? (
        <LimitModal
          value={health.connectionLimit}
          busy={busy}
          notice={modalNotice}
          onClose={() => !busy && setModal(null)}
          onSubmit={(connectionLimit) => void save({ connectionLimit })}
        />
      ) : null}
      {modal?.kind === "rename" && health ? (
        <RenameModal value={health.name} busy={busy} notice={modalNotice} onClose={() => !busy && setModal(null)} onSubmit={(name) => void save({ name }, true)} />
      ) : null}
    </div>
  );
}

function ConfigColumn({
  resourceName,
  resourceId,
  health,
  loading,
}: {
  resourceName: string;
  resourceId: string;
  health: HyperdriveHealth | null;
  loading: boolean;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden px-5 py-4">
      <SectionHead title="Configuration" />
      <ul className="flex shrink-0 flex-col">
        <NameRow value={health?.name || resourceName} href={cloudflareDashUrl("hyperdrive")} loading={loading} />
        <IdRow value={resourceId || undefined} loading={loading} />
        <InfoRow label="Database" value={schemeLabel(health?.origin.scheme)} loading={loading} mono />
        <InfoRow label="Created" value={formatDate(health?.createdAt)} loading={loading} mono />
      </ul>
      <div className="h-1 shrink-0" />
      <PoolCard health={health} loading={loading} />
    </div>
  );
}

function PoolCard({ health, loading }: { health: HyperdriveHealth | null; loading: boolean }) {
  const pool = health?.pool24h ?? null;
  const cap = pool?.maxPool ?? health?.connectionLimit ?? null;
  const percent = pool && cap ? (pool.peakOpen / cap) * 100 : null;
  const hot = percent != null && percent >= 80;
  const hasPool = pool != null && pool.bars.some((value) => value > 0);
  return (
    <div className="flex min-h-0 flex-col gap-2">
      <SectionHead title="Connection pool · 24h" />
      <div className="flex flex-col gap-2 bg-hyper-base p-3" aria-busy={loading}>
        {loading ? (
          <>
            <div className="flex items-end justify-between gap-2">
              <Skeleton className="h-5 w-24" />
              <Skeleton className="h-3 w-8" />
            </div>
            <Skeleton className="h-1.5 w-full" />
            <Skeleton className="h-3 w-40" />
          </>
        ) : pool == null ? (
          <p className="text-[12px] leading-5 text-hyper-subtle">Not reported by Cloudflare</p>
        ) : !hasPool ? (
          <p className="text-[12px] leading-5 text-hyper-subtle">No pooled connections in the last 24 hours.</p>
        ) : (
          <>
            <div className="flex items-end justify-between gap-2">
              <span className="flex items-end gap-1.5">
                <span className={`text-[20px] leading-none font-semibold ${hot ? "text-hyper-warning" : "text-hyper-ink"}`}>{pool.peakOpen}</span>
                <span className="text-[12px] leading-[23px] text-hyper-subtle">/ {cap ?? "—"} peak open</span>
              </span>
              <span className={`font-mono text-[12px] font-semibold ${hot ? "text-hyper-warning" : "text-hyper-success"}`}>
                {percent == null ? "—" : `${Math.round(percent)}%`}
              </span>
            </div>
            <span className="relative h-1.5 w-full overflow-hidden rounded-sm bg-hyper-line">
              <span
                className={`absolute inset-y-0 left-0 rounded-sm ${hot ? "bg-hyper-warning" : "bg-hyper-success"}`}
                style={{ width: `${Math.min(100, percent ?? 0)}%` }}
              />
            </span>
            <SparkBars values={pool.bars} color={hot ? "bg-hyper-warning" : "bg-hyper-success"} />
            <p className={`text-[11px] leading-snug ${pool.peakWaiting > 0 ? "text-hyper-warning" : "text-hyper-subtle"}`}>{poolHint(pool)}</p>
          </>
        )}
      </div>
    </div>
  );
}

function Last24Hours({ health, loading }: { health: HyperdriveHealth | null; loading: boolean }) {
  const queries = health?.queries24h ?? null;
  const latency = health?.latency24h ?? null;
  const delta = queries && queries.prior != null && queries.prior > 0 ? ((queries.total - queries.prior) / queries.prior) * 100 : null;
  const completed = queries ? queries.total - sumOf(queries.errors) : 0;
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
        <UsageStat
          label="Results"
          value={queries == null ? "—" : formatBytes(queries.resultBytes)}
          detail={queries == null ? "Not reported" : completed > 0 ? `avg ${formatBytes(queries.resultBytes / completed)} / query` : "returned to Workers"}
          loading={loading}
        />
        <UsageStat
          label="Cache hit rate"
          value={queries?.hitRate == null ? "—" : `${(queries.hitRate * 100).toFixed(1)}%`}
          detail={queries == null ? "Not reported" : health?.caching.disabled ? "Caching is off" : `${compactCount(sumOf(queries.uncached))} uncacheable`}
          loading={loading}
        />
        <UsageStat
          label="Connect time"
          value={latency?.connectionMs == null ? "—" : formatMs(latency.connectionMs)}
          detail={latency == null ? "Not reported" : "avg to origin"}
          loading={loading}
        />
      </div>
      <QueryChart health={health} loading={loading} />
    </div>
  );
}

function QueryChart({ health, loading }: { health: HyperdriveHealth | null; loading: boolean }) {
  const hits = pad(health?.queries24h?.hits ?? []);
  const misses = pad(health?.queries24h?.misses ?? []);
  const uncached = pad(health?.queries24h?.uncached ?? []);
  const errors = pad(health?.queries24h?.errors ?? []);
  const totals = hits.map((value, index) => value + misses[index] + uncached[index] + errors[index]);
  const max = Math.max(1, ...totals);
  const empty = !loading && totals.every((value) => value === 0);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-hidden" aria-busy={loading}>
      <div className="flex shrink-0 gap-3.5 text-[11px] text-hyper-subtle">
        <Legend swatch="bg-[#3DA9FC]" label="Cache hits" />
        <Legend swatch="bg-hyper-secondary" label="Misses" />
        <Legend swatch="bg-hyper-muted" label="Uncached" />
        <Legend swatch="bg-hyper-danger" label="Errors" />
      </div>
      <div
        className="relative flex min-h-0 flex-1 items-end gap-[3px]"
        role={loading ? "status" : "img"}
        aria-label={loading ? "Loading chart" : "Cache hits, misses, uncached queries, and errors per hour over 24 hours"}
      >
        {empty ? (
          <span className="absolute inset-0 flex items-center justify-center text-[11px] text-hyper-muted">
            {health?.queries24h == null ? "Not reported by Cloudflare" : "No queries in the last 24 hours"}
          </span>
        ) : null}
        {(loading ? CHART_SKELETON : totals).map((total, index) => {
          if (loading) {
            return (
              <span key={index} className="flex min-w-0 flex-1 flex-col justify-end gap-px" style={{ height: `${total}%` }}>
                <span className="fp-skeleton-rect w-full" style={{ height: "18%" }} />
                <span className="fp-skeleton-rect w-full flex-1" />
              </span>
            );
          }
          const part = (amount: number) => `${Math.max(amount > 0 ? 4 : 0, (amount / Math.max(total, 1)) * 100)}%`;
          return (
            <span
              key={index}
              className="flex min-w-0 flex-1 flex-col justify-end gap-px"
              style={{ height: `${total > 0 ? Math.max(6, (total / max) * 100) : 2}%` }}
              title={`${hits[index]} hits · ${misses[index]} misses · ${uncached[index]} uncached · ${errors[index]} errors`}
            >
              {total === 0 ? <span className="h-full w-full bg-hyper-line" /> : null}
              {errors[index] > 0 ? <span className="w-full bg-hyper-danger" style={{ height: part(errors[index]) }} /> : null}
              {uncached[index] > 0 ? <span className="w-full bg-hyper-muted/70" style={{ height: part(uncached[index]) }} /> : null}
              {misses[index] > 0 ? <span className="w-full bg-hyper-secondary/70" style={{ height: part(misses[index]) }} /> : null}
              {hits[index] > 0 ? <span className="w-full flex-1 bg-[#3DA9FC8C]" /> : null}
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

function HealthColumn({ health, loading }: { health: HyperdriveHealth | null; loading: boolean }) {
  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden px-5 py-4">
      <ErrorsCard health={health} loading={loading} />
      <LatencyCard health={health} loading={loading} />
    </div>
  );
}

function ErrorsCard({ health, loading }: { health: HyperdriveHealth | null; loading: boolean }) {
  const row = health?.errors24h ?? null;
  const delta = row && row.prior != null ? row.total - row.prior : null;
  const rate = row && health?.queries24h?.total ? (row.total / health.queries24h.total) * 100 : null;
  return (
    <div className="flex shrink-0 flex-col gap-2">
      <SectionHead title="Errors · 24h" />
      <div className="flex flex-col gap-2 bg-hyper-base p-3" aria-busy={loading}>
        {loading ? (
          <>
            <div className="flex items-end justify-between gap-2">
              <Skeleton className="h-5 w-24" />
              <Skeleton className="h-4 w-16" />
            </div>
            <span className="flex h-8 items-end">
              <Skeleton className="h-1.5 w-full" />
            </span>
            <Skeleton className="h-3 w-40" />
          </>
        ) : row == null ? (
          <p className="text-[12px] leading-5 text-hyper-subtle">Not reported by Cloudflare</p>
        ) : (
          <>
            <div className="flex items-end justify-between gap-2">
              <span className="flex items-end gap-1.5">
                <span className="text-[20px] leading-none font-semibold text-hyper-ink">{compactCount(row.total)}</span>
                <span className="text-[11px] leading-[22px] text-hyper-subtle">errors</span>
              </span>
              {delta != null && delta !== 0 ? (
                <TrendBadge value={delta} danger={delta > 0} label={`${delta > 0 ? "+" : "−"}${compactCount(Math.abs(delta))} vs prior`} />
              ) : null}
            </div>
            <SparkBars values={row.bars} color="bg-hyper-danger" />
            <p className="text-[11px] leading-snug text-hyper-subtle">
              {row.total === 0 ? "No failed queries." : `${rate != null && rate < 0.1 ? "<0.1" : (rate ?? 0).toFixed(1)}% of queries`}
            </p>
          </>
        )}
      </div>
    </div>
  );
}

function LatencyCard({ health, loading }: { health: HyperdriveHealth | null; loading: boolean }) {
  const latency = health?.latency24h ?? null;
  const hasBars = latency?.bars.some((value) => value != null) ?? false;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden">
      <SectionHead title="Query latency · 24h" />
      <div className="flex min-h-0 flex-1 flex-col gap-2 bg-hyper-base p-3" aria-busy={loading}>
        {loading ? (
          <>
            <Skeleton className="h-5 w-20" />
            <span className="flex min-h-8 flex-1 items-center">
              <Skeleton className="h-1.5 w-full" />
            </span>
            <Skeleton className="h-3 w-40" />
          </>
        ) : latency?.queryMs == null ? (
          <p className="text-[12px] leading-5 text-hyper-subtle">{latency == null ? "Not reported by Cloudflare" : "No queries in the last 24 hours"}</p>
        ) : (
          <>
            <span className="flex items-end gap-1.5">
              <span className="text-[20px] leading-none font-semibold text-hyper-ink">{formatMs(latency.queryMs)}</span>
              <span className="text-[11px] leading-[22px] text-hyper-subtle">avg per query</span>
            </span>
            {hasBars ? <LatencyLine values={latency.bars} /> : <span className="min-h-0 flex-1" />}
            <p className="text-[11px] leading-snug text-hyper-subtle">
              connect {latency.connectionMs == null ? "—" : formatMs(latency.connectionMs)}
            </p>
          </>
        )}
      </div>
    </div>
  );
}

function SettingsColumn({
  health,
  loading,
  writesAllowed,
  preview,
  productionTarget,
  toggleBusy,
  notice,
  failed,
  onRetry,
  onToggleCache,
  onOpen,
}: {
  health: HyperdriveHealth | null;
  loading: boolean;
  writesAllowed: boolean;
  preview: boolean;
  productionTarget: string | null;
  toggleBusy: boolean;
  notice: string;
  failed: boolean;
  onRetry: () => void;
  onToggleCache: (enable: boolean) => void;
  onOpen: (kind: Modal["kind"]) => void;
}) {
  const origin = health?.origin ?? null;
  const caching = health?.caching ?? null;
  const editableOrigin = writesAllowed && origin?.kind === "public";
  const ready = !loading && health != null;
  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden px-5 py-4">
      <SectionHead title="Settings" />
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
          Settings are read-only in preview{productionTarget ? ` · production ${productionTarget}` : "."}
        </p>
      ) : null}
      <ul className="flex min-h-0 flex-1 flex-col">
        <SettingBlock
          label="Origin"
          hint={originHint(origin)}
          title={origin?.host ? `${origin.host}:${origin.port ?? ""}` : undefined}
          loading={loading}
          value={origin?.kind === "vpc" ? "Workers VPC" : origin?.kind === "access" ? "Tunnel" : undefined}
          trailing={
            editableOrigin ? (
              <KebabMenu label="Origin actions" items={[{ label: "Edit connection…", icon: <PencilSimpleIcon size={14} />, onClick: () => onOpen("origin") }]} />
            ) : undefined
          }
        />
        <SettingBlock
          label="Query caching"
          hint={!caching ? "—" : caching.disabled ? "Off · every query goes to origin" : `Max age ${seconds(caching.maxAge)} · SWR ${seconds(caching.staleWhileRevalidate)}`}
          loading={loading}
          trailing={
            <span className="flex items-center gap-1">
              <button
                type="button"
                role="switch"
                aria-checked={caching ? !caching.disabled : false}
                aria-label="Query caching"
                disabled={!writesAllowed || toggleBusy || !ready}
                className="defaults-switch"
                onClick={() => caching && onToggleCache(caching.disabled)}
              />
              {writesAllowed && caching && !caching.disabled ? (
                <KebabMenu label="Caching actions" items={[{ label: "Edit cache TTLs…", icon: <TimerIcon size={14} />, onClick: () => onOpen("cache") }]} />
              ) : null}
            </span>
          }
        />
        <SettingBlock
          label="Max connections"
          loading={loading}
          value={health?.connectionLimit == null ? "—" : String(health.connectionLimit)}
          trailing={
            writesAllowed && ready ? (
              <span className="flex items-center gap-1">
                <span className="font-mono text-[11px] font-medium text-hyper-ink">{health?.connectionLimit ?? "—"}</span>
                <KebabMenu label="Connection limit actions" items={[{ label: "Change limit…", icon: <PencilSimpleIcon size={14} />, onClick: () => onOpen("limit") }]} />
              </span>
            ) : undefined
          }
        />
        <SettingBlock
          label="Name"
          hint={health?.modifiedAt ? `Modified ${formatDate(health.modifiedAt)}` : "Configuration name"}
          loading={loading}
          value={health?.name ?? "—"}
          trailing={
            writesAllowed && ready ? (
              <span className="flex min-w-0 items-center gap-1">
                <span className="max-w-[7rem] truncate font-mono text-[11px] font-medium text-hyper-ink" title={health?.name}>
                  {health?.name}
                </span>
                <KebabMenu label="Name actions" items={[{ label: "Rename…", icon: <TextAaIcon size={14} />, onClick: () => onOpen("rename") }]} />
              </span>
            ) : undefined
          }
        />
      </ul>
    </div>
  );
}

function OriginModal({
  health,
  busy,
  notice,
  onClose,
  onSubmit,
}: {
  health: HyperdriveHealth;
  busy: boolean;
  notice: string;
  onClose: () => void;
  onSubmit: (origin: NonNullable<HyperdrivePatch["origin"]>) => void;
}) {
  const [host, setHost] = useState(health.origin.host ?? "");
  const [port, setPort] = useState(String(health.origin.port ?? ""));
  const [database, setDatabase] = useState(health.origin.database ?? "");
  const [user, setUser] = useState(health.origin.user ?? "");
  const [password, setPassword] = useState("");
  const portNumber = Number(port);
  const valid = host.trim() !== "" && !/\s/.test(host.trim()) && Number.isInteger(portNumber) && portNumber >= 1 && portNumber <= 65535 && database.trim() !== "" && user.trim() !== "";
  return (
    <FormDialog
      title="Edit origin connection"
      subtitle="Hyperdrive reconnects to the origin with these details. Workers using this binding pick it up within a few seconds."
      busy={busy}
      submitLabel="Save connection"
      submitDisabled={!valid}
      notice={notice}
      onClose={onClose}
      onSubmit={() =>
        onSubmit({
          host: host.trim(),
          port: portNumber,
          database: database.trim(),
          user: user.trim(),
          ...(password ? { password } : {}),
          ...(health.origin.scheme ? { scheme: health.origin.scheme } : {}),
        })
      }
    >
      <div className="grid grid-cols-[1fr_6rem] gap-3">
        <Field label="Database host">
          <input value={host} autoComplete="off" spellCheck={false} className={FIELD} disabled={busy} onChange={(event) => setHost(event.target.value)} />
        </Field>
        <Field label="Port">
          <input value={port} inputMode="numeric" autoComplete="off" className={FIELD} disabled={busy} onChange={(event) => setPort(event.target.value.replace(/[^0-9]/g, ""))} />
        </Field>
      </div>
      <Field label="Database name">
        <input value={database} autoComplete="off" spellCheck={false} className={FIELD} disabled={busy} onChange={(event) => setDatabase(event.target.value)} />
      </Field>
      <Field label="User">
        <input value={user} autoComplete="off" spellCheck={false} className={FIELD} disabled={busy} onChange={(event) => setUser(event.target.value)} />
      </Field>
      <Field label="Password" hint="Leave blank to keep">
        <input
          type="password"
          value={password}
          autoComplete="new-password"
          placeholder="••••••••••••"
          className={FIELD}
          disabled={busy}
          onChange={(event) => setPassword(event.target.value)}
        />
      </Field>
    </FormDialog>
  );
}

function CacheModal({
  health,
  busy,
  notice,
  onClose,
  onSubmit,
}: {
  health: HyperdriveHealth;
  busy: boolean;
  notice: string;
  onClose: () => void;
  onSubmit: (caching: NonNullable<HyperdrivePatch["caching"]>) => void;
}) {
  const [maxAge, setMaxAge] = useState(String(health.caching.maxAge ?? 60));
  const [swr, setSwr] = useState(String(health.caching.staleWhileRevalidate ?? 15));
  const maxAgeN = Number(maxAge);
  const swrN = Number(swr);
  const valid = Number.isInteger(maxAgeN) && maxAgeN >= 1 && maxAgeN <= 3600 && Number.isInteger(swrN) && swrN >= 0 && swrN <= 3600;
  return (
    <FormDialog
      title="Cache TTLs"
      subtitle="How long Hyperdrive serves cached read results before asking the origin again."
      busy={busy}
      submitLabel="Save TTLs"
      submitDisabled={!valid}
      notice={notice}
      onClose={onClose}
      onSubmit={() => onSubmit({ disabled: false, maxAge: maxAgeN, staleWhileRevalidate: swrN })}
    >
      <Field label="Max age" hint="1–3600 seconds">
        <input value={maxAge} inputMode="numeric" className={FIELD} disabled={busy} onChange={(event) => setMaxAge(event.target.value.replace(/[^0-9]/g, ""))} />
      </Field>
      <Field label="Stale while revalidate" hint="seconds">
        <input value={swr} inputMode="numeric" className={FIELD} disabled={busy} onChange={(event) => setSwr(event.target.value.replace(/[^0-9]/g, ""))} />
      </Field>
    </FormDialog>
  );
}

function LimitModal({
  value,
  busy,
  notice,
  onClose,
  onSubmit,
}: {
  value: number | null;
  busy: boolean;
  notice: string;
  onClose: () => void;
  onSubmit: (limit: number) => void;
}) {
  const [next, setNext] = useState(String(value ?? 20));
  const n = Number(next);
  const valid = Number.isInteger(n) && n >= 5 && n <= 100;
  return (
    <FormDialog
      title="Maximum connections"
      subtitle="How many connections Hyperdrive can open to your origin database. This is a soft limit: up to 20 on Free, 100 on Workers Paid."
      busy={busy}
      submitLabel="Save limit"
      submitDisabled={!valid}
      notice={notice}
      onClose={onClose}
      onSubmit={() => onSubmit(n)}
    >
      <Field label="Maximum connections" hint="5–100">
        <input value={next} inputMode="numeric" className={FIELD} disabled={busy} onChange={(event) => setNext(event.target.value.replace(/[^0-9]/g, ""))} />
      </Field>
    </FormDialog>
  );
}

function RenameModal({
  value,
  busy,
  notice,
  onClose,
  onSubmit,
}: {
  value: string;
  busy: boolean;
  notice: string;
  onClose: () => void;
  onSubmit: (name: string) => void;
}) {
  const [next, setNext] = useState(value);
  const trimmed = next.trim();
  return (
    <FormDialog
      title="Rename configuration"
      subtitle="The binding in your Worker uses the config ID, so renaming does not break it."
      busy={busy}
      submitLabel="Rename"
      submitDisabled={!trimmed || trimmed === value || trimmed.length > 128}
      notice={notice}
      onClose={onClose}
      onSubmit={() => onSubmit(trimmed)}
    >
      <Field label="Configuration name">
        <input value={next} autoComplete="off" spellCheck={false} className={FIELD} disabled={busy} onChange={(event) => setNext(event.target.value)} />
      </Field>
    </FormDialog>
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

function SettingBlock({
  label,
  hint,
  title,
  value,
  trailing,
  loading,
}: {
  label: string;
  hint?: string;
  title?: string;
  value?: string;
  trailing?: ReactNode;
  loading?: boolean;
}) {
  return (
    <li className="flex min-h-[48px] items-center justify-between gap-2 border-b border-hyper-line py-2">
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-[12px] text-hyper-ink">{label}</span>
        {loading ? <Skeleton className="mt-0.5 h-3 w-32" /> : hint ? <span className="truncate text-[11px] text-hyper-subtle" title={title ?? hint}>{hint}</span> : null}
      </span>
      {loading ? <Skeleton className="h-3 w-10" /> : trailing ? trailing : value ? <span className="shrink-0 font-mono text-[11px] font-medium text-hyper-ink">{value}</span> : null}
    </li>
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

function UsageStat({ label, value, detail, loading, success }: { label: string; value: string; detail: string; loading?: boolean; success?: boolean }) {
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
          <span className={`truncate text-[11px] ${success ? "text-hyper-success" : "text-hyper-subtle"}`}>{detail}</span>
        </>
      )}
    </div>
  );
}

function LatencyLine({ values }: { values: (number | null)[] }) {
  const bars = padNullable(values);
  const max = Math.max(1, ...bars.map((value) => value ?? 0));
  const segments: string[][] = [];
  let current: string[] = [];
  bars.forEach((value, index) => {
    if (value == null) {
      if (current.length) segments.push(current);
      current = [];
      return;
    }
    current.push(`${((index / (bars.length - 1)) * 100).toFixed(2)},${(38 - (value / max) * 34).toFixed(2)}`);
  });
  if (current.length) segments.push(current);
  return (
    <svg viewBox="0 0 100 40" className="min-h-8 w-full flex-1 text-hyper-warning" aria-hidden preserveAspectRatio="none">
      <line x1="0" y1="38" x2="100" y2="38" className="stroke-hyper-line" strokeWidth="1" vectorEffect="non-scaling-stroke" />
      {segments.map((points, index) =>
        points.length > 1 ? (
          <polyline
            key={index}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
            points={points.join(" ")}
          />
        ) : (
          <circle key={index} cx={points[0].split(",")[0]} cy={points[0].split(",")[1]} r="1" fill="currentColor" />
        ),
      )}
    </svg>
  );
}

function SparkBars({ values, color }: { values: number[]; color: string }) {
  const bars = pad(values);
  const max = Math.max(1, ...bars);
  return (
    <div className="flex h-8 items-end gap-px" aria-hidden>
      {bars.map((value, index) => (
        <span
          key={index}
          className={`min-w-0 flex-1 ${value > 0 ? color : "bg-hyper-line"}`}
          style={{ height: `${value > 0 ? Math.max(12, (value / max) * 100) : 8}%` }}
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

function sumOf(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0);
}

function originHint(origin: HyperdriveHealth["origin"] | null): string {
  if (!origin) return "—";
  const db = [origin.user, origin.database].filter(Boolean).join(" @ ");
  if (origin.kind === "vpc") return db || "Private database via Workers VPC";
  const host = origin.host ? `${origin.host}${origin.port ? `:${origin.port}` : ""}` : "—";
  return db ? `${host} · ${db}` : host;
}

function poolHint(pool: NonNullable<HyperdriveHealth["pool24h"]>): string {
  if (pool.peakWaiting > 0) return `Up to ${pool.peakWaiting} ${pool.peakWaiting === 1 ? "client" : "clients"} waited for a connection · consider raising the limit`;
  const parts = [];
  if (pool.avgOpen != null) parts.push(`avg ${pool.avgOpen.toFixed(1)} open`);
  if (pool.locations > 0) parts.push(`${pool.locations} ${pool.locations === 1 ? "location" : "locations"}`);
  parts.push("no waiting clients");
  return parts.join(" · ");
}


function schemeLabel(value: string | null | undefined): string {
  if (!value) return "—";
  return SCHEMES[value.toLowerCase()] ?? value;
}

function seconds(value: number | null): string {
  return value == null ? "—" : `${value}s`;
}

function formatDate(value: string | null | undefined): string {
  if (!value) return "—";
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return "—";
  return new Date(ms).toISOString().slice(0, 10);
}

function compactCount(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  if (value >= 1_000_000_000) return `${trimDecimal(value / 1_000_000_000)}B`;
  if (value >= 1_000_000) return `${trimDecimal(value / 1_000_000)}M`;
  if (value >= 10_000) return `${Math.round(value / 1000)}K`;
  if (value >= 1000) return `${trimDecimal(value / 1000)}K`;
  return Math.round(value).toLocaleString();
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1).replace(/\.0$/, "")} ${units[unit]}`;
}

function trimDecimal(value: number): string {
  return value.toFixed(value >= 10 ? 0 : 1).replace(/\.0$/, "");
}

function formatMs(ms: number): string {
  if (ms >= 1000) return `${trimDecimal(ms / 1000)} s`;
  if (ms < 10) return `${ms.toFixed(1).replace(/\.0$/, "")} ms`;
  return `${Math.round(ms)} ms`;
}

function errorCopy(code: string): string {
  if (code === "reconnect") return "Reconnect Cloudflare to see this configuration.";
  if (code === "hyperdrive_unauthorized") return "Cloudflare refused the query. The connect grant needs Hyperdrive read.";
  if (code === "hyperdrive_write_unauthorized") return "Cloudflare refused the change. The connect grant needs Hyperdrive write.";
  if (code === "not_found") return "This configuration is not in the connected Worker scan.";
  if (code === "invalid_input") return "Cloudflare rejected those values.";
  if (code === "worker_not_selected") return "Choose a Worker on the Connect screen.";
  if (code === "not_connected") return "Connect Cloudflare and choose a Worker.";
  if (code === "cloudflare_request_failed") return "Cloudflare couldn't complete that request.";
  return "Could not load that configuration.";
}
