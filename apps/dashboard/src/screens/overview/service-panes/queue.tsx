import { CpuIcon, PencilSimpleIcon, TrashIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  connectQueueDelay,
  connectQueueHealth,
  connectQueuePause,
  connectQueuePurge,
  connectQueueRetention,
  type QueueHealth,
} from "../../../service-apis/queue.ts";
import { ConfirmDialog, FormDialog, KebabMenu } from "./modal-shell.tsx";
import { IdRow, NameRow, SectionHead, Skeleton, StatusDot, type ServicePaneProps } from "./shared.tsx";
import { cloudflareDashUrl } from "../dash-url.ts";

const OPS_DAY = 10_000;
const BACKLOG_CAP = 25 * 1024 ** 3;
const CHART_SKELETON = [42, 38, 33, 28, 26, 24, 27, 34, 46, 58, 68, 72, 78, 74, 70, 73, 86, 88, 82, 68, 60, 56, 48, 44];

type Modal = { kind: "retention" } | { kind: "delay" } | { kind: "purge" };

export function QueuePane({ resource, cloudOrigin, preview, productionTarget, onRefresh }: ServicePaneProps) {
  const resourceId = resource.resourceId ?? "";
  const writesAllowed = preview === false && cloudOrigin !== "" && resourceId !== "";
  const [health, setHealth] = useState<QueueHealth | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">(cloudOrigin && resourceId ? "loading" : "ready");
  const [notice, setNotice] = useState("");
  const [tick, setTick] = useState(0);
  const [paused, setPaused] = useState<boolean | null>(null);
  const [toggleBusy, setToggleBusy] = useState(false);
  const [modal, setModal] = useState<Modal | null>(null);
  const [busy, setBusy] = useState(false);
  const [modalNotice, setModalNotice] = useState("");
  const hasHealth = useRef(false);
  hasHealth.current = health != null;

  useEffect(() => {
    setHealth(null);
    setPaused(null);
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
    void connectQueueHealth(cloudOrigin, resourceId, controller.signal)
      .then((row) => {
        if (controller.signal.aborted) return;
        setHealth(row);
        setPaused(row.deliveryPaused);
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
  const pausedOn = paused ?? live?.deliveryPaused ?? null;

  async function savePaused(next: boolean) {
    if (!writesAllowed || toggleBusy) return;
    const previous = pausedOn;
    setToggleBusy(true);
    setNotice("");
    setPaused(next);
    try {
      const result = await connectQueuePause(cloudOrigin, resourceId, next);
      setPaused(result.paused);
    } catch (reason: unknown) {
      setPaused(previous);
      setNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
    } finally {
      setToggleBusy(false);
    }
  }

  async function saveRetention(seconds: number) {
    if (!writesAllowed || busy) return;
    setBusy(true);
    setModalNotice("");
    try {
      await connectQueueRetention(cloudOrigin, resourceId, seconds);
      setModal(null);
      setTick((current) => current + 1);
      onRefresh?.();
    } catch (reason: unknown) {
      setModalNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
    } finally {
      setBusy(false);
    }
  }

  async function saveDelay(seconds: number) {
    if (!writesAllowed || busy) return;
    setBusy(true);
    setModalNotice("");
    try {
      await connectQueueDelay(cloudOrigin, resourceId, seconds);
      setModal(null);
      setTick((current) => current + 1);
      onRefresh?.();
    } catch (reason: unknown) {
      setModalNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
    } finally {
      setBusy(false);
    }
  }

  async function purge() {
    if (!writesAllowed || busy) return;
    setBusy(true);
    setModalNotice("");
    try {
      await connectQueuePurge(cloudOrigin, resourceId);
      setModal(null);
      setNotice("Purge started. Messages will be deleted from this queue.");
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
      <QueueColumn resourceName={resource.name} health={live} loading={loading} />
      <Last24Hours health={live} loading={loading} />
      <SettingsColumn
        health={live}
        loading={loading}
        paused={pausedOn}
        writesAllowed={writesAllowed}
        preview={preview}
        productionTarget={productionTarget}
        toggleBusy={toggleBusy}
        notice={notice}
        failed={status === "error"}
        onRetry={() => setTick((current) => current + 1)}
        onPause={(next) => void savePaused(next)}
        onRetention={() => {
          setModalNotice("");
          setModal({ kind: "retention" });
        }}
        onDelay={() => {
          setModalNotice("");
          setModal({ kind: "delay" });
        }}
        onPurge={() => {
          setModalNotice("");
          setModal({ kind: "purge" });
        }}
      />
      {modal?.kind === "retention" && live ? (
        <NumberModal
          title="Message retention"
          subtitle="Unconsumed messages are deleted after this period. Paid plans allow up to 14 days."
          label="Retention (days)"
          value={secondsToDaysInput(live.retentionSeconds)}
          min={1}
          max={14}
          step={1}
          busy={busy}
          notice={modalNotice}
          submitLabel="Save"
          onClose={() => !busy && setModal(null)}
          onSubmit={(days) => void saveRetention(Math.round(days * 86_400))}
        />
      ) : null}
      {modal?.kind === "delay" && live ? (
        <NumberModal
          title="Delivery delay"
          subtitle="New messages wait this many seconds before they are available to consumers. Maximum 24 hours."
          label="Delay (seconds)"
          value={live.deliveryDelaySeconds ?? 0}
          min={0}
          max={86_400}
          step={1}
          busy={busy}
          notice={modalNotice}
          submitLabel="Save"
          onClose={() => !busy && setModal(null)}
          onSubmit={(seconds) => void saveDelay(Math.round(seconds))}
        />
      ) : null}
      {modal?.kind === "purge" ? (
        <ConfirmDialog
          title="Purge all messages?"
          subtitle="This permanently deletes every message currently in the queue. It cannot be undone."
          busy={busy}
          notice={modalNotice}
          onClose={() => !busy && setModal(null)}
          onConfirm={() => void purge()}
        />
      ) : null}
    </div>
  );
}

function QueueColumn({
  resourceName,
  health,
  loading,
}: {
  resourceName: string;
  health: QueueHealth | null;
  loading: boolean;
}) {
  const messages = health?.backlog?.messages ?? null;
  const bytes = health?.backlog?.bytes ?? null;
  const percent = bytes != null ? (bytes / BACKLOG_CAP) * 100 : null;
  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden px-5 py-4">
      <SectionHead title="Queue" />
      <ul className="flex shrink-0 flex-col">
        <NameRow value={health?.name || resourceName} href={cloudflareDashUrl("queue")} loading={loading} />
        <IdRow value={health?.id || undefined} loading={loading} />
        <InfoRow label="Created" value={formatDate(health?.createdAt)} loading={loading} mono />
        <JurisdictionRow value={health?.jurisdiction ?? null} loading={loading} />
        <PartyRow label="Producers" loading={loading}>
          <ProducerValue producers={health?.producers ?? []} />
        </PartyRow>
        <PartyRow label="Consumer" loading={loading}>
          <ConsumerValue health={health} />
        </PartyRow>
      </ul>
      <div className="h-0.5 shrink-0" />
      <SectionHead title="Backlog" aside={<span className="font-mono text-[11px] font-medium text-hyper-subtle">snapshot</span>} />
      <div className="flex flex-col gap-2 bg-hyper-base p-3">
        {loading ? (
          <>
            <div className="flex items-end justify-between gap-2">
              <Skeleton className="h-5 w-28" />
              <Skeleton className="h-3 w-8" />
            </div>
            <Skeleton className="h-1.5 w-full" />
            <Skeleton className="h-3 w-48" />
          </>
        ) : health?.backlog == null ? (
          <p className="text-[12px] leading-5 text-hyper-subtle">Not reported by Cloudflare</p>
        ) : (
          <>
            <div className="flex items-end justify-between gap-2">
              <span className="flex items-end gap-1.5">
                <span className="text-[20px] leading-none font-semibold text-hyper-ink">{messages == null ? "—" : messages.toLocaleString()}</span>
                <span className="text-[12px] leading-[23px] text-hyper-subtle">
                  msgs · {bytes == null ? "—" : formatBytes(bytes)} / 25 GB
                </span>
              </span>
              <span className="font-mono text-[12px] font-semibold text-hyper-success">{percent == null ? "—" : formatPct(percent)}</span>
            </div>
            <span className="relative h-1.5 w-full overflow-hidden rounded-sm bg-hyper-line">
              <span className="absolute inset-y-0 left-0 rounded-sm bg-hyper-success" style={{ width: `${Math.min(100, Math.max(percent && percent > 0 ? percent : 0, percent && percent > 0 ? 1 : 0))}%` }} />
            </span>
            <p className="text-[11px] leading-snug text-hyper-subtle">
              Oldest unacked {formatAge(health.backlog.oldestAt)} · retention {formatSeconds(health.retentionSeconds)}
            </p>
          </>
        )}
      </div>
    </div>
  );
}

function Last24Hours({ health, loading }: { health: QueueHealth | null; loading: boolean }) {
  const writes = sum(health?.ops24h?.writes);
  const reads = sum(health?.ops24h?.reads);
  const deletes = sum(health?.ops24h?.deletes);
  const failed = sum(health?.ops24h?.failed);
  const dlq = sum(health?.ops24h?.dlq);
  const billable = health?.billableToday ?? null;
  const billablePct = billable == null ? null : (billable / OPS_DAY) * 100;
  const retries = health?.retries24h ?? null;
  const failedPair = failed == null && dlq == null ? null : `${compactCount(failed ?? 0)} · ${compactCount(dlq ?? 0)}`;
  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
      <SectionHead title="Last 24 hours" />
      <div className="grid shrink-0 grid-cols-6 divide-x divide-hyper-line outline outline-1 -outline-offset-1 outline-hyper-line" aria-busy={loading}>
        <UsageStat label="Writes" value={loading ? "—" : compactCount(writes)} detail="WriteMessage" loading={loading} />
        <UsageStat
          label="Reads"
          value={loading ? "—" : compactCount(reads)}
          detail={retries != null && retries > 0 ? `incl. ${compactCount(retries)} retries` : "ReadMessage"}
          loading={loading}
        />
        <UsageStat label="Deletes" value={loading ? "—" : compactCount(deletes)} detail="acked" loading={loading} />
        <UsageStat
          label="Failed · DLQ"
          value={loading ? "—" : failedPair ?? "—"}
          detail={failedPair ? "fail · dlq" : "Not reported by Cloudflare"}
          loading={loading}
          danger={failed != null && failed + (dlq ?? 0) > 0}
        />
        <UsageStat label="Lag" value={loading ? "—" : formatMs(health?.lagMs ?? null)} detail="write → consume" loading={loading} />
        <UsageStat
          label="Billable ops"
          value={loading ? "—" : compactCount(billable)}
          detail="of 10K / day"
          loading={loading}
          bar={billablePct ?? undefined}
          barColor="bg-[#3DDC97]"
          pct={billablePct}
        />
      </div>
      <UsageChart
        writes={health?.ops24h?.writes ?? []}
        reads={health?.ops24h?.reads ?? []}
        deletes={health?.ops24h?.deletes ?? []}
        failed={padAdd(health?.ops24h?.failed, health?.ops24h?.dlq)}
        loading={loading}
      />
    </div>
  );
}

function SettingsColumn({
  health,
  loading,
  paused,
  writesAllowed,
  preview,
  productionTarget,
  toggleBusy,
  notice,
  failed,
  onRetry,
  onPause,
  onRetention,
  onDelay,
  onPurge,
}: {
  health: QueueHealth | null;
  loading: boolean;
  paused: boolean | null;
  writesAllowed: boolean;
  preview: boolean;
  productionTarget: string | null;
  toggleBusy: boolean;
  notice: string;
  failed?: boolean;
  onRetry?: () => void;
  onPause: (next: boolean) => void;
  onRetention: () => void;
  onDelay: () => void;
  onPurge: () => void;
}) {
  const consumer = health?.consumer ?? null;
  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden px-5 py-4">
      <SectionHead
        title="Settings"
        aside={
          writesAllowed ? (
            <KebabMenu
              label="Queue actions"
              items={[{ label: "Purge messages", icon: <TrashIcon size={14} />, danger: true, onClick: onPurge }]}
            />
          ) : undefined
        }
      />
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
      <ul className="flex shrink-0 flex-col outline outline-1 -outline-offset-1 outline-hyper-line">
        <li className="flex min-h-[38px] items-center justify-between gap-3 px-3 py-2.5">
          <span className="text-[13px] font-medium text-hyper-ink">Pause delivery</span>
          {loading ? (
            <Skeleton className="h-4 w-8" />
          ) : (
            <button
              type="button"
              role="switch"
              aria-checked={paused === true}
              aria-label="Pause delivery"
              disabled={!writesAllowed || toggleBusy}
              className="defaults-switch"
              onClick={() => onPause(paused !== true)}
            />
          )}
        </li>
        <SettingLine
          label="Message retention"
          value={formatSeconds(health?.retentionSeconds ?? null)}
          loading={loading}
          onEdit={writesAllowed ? onRetention : undefined}
        />
        <SettingLine
          label="Delivery delay"
          value={formatSeconds(health?.deliveryDelaySeconds ?? null, "s")}
          loading={loading}
          onEdit={writesAllowed ? onDelay : undefined}
        />
      </ul>
      <div className="h-0.5 shrink-0" />
      <SectionHead title="Consumer" />
      <div className="flex flex-col bg-hyper-base">
        {loading ? (
          <div className="flex flex-col gap-2 px-3 py-2">
            <Skeleton className="h-3 w-28" />
            <Skeleton className="h-3 w-16" />
            <Skeleton className="h-3 w-20" />
          </div>
        ) : !consumer ? (
          <p className="px-3 py-2 text-[12px] leading-5 text-hyper-subtle">No consumer on this queue</p>
        ) : (
          <>
            <div className="flex items-center gap-2 px-3 py-2">
              <CpuIcon size={12} className="shrink-0 text-hyper-subtle" />
              <span className="min-w-0 flex-1 truncate font-mono text-[11px] font-medium text-hyper-ink">{consumer.name}</span>
              <span className="bg-hyper-tint px-1.5 py-px font-mono text-[11px] font-medium text-hyper-soft">{consumer.type === "http_pull" ? "HTTP" : "Worker"}</span>
            </div>
            <ul className="flex flex-col px-3">
              <InfoRow label="Batch size" value={consumer.batchSize == null ? "—" : String(consumer.batchSize)} mono />
              <InfoRow label="Max retries" value={consumer.maxRetries == null ? "—" : String(consumer.maxRetries)} mono />
              <InfoRow label="Dead letter queue" value={consumer.deadLetterQueue || "—"} mono />
            </ul>
          </>
        )}
      </div>
    </div>
  );
}

function NumberModal({
  title,
  subtitle,
  label,
  value,
  min,
  max,
  step,
  busy,
  notice,
  submitLabel,
  onClose,
  onSubmit,
}: {
  title: string;
  subtitle: string;
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  busy: boolean;
  notice: string;
  submitLabel: string;
  onClose: () => void;
  onSubmit: (value: number) => void;
}) {
  const [next, setNext] = useState(String(value));
  const parsed = Number(next);
  const valid = Number.isFinite(parsed) && parsed >= min && parsed <= max;
  return (
    <FormDialog
      title={title}
      subtitle={subtitle}
      busy={busy}
      submitLabel={submitLabel}
      submitDisabled={!valid}
      notice={notice}
      onClose={onClose}
      onSubmit={() => valid && onSubmit(parsed)}
    >
      <label className="flex flex-col gap-1.5">
        <span className="text-[12px] font-medium text-hyper-ink">{label}</span>
        <input
          type="number"
          min={min}
          max={max}
          step={step}
          className="h-[34px] w-full bg-hyper-canvas px-2.5 text-[13px] text-hyper-ink outline outline-1 -outline-offset-1 outline-hyper-ring focus:outline-hyper-primary"
          value={next}
          onChange={(event) => setNext(event.target.value)}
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

function JurisdictionRow({ value, loading }: { value: string | null; loading: boolean }) {
  return (
    <li className="flex h-[31px] items-center justify-between gap-2 border-b border-hyper-line">
      <span className="text-[12px] text-hyper-subtle">Jurisdiction</span>
      {loading ? (
        <Skeleton className="h-4 w-8" />
      ) : value ? (
        <span className="bg-hyper-tint px-1.5 py-px font-mono text-[11px] font-medium text-hyper-ink">{value}</span>
      ) : (
        <span className="font-mono text-[11px] font-medium text-hyper-ink">—</span>
      )}
    </li>
  );
}

function PartyRow({ label, loading, children }: { label: string; loading: boolean; children: ReactNode }) {
  return (
    <li className="flex h-[27px] items-center justify-between gap-2 border-b border-hyper-line">
      <span className="text-[12px] text-hyper-subtle">{label}</span>
      {loading ? <Skeleton className="h-3 w-24" /> : children}
    </li>
  );
}

function ProducerValue({ producers }: { producers: QueueHealth["producers"] }) {
  if (producers.length === 0) return <span className="font-mono text-[11px] font-medium text-hyper-ink">—</span>;
  const first = producers[0];
  const extra = producers.length - 1;
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <CpuIcon size={11} className="shrink-0 text-hyper-subtle" />
      <span className="truncate font-mono text-[11px] font-medium text-hyper-ink">{first.name}</span>
      {extra > 0 ? <span className="font-mono text-[11px] font-medium text-hyper-subtle">+{extra}</span> : null}
    </span>
  );
}

function ConsumerValue({ health }: { health: QueueHealth | null }) {
  const consumer = health?.consumer;
  if (!consumer) return <span className="font-mono text-[11px] font-medium text-hyper-ink">—</span>;
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <CpuIcon size={11} className="shrink-0 text-hyper-subtle" />
      <span className="truncate font-mono text-[11px] font-medium text-hyper-ink">{consumer.name}</span>
      <StatusDot className="bg-hyper-success" />
    </span>
  );
}

function SettingLine({
  label,
  value,
  loading,
  onEdit,
}: {
  label: string;
  value: string;
  loading?: boolean;
  onEdit?: () => void;
}) {
  return (
    <li className="flex h-[31px] items-center justify-between gap-2 border-t border-hyper-line px-3">
      <span className="text-[12px] text-hyper-subtle">{label}</span>
      {loading ? (
        <Skeleton className="h-3 w-12" />
      ) : (
        <span className="flex shrink-0 items-center gap-1.5">
          <span className="font-mono text-[11px] font-medium text-hyper-ink">{value}</span>
          {onEdit ? (
            <button type="button" className="text-hyper-subtle" aria-label={`Edit ${label}`} onClick={onEdit}>
              <PencilSimpleIcon size={11} />
            </button>
          ) : null}
        </span>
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
  writes,
  reads,
  deletes,
  failed,
  loading,
}: {
  writes: number[];
  reads: number[];
  deletes: number[];
  failed: number[];
  loading?: boolean;
}) {
  const wrt = pad(writes);
  const rd = pad(reads);
  const del = pad(deletes);
  const fail = pad(failed);
  const max = Math.max(1, ...wrt.map((value, index) => value + rd[index] + del[index] + fail[index]));
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-hidden" aria-busy={loading}>
      <div className="flex shrink-0 gap-3.5 text-[11px] text-hyper-subtle">
        <Legend swatch="bg-[#A64DFF]" label="Writes" />
        <Legend swatch="bg-[#3DA9FC]" label="Reads" />
        <Legend swatch="bg-[#2DD4BF]" label="Deletes" />
        <Legend swatch="bg-[#FF4D4D]" label="Failed · DLQ" />
      </div>
      <div className="flex min-h-0 flex-1 items-end gap-[3px]" role={loading ? "status" : undefined} aria-label={loading ? "Loading chart" : "Queue operations over 24 hours"}>
        {(loading ? CHART_SKELETON : wrt).map((value, index) => {
          const write = loading ? Math.max(4, value / 4) : wrt[index];
          const read = loading ? value : rd[index];
          const deleteValue = loading ? Math.max(4, value / 4) : del[index];
          const failValue = loading ? 0 : fail[index];
          const total = write + read + deleteValue + failValue;
          const height = loading ? value : Math.max(8, (total / max) * 100);
          return (
            <span key={index} className="flex min-w-0 flex-1 flex-col justify-end gap-px" style={{ height: `${height}%` }}>
              {failValue > 0 ? <span className="w-full bg-[#FF4D4D]" style={{ height: `${Math.max(2, (failValue / Math.max(total, 1)) * 100)}%` }} /> : null}
              {write > 0 || loading ? (
                <span className={loading ? "fp-skeleton-rect w-full" : "w-full bg-[#A64DFFB3]"} style={{ height: `${Math.max(4, (write / Math.max(total, 1)) * 100)}%` }} />
              ) : null}
              {deleteValue > 0 || loading ? (
                <span className={loading ? "fp-skeleton-rect w-full" : "w-full bg-[#2DD4BF99]"} style={{ height: `${Math.max(4, (deleteValue / Math.max(total, 1)) * 100)}%` }} />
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

function padAdd(a: number[] | undefined, b: number[] | undefined): number[] {
  const left = pad(a ?? []);
  const right = pad(b ?? []);
  return left.map((value, index) => value + right[index]);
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
  return `${value.toFixed(value >= 10 ? 0 : 1).replace(/\.0$/, "")} ${units[unit]}`;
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
  return `${Math.round(ms)} ms`;
}

function formatPct(percent: number): string {
  if (percent > 0 && percent < 0.1) return "<0.1%";
  return `${percent.toFixed(1)}%`;
}

function formatSeconds(value: number | null, unit?: "s"): string {
  if (value == null || !Number.isFinite(value)) return "—";
  if (unit === "s") return `${value} s`;
  if (value === 0) return "0 s";
  if (value % 86_400 === 0) {
    const days = value / 86_400;
    return `${days} day${days === 1 ? "" : "s"}`;
  }
  if (value % 3600 === 0) return `${value / 3600} h`;
  if (value % 60 === 0) return `${value / 60} m`;
  return `${value} s`;
}

function secondsToDaysInput(value: number | null): number {
  if (value == null || !Number.isFinite(value) || value <= 0) return 4;
  return Math.max(1, Math.round(value / 86_400));
}

function formatAge(iso: string | null): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "—";
  const delta = Math.max(0, Date.now() - ms);
  const hours = Math.floor(delta / 3_600_000);
  const minutes = Math.floor((delta % 3_600_000) / 60_000);
  if (hours <= 0 && minutes <= 0) return "<1m";
  if (hours <= 0) return `${minutes}m`;
  return `${hours}h ${minutes}m`;
}

function errorCopy(code: string): string {
  if (code === "reconnect") return "Reconnect Cloudflare to change this queue.";
  if (code === "queue_unauthorized") return "Cloudflare refused the query. The connect grant needs Queues read.";
  if (code === "queue_write_unauthorized") return "Cloudflare refused the write. Reconnect so the grant includes Queues write.";
  if (code === "not_found") return "This queue is not in the connected Worker scan.";
  if (code === "invalid_input") return "Check the value and try again.";
  if (code === "worker_not_selected") return "Choose a Worker on the Connect screen.";
  if (code === "not_connected") return "Connect Cloudflare and choose a Worker.";
  if (code === "cloudflare_request_failed") return "Couldn't load usage from Cloudflare.";
  return "Could not save that change.";
}
