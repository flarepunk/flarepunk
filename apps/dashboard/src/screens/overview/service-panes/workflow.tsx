import {
  ArrowClockwiseIcon,
  LightningIcon,
  PauseIcon,
  PencilSimpleIcon,
  PlayIcon,
  StopCircleIcon,
  TrashIcon,
  WarningIcon,
} from "@phosphor-icons/react";
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { describeCron } from "../cron.ts";
import type { Resource } from "../model.ts";
import {
  connectWorkflowDeleteInstance,
  connectWorkflowHealth,
  connectWorkflowInstance,
  connectWorkflowInstances,
  connectWorkflowMetrics,
  connectWorkflowRetry,
  connectWorkflowSettings,
  connectWorkflowStatus,
  connectWorkflowTrigger,
  type WorkflowCounts,
  type WorkflowHealth,
  type WorkflowInstance,
  type WorkflowInstanceDetail,
  type WorkflowInstancePage,
  type WorkflowMetrics,
  type WorkflowRange,
  type WorkflowRetention,
  type WorkflowSchedule,
  type WorkflowSettingsPatch,
  type WorkflowSettingsResult,
  type WorkflowStatus,
} from "../../../service-apis/workflow.ts";
import { ConfirmDialog, FormDialog, KebabMenu } from "./modal-shell.tsx";
import { IdRow, NameRow, SectionHead, SelectField, Skeleton, StatusDot, type ServicePaneProps } from "./shared.tsx";
import { cloudflareDashUrl } from "../dash-url.ts";

const DAY_MS = 86_400_000;
const CHART_SKELETON = [42, 38, 33, 28, 26, 24, 27, 34, 46, 58, 68, 72, 78, 74, 70, 73, 86, 88, 82, 68, 60, 56, 48, 44];

// The eight countable statuses, in the exact column order. `waitingForPause` is folded
// into `waiting` by the API, so it only ever appears on instances, never in counts.
type StatusKey = "complete" | "errored" | "queued" | "running" | "paused" | "waiting" | "rollingBack" | "terminated";
type Filter = WorkflowStatus | "all";
type MetricKey = "instances" | "steps" | "retries" | "wallTime";
type ExpandedState = { id: string; state: "loading" | "ready" | "error" };
type KebabItem = { label: string; icon: ReactNode; danger?: boolean; onClick: () => void };
type Modal =
  | { kind: "trigger" }
  | { kind: "terminate"; instance: WorkflowInstance }
  | { kind: "delete"; instance: WorkflowInstance }
  | { kind: "successRetention" }
  | { kind: "errorRetention" }
  | { kind: "steps" };

const STATUS_ROWS: { key: StatusKey; label: string }[] = [
  { key: "complete", label: "Complete" },
  { key: "errored", label: "Error" },
  { key: "queued", label: "Queued" },
  { key: "running", label: "Running" },
  { key: "paused", label: "Paused" },
  { key: "waiting", label: "Waiting" },
  { key: "rollingBack", label: "Rolling back" },
  { key: "terminated", label: "Terminated" },
];

const statusTone: Record<WorkflowStatus, { dot: string; chip: string }> = {
  complete: { dot: "bg-hyper-success", chip: "bg-[#3DDC971A] text-hyper-success" },
  errored: { dot: "bg-hyper-danger", chip: "bg-hyper-danger/10 text-hyper-danger" },
  queued: { dot: "bg-hyper-muted", chip: "bg-hyper-tint text-hyper-subtle" },
  running: { dot: "bg-hyper-info", chip: "bg-hyper-info/10 text-hyper-info" },
  paused: { dot: "bg-hyper-warning", chip: "bg-[#FFC94D1A] text-hyper-warning" },
  waitingForPause: { dot: "bg-hyper-warning", chip: "bg-[#FFC94D1A] text-hyper-warning" },
  waiting: { dot: "bg-[#2DD4BF]", chip: "bg-[#2DD4BF1A] text-hyper-soft" },
  rollingBack: { dot: "bg-hyper-warning", chip: "bg-[#FFC94D1A] text-hyper-warning" },
  terminated: { dot: "bg-hyper-muted", chip: "bg-hyper-tint text-hyper-subtle" },
};

const statusLabel: Record<WorkflowStatus, string> = {
  complete: "Complete",
  errored: "Error",
  queued: "Queued",
  running: "Running",
  paused: "Paused",
  waitingForPause: "Pausing",
  waiting: "Waiting",
  rollingBack: "Rolling back",
  terminated: "Terminated",
};

// Compact chip labels for the 30px instance rows, where "Rolling back" does not fit.
const rowStatusLabel: Record<WorkflowStatus, string> = { ...statusLabel, rollingBack: "Rollback" };

const RANGES: { value: WorkflowRange; label: string }[] = [
  { value: "24h", label: "24h" },
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
];

const METRICS: { key: MetricKey; label: string }[] = [
  { key: "instances", label: "Instances" },
  { key: "steps", label: "Steps" },
  { key: "retries", label: "Retries" },
  { key: "wallTime", label: "Wall time" },
];

const METRIC_BAR: Record<MetricKey, string> = {
  instances: "bg-[#3DA9FC8C]",
  steps: "bg-[#3DA9FC8C]",
  retries: "bg-[#A64DFFB3]",
  wallTime: "bg-[#2DD4BF99]",
};

// One bucket per hour (24h), six hours (7d) and day (30d) — matches the API contract.
const EXPECTED_BUCKETS: Record<WorkflowRange, number> = { "24h": 24, "7d": 28, "30d": 30 };

export function WorkflowPane({ resource, cloudOrigin, preview, productionTarget, onRefresh, onHeader }: ServicePaneProps) {
  const resourceId = resource.resourceId ?? "";
  const writesAllowed = preview === false && cloudOrigin !== "" && resourceId !== "";

  const [health, setHealth] = useState<WorkflowHealth | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">(cloudOrigin && resourceId ? "loading" : "ready");
  const [notice, setNotice] = useState("");
  const [noticeError, setNoticeError] = useState(false);
  const [tick, setTick] = useState(0);

  const [filter, setFilter] = useState<Filter>("all");
  const [page, setPage] = useState<WorkflowInstancePage | null>(null);
  const [pageBusy, setPageBusy] = useState(false);
  const [pageError, setPageError] = useState(false);
  const [moreBusy, setMoreBusy] = useState(false);
  const pageRequest = useRef(0);

  const [range, setRange] = useState<WorkflowRange>("24h");
  const [metrics, setMetrics] = useState<WorkflowMetrics | null>(null);
  const [metricsBusy, setMetricsBusy] = useState(false);
  const [metricsError, setMetricsError] = useState(false);
  const [metric, setMetric] = useState<MetricKey>("instances");

  const [expanded, setExpanded] = useState<ExpandedState | null>(null);
  const [details, setDetails] = useState<Map<string, WorkflowInstanceDetail>>(new Map());

  const [settingsOverlay, setSettingsOverlay] = useState<WorkflowSettingsResult | null>(null);
  const [modal, setModal] = useState<Modal | null>(null);
  const [busy, setBusy] = useState(false);
  const [modalNotice, setModalNotice] = useState("");

  const hasHealth = useRef(false);
  hasHealth.current = health != null;

  useEffect(() => {
    setHealth(null);
    setNotice("");
    setNoticeError(false);
    setModal(null);
    setModalNotice("");
    setBusy(false);
    setStatus(cloudOrigin && resourceId ? "loading" : "ready");
    setFilter("all");
    setPage(null);
    setPageBusy(false);
    setPageError(false);
    setMoreBusy(false);
    pageRequest.current = 0;
    setRange("24h");
    setMetrics(null);
    setMetricsBusy(false);
    setMetricsError(false);
    setMetric("instances");
    setExpanded(null);
    setDetails(new Map());
    setSettingsOverlay(null);
  }, [cloudOrigin, resourceId]);

  useEffect(() => {
    if (!cloudOrigin || !resourceId) {
      setHealth(null);
      setStatus("ready");
      return;
    }
    const controller = new AbortController();
    if (!hasHealth.current) setStatus("loading");
    void connectWorkflowHealth(cloudOrigin, resourceId, "24h", controller.signal)
      .then((row) => {
        if (controller.signal.aborted) return;
        setHealth(row);
        setStatus("ready");
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setNoticeError(true);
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

  // Health is only known after the fetch, so the shell's chip is pushed from here.
  const header = useMemo(() => {
    if (!health) return null;
    if (health.counts.total == null) return { healthTone: "warning" as const, healthLabel: "No instance data" };
    const errored = health.counts.errored ?? 0;
    if (errored > 0) return { healthTone: "danger" as const, healthLabel: `${errored} errored` };
    const attention = (health.counts.rollingBack ?? 0) + (health.counts.paused ?? 0) + (health.counts.waiting ?? 0);
    if (attention > 0) return { healthTone: "warning" as const, healthLabel: `${attention} need attention` };
    return { healthTone: "ok" as const, healthLabel: "Healthy" };
  }, [health]);

  useEffect(() => {
    onHeader?.(header);
    return () => onHeader?.(null);
  }, [header, onHeader]);

  const loading = status === "loading" && !health;
  const live = health;
  const counts = live?.counts ?? null;
  const retention: WorkflowRetention | null = live
    ? {
        successMs: settingsOverlay && settingsOverlay.retention.successMs != null ? settingsOverlay.retention.successMs : live.retention.successMs,
        errorMs: settingsOverlay && settingsOverlay.retention.errorMs != null ? settingsOverlay.retention.errorMs : live.retention.errorMs,
        maxSuccessMs: live.retention.maxSuccessMs,
        maxErrorMs: live.retention.maxErrorMs,
      }
    : null;
  const stepLimit = settingsOverlay?.limits.steps != null ? settingsOverlay.limits.steps : live?.limits.steps ?? null;
  const maxSteps = live?.limits.maxSteps ?? null;
  const concurrency = live?.concurrency ?? null;
  const schedules = live?.schedules ?? [];
  const shownMetrics = metrics && metrics.range === range ? metrics : range === "24h" ? live?.metrics ?? null : null;
  const filterLabel = filter === "all" ? "" : STATUS_ROWS.find((row) => row.key === filter)?.label ?? "";
  const listLoading = loading || pageBusy;
  const listNotice = pageError ? "Couldn't load instances for this filter." : status === "error" ? notice : "";
  const metricsBusyAll = loading || metricsBusy;
  const metricsSkeleton = metricsBusyAll && shownMetrics == null;

  function loadPage(next: Filter) {
    setPageError(false);
    if (next === "all" || !cloudOrigin || !resourceId) {
      setPage(null);
      return;
    }
    const request = ++pageRequest.current;
    setPageBusy(true);
    void connectWorkflowInstances(cloudOrigin, resourceId, { status: next })
      .then((row) => {
        if (pageRequest.current === request) setPage(row);
      })
      .catch(() => {
        if (pageRequest.current !== request) return;
        // Leave the previous rows in place; the notice explains the failure.
        setPageError(true);
      })
      .finally(() => {
        if (pageRequest.current === request) setPageBusy(false);
      });
  }

  // Cursor pagination: append the next page to whatever is on screen.
  function loadMore() {
    const cursor = page?.cursor ?? health?.cursor ?? null;
    if (!cursor || moreBusy || !cloudOrigin || !resourceId) return;
    const current = page?.instances ?? health?.instances ?? [];
    setMoreBusy(true);
    setPageError(false);
    void connectWorkflowInstances(cloudOrigin, resourceId, { status: filter, cursor })
      .then((next) => setPage({ instances: [...current, ...next.instances], cursor: next.cursor, truncated: next.truncated }))
      .catch(() => setPageError(true))
      .finally(() => setMoreBusy(false));
  }

  function pickFilter(next: Filter) {
    if (next === filter) return;
    setFilter(next);
    loadPage(next);
  }

  function toggleFilter(next: StatusKey) {
    pickFilter(filter === next ? "all" : next);
  }

  function loadMetrics(next: WorkflowRange) {
    if (!cloudOrigin || !resourceId) return;
    setMetricsBusy(true);
    setMetricsError(false);
    void connectWorkflowMetrics(cloudOrigin, resourceId, next)
      .then((row) => setMetrics(row))
      .catch(() => setMetricsError(true))
      .finally(() => setMetricsBusy(false));
  }

  function pickRange(next: WorkflowRange) {
    if (next === range) return;
    setRange(next);
    setMetricsError(false);
    if (next === "24h") {
      // Health already carries the 24h series; drop the override so it shows again.
      setMetrics(null);
      return;
    }
    loadMetrics(next);
  }

  function loadDetail(id: string) {
    setExpanded((current) => (current?.id === id ? { id, state: "loading" } : current));
    if (!cloudOrigin || !resourceId) {
      setExpanded((current) => (current?.id === id ? { id, state: "error" } : current));
      return;
    }
    void connectWorkflowInstance(cloudOrigin, resourceId, id)
      .then((detail) => {
        setDetails((current) => new Map(current).set(id, detail));
        setExpanded((current) => (current?.id === id ? { id, state: "ready" } : current));
      })
      .catch(() => setExpanded((current) => (current?.id === id ? { id, state: "error" } : current)));
  }

  function openInstance(id: string) {
    if (expanded?.id === id) {
      setExpanded(null);
      return;
    }
    if (details.has(id)) {
      setExpanded({ id, state: "ready" });
      return;
    }
    setExpanded({ id, state: "loading" });
    loadDetail(id);
  }

  function refreshDetail(id: string) {
    if (!cloudOrigin || !resourceId) return;
    void connectWorkflowInstance(cloudOrigin, resourceId, id)
      .then((detail) => {
        setDetails((current) => new Map(current).set(id, detail));
        setExpanded((current) => (current?.id === id && current.state !== "ready" ? { id, state: "ready" } : current));
      })
      .catch(() => setExpanded((current) => (current?.id === id ? { id, state: "error" } : current)));
  }

  function afterWrite(message: string) {
    setNoticeError(false);
    setNotice(message);
    if (filter !== "all") loadPage(filter);
    setTick((current) => current + 1);
    onRefresh?.();
  }

  async function retryInstance(row: WorkflowInstance) {
    if (!writesAllowed || busy) return;
    const from = failedStepFrom(details.get(row.id));
    setBusy(true);
    setNotice("");
    setNoticeError(false);
    try {
      await connectWorkflowRetry(cloudOrigin, resourceId, row.id, from);
      afterWrite(`Instance ${shortId(row.id)} restarted.`);
      refreshDetail(row.id);
    } catch (reason: unknown) {
      setNoticeError(true);
      setNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
    } finally {
      setBusy(false);
    }
  }

  async function pauseInstance(row: WorkflowInstance) {
    if (!writesAllowed || busy) return;
    setBusy(true);
    setNotice("");
    setNoticeError(false);
    try {
      await connectWorkflowStatus(cloudOrigin, resourceId, row.id, "pause");
      afterWrite(`Instance ${shortId(row.id)} paused.`);
      refreshDetail(row.id);
    } catch (reason: unknown) {
      setNoticeError(true);
      setNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
    } finally {
      setBusy(false);
    }
  }

  async function resumeInstance(row: WorkflowInstance) {
    if (!writesAllowed || busy) return;
    setBusy(true);
    setNotice("");
    setNoticeError(false);
    try {
      await connectWorkflowStatus(cloudOrigin, resourceId, row.id, "resume");
      afterWrite(`Instance ${shortId(row.id)} resumed.`);
      refreshDetail(row.id);
    } catch (reason: unknown) {
      setNoticeError(true);
      setNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
    } finally {
      setBusy(false);
    }
  }

  async function terminateInstance(row: WorkflowInstance, rollback = false) {
    if (!writesAllowed || busy) return;
    setBusy(true);
    setModalNotice("");
    try {
      await connectWorkflowStatus(cloudOrigin, resourceId, row.id, "terminate", rollback);
      setModal(null);
      afterWrite(`Instance ${shortId(row.id)} terminated.`);
      refreshDetail(row.id);
    } catch (reason: unknown) {
      setModalNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
    } finally {
      setBusy(false);
    }
  }

  async function deleteInstance(row: WorkflowInstance) {
    if (!writesAllowed || busy) return;
    setBusy(true);
    setModalNotice("");
    try {
      await connectWorkflowDeleteInstance(cloudOrigin, resourceId, row.id);
      setModal(null);
      setDetails((current) => {
        const next = new Map(current);
        next.delete(row.id);
        return next;
      });
      if (expanded?.id === row.id) setExpanded(null);
      afterWrite(`Instance ${shortId(row.id)} deleted.`);
    } catch (reason: unknown) {
      setModalNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
    } finally {
      setBusy(false);
    }
  }

  async function triggerInstance(params: unknown, instanceId: string | undefined) {
    if (!writesAllowed || busy) return;
    setBusy(true);
    setModalNotice("");
    try {
      const result = await connectWorkflowTrigger(cloudOrigin, resourceId, params, instanceId);
      setModal(null);
      afterWrite(result.id ? `Instance ${shortId(result.id)} started.` : "New instance started.");
    } catch (reason: unknown) {
      setModalNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
    } finally {
      setBusy(false);
    }
  }

  async function saveSettings(patch: WorkflowSettingsPatch) {
    if (!writesAllowed || busy) return;
    setBusy(true);
    setModalNotice("");
    try {
      const result = await connectWorkflowSettings(cloudOrigin, resourceId, patch);
      setSettingsOverlay(result);
      setModal(null);
      afterWrite("Settings saved.");
    } catch (reason: unknown) {
      setModalNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid h-full grid-cols-1 divide-y divide-hyper-line overflow-x-auto overflow-y-hidden lg:grid-cols-[19rem_minmax(23rem,1fr)_19rem_17rem] lg:divide-x lg:divide-y-0">
      <WorkflowColumn
        resource={resource}
        health={live}
        loading={loading}
        filter={filter}
        retentionMs={retention?.successMs ?? null}
        filterDisabled={!cloudOrigin || !resourceId}
        onToggleFilter={toggleFilter}
      />
      <InstancesColumn
        health={live}
        page={page}
        filter={filter}
        filterLabel={filterLabel}
        expanded={expanded}
        details={details}
        listLoading={listLoading}
        notice={listNotice}
        total={counts?.total ?? null}
        retentionMs={retention?.successMs ?? null}
        writesAllowed={writesAllowed}
        selectDisabled={pageBusy}
        onNoticeRetry={() => (pageError ? loadPage(filter) : setTick((current) => current + 1))}
        moreBusy={moreBusy}
        onMore={loadMore}
        onFilter={pickFilter}
        onOpen={openInstance}
        onReloadDetail={loadDetail}
        onRetry={retryInstance}
        onPause={pauseInstance}
        onResume={resumeInstance}
        onTerminate={(row) => {
          setModalNotice("");
          setModal({ kind: "terminate", instance: row });
        }}
        onDelete={(row) => {
          setModalNotice("");
          setModal({ kind: "delete", instance: row });
        }}
      />
      <MetricsColumn
        metrics={shownMetrics}
        skeleton={metricsSkeleton}
        busy={metricsBusyAll}
        error={metricsError}
        range={range}
        metric={metric}
        onRange={pickRange}
        onMetric={setMetric}
        onRetry={() => loadMetrics(range)}
      />
      <SettingsColumn
        retention={retention}
        stepLimit={stepLimit}
        concurrency={concurrency}
        schedules={schedules}
        loading={loading}
        writesAllowed={writesAllowed}
        preview={preview}
        productionTarget={productionTarget}
        notice={notice}
        noticeError={noticeError}
        failed={status === "error"}
        onRetry={() => {
          setNotice("");
          setNoticeError(false);
          setTick((current) => current + 1);
        }}
        onTrigger={() => {
          setModalNotice("");
          setModal({ kind: "trigger" });
        }}
        onEditSuccess={() => {
          setModalNotice("");
          setModal({ kind: "successRetention" });
        }}
        onEditError={() => {
          setModalNotice("");
          setModal({ kind: "errorRetention" });
        }}
        onEditSteps={() => {
          setModalNotice("");
          setModal({ kind: "steps" });
        }}
      />
      {modal?.kind === "successRetention" && live ? (
        <NumberModal
          title="Success retention"
          subtitle="Completed instances are kept this long. Applies to instances created after saving."
          label="Retention (days)"
          value={retentionDaysInput(retention?.successMs ?? null)}
          min={1}
          max={retentionMaxDays(retention?.maxSuccessMs ?? null)}
          step={1}
          busy={busy}
          notice={modalNotice}
          submitLabel="Save"
          onClose={() => !busy && setModal(null)}
          onSubmit={(days) => void saveSettings({ successRetentionMs: Math.round(days * DAY_MS) })}
        />
      ) : null}
      {modal?.kind === "errorRetention" && live ? (
        <NumberModal
          title="Error retention"
          subtitle="Failed instances are kept this long so they can be retried. Applies to instances created after saving."
          label="Retention (days)"
          value={retentionDaysInput(retention?.errorMs ?? null)}
          min={1}
          max={retentionMaxDays(retention?.maxErrorMs ?? null)}
          step={1}
          busy={busy}
          notice={modalNotice}
          submitLabel="Save"
          onClose={() => !busy && setModal(null)}
          onSubmit={(days) => void saveSettings({ errorRetentionMs: Math.round(days * DAY_MS) })}
        />
      ) : null}
      {modal?.kind === "steps" && live ? (
        <NumberModal
          title="Step limit"
          subtitle="Maximum steps per instance. Workers Paid allows up to 25,000 steps per instance."
          label="Steps"
          value={stepLimit ?? 10_000}
          min={1}
          max={maxSteps ?? 25_000}
          step={1000}
          busy={busy}
          notice={modalNotice}
          submitLabel="Save"
          onClose={() => !busy && setModal(null)}
          onSubmit={(steps) => void saveSettings({ steps: Math.round(steps) })}
        />
      ) : null}
      {modal?.kind === "terminate" ? (
        <TerminateModal
          busy={busy}
          notice={modalNotice}
          onClose={() => !busy && setModal(null)}
          onSubmit={(rollback) => void terminateInstance(modal.instance, rollback)}
        />
      ) : null}
      {modal?.kind === "delete" ? (
        <ConfirmDialog
          title="Delete this instance?"
          subtitle={`This permanently deletes instance ${shortId(modal.instance.id)} and its stored state. It cannot be undone.`}
          busy={busy}
          notice={modalNotice}
          onClose={() => !busy && setModal(null)}
          onConfirm={() => void deleteInstance(modal.instance)}
        />
      ) : null}
      {modal?.kind === "trigger" ? (
        <TriggerModal
          busy={busy}
          notice={modalNotice}
          onClose={() => !busy && setModal(null)}
          onSubmit={(params, instanceId) => void triggerInstance(params, instanceId)}
        />
      ) : null}
    </div>
  );
}

function WorkflowColumn({
  resource,
  health,
  loading,
  filter,
  retentionMs,
  filterDisabled,
  onToggleFilter,
}: {
  resource: Resource;
  health: WorkflowHealth | null;
  loading: boolean;
  filter: Filter;
  retentionMs: number | null;
  filterDisabled: boolean;
  onToggleFilter: (status: StatusKey) => void;
}) {
  const counts = health?.counts ?? null;
  const total = counts?.total ?? null;
  return (
    <div className="flex h-full min-h-0 flex-col gap-2 overflow-hidden px-5 py-4">
      <SectionHead title="Workflow" />
      <ul className="flex min-h-0 flex-col overflow-hidden">
        <NameRow value={health?.name || resource.name} href={cloudflareDashUrl("workflow")} loading={loading} />
        <IdRow value={health?.id || undefined} loading={loading} />
        <InfoRow label="Class" value={health?.className ?? ""} loading={loading} mono />
        <InfoRow label="Worker" value={health?.scriptName ?? ""} loading={loading} mono info />
        <InfoRow label="Created" value={formatDate(health?.createdAt)} loading={loading} mono />
        {health?.jurisdiction ? <JurisdictionRow value={health.jurisdiction} /> : null}
      </ul>
      <SectionHead title="Instances" aside={<span className="font-mono text-[11px] font-medium text-hyper-subtle">snapshot</span>} />
      <div className="flex shrink-0 flex-col gap-0.5 bg-hyper-base p-2.5">
        {loading ? (
          <>
            <div className="flex items-end justify-between gap-2">
              <Skeleton className="h-5 w-24" />
              <Skeleton className="h-3 w-16" />
            </div>
            <div className="grid grid-cols-2 gap-x-2">
              {STATUS_ROWS.map((row) => (
                <span key={row.key} className="flex h-[16px] items-center justify-between">
                  <Skeleton className="h-3 w-20" />
                  <Skeleton className="h-3 w-5" />
                </span>
              ))}
            </div>
            <Skeleton className="h-1.5 w-full" />
          </>
        ) : (
          <>
            <span className="flex items-baseline gap-1.5">
              <span className="text-[20px] leading-none font-semibold text-hyper-ink">{total == null ? "—" : total.toLocaleString()}</span>
              <span className="text-[11px] leading-none text-hyper-subtle">retained · {formatRetention(retentionMs)}</span>
            </span>
            <div className="grid grid-cols-2 gap-x-2">
              {STATUS_ROWS.map((row) => (
                <StatusCountRow
                  key={row.key}
                  label={row.label}
                  dot={statusTone[row.key].dot}
                  count={counts?.[row.key] ?? null}
                  selected={filter === row.key}
                  disabled={filterDisabled}
                  onClick={() => onToggleFilter(row.key)}
                />
              ))}
            </div>
            {total != null && total > 0 ? <DistributionBar counts={counts} total={total} /> : null}
          </>
        )}
      </div>
    </div>
  );
}

function StatusCountRow({
  label,
  dot,
  count,
  selected,
  disabled,
  onClick,
}: {
  label: string;
  dot: string;
  count: number | null;
  selected: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`flex h-[16px] items-center justify-between gap-1.5 px-1 text-left ${selected ? "bg-hyper-tint" : ""}`}
      aria-pressed={selected}
      disabled={disabled}
      onClick={onClick}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <StatusDot className={dot} />
        <span className="truncate text-[11px] leading-none text-hyper-subtle">{label}</span>
      </span>
      <span className="font-mono text-[11px] leading-none font-medium text-hyper-ink">{count == null ? "—" : count.toLocaleString()}</span>
    </button>
  );
}

function DistributionBar({ counts, total }: { counts: WorkflowCounts | null; total: number }) {
  return (
    <span className="flex h-1.5 w-full overflow-hidden rounded-sm bg-hyper-line">
      {STATUS_ROWS.map((row) => {
        const count = counts?.[row.key] ?? 0;
        if (count <= 0) return null;
        const pct = Math.min(100, (count / total) * 100);
        return (
          <span key={row.key} className={statusTone[row.key].dot} style={{ width: `${pct}%` }} title={`${row.label} ${count.toLocaleString()} · ${formatPct(pct)}`} />
        );
      })}
    </span>
  );
}

function InfoRow({ label, value, title, loading, mono, info }: { label: string; value: string; title?: string; loading?: boolean; mono?: boolean; info?: boolean }) {
  return (
    <li className="flex h-[27px] items-center justify-between gap-2 border-b border-hyper-line">
      <span className="text-[12px] text-hyper-subtle">{label}</span>
      {loading ? (
        <Skeleton className="h-3 w-24" />
      ) : (
        <span className={`truncate text-[11px] font-medium ${info ? "text-hyper-info" : "text-hyper-ink"} ${mono ? "font-mono" : ""}`} title={title}>
          {value || "—"}
        </span>
      )}
    </li>
  );
}

function JurisdictionRow({ value }: { value: string }) {
  return (
    <li className="flex h-[27px] items-center justify-between gap-2 border-b border-hyper-line">
      <span className="text-[12px] text-hyper-subtle">Jurisdiction</span>
      <span className="bg-hyper-tint px-1.5 py-px font-mono text-[11px] font-medium text-hyper-ink">{value}</span>
    </li>
  );
}

function InstancesColumn({
  health,
  page,
  filter,
  filterLabel,
  expanded,
  details,
  listLoading,
  notice,
  total,
  retentionMs,
  writesAllowed,
  selectDisabled,
  onNoticeRetry,
  moreBusy,
  onMore,
  onFilter,
  onOpen,
  onReloadDetail,
  onRetry,
  onPause,
  onResume,
  onTerminate,
  onDelete,
}: {
  health: WorkflowHealth | null;
  page: WorkflowInstancePage | null;
  filter: Filter;
  filterLabel: string;
  expanded: ExpandedState | null;
  details: Map<string, WorkflowInstanceDetail>;
  listLoading: boolean;
  notice: string;
  total: number | null;
  retentionMs: number | null;
  writesAllowed: boolean;
  selectDisabled: boolean;
  onNoticeRetry: () => void;
  moreBusy: boolean;
  onMore: () => void;
  onFilter: (next: Filter) => void;
  onOpen: (id: string) => void;
  onReloadDetail: (id: string) => void;
  onRetry: (row: WorkflowInstance) => void;
  onPause: (row: WorkflowInstance) => void;
  onResume: (row: WorkflowInstance) => void;
  onTerminate: (row: WorkflowInstance) => void;
  onDelete: (row: WorkflowInstance) => void;
}) {
  const instances = page?.instances ?? health?.instances ?? [];
  const truncated = page?.truncated ?? health?.truncated ?? false;
  const expandedId = expanded?.id ?? null;
  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden px-5 py-4">
      <SectionHead
        title={`Instances${filterLabel ? ` · ${filterLabel}` : ""}`}
        aside={
          <SelectField compact label="Status" value={filter} onChange={(next) => onFilter(toFilter(next))} disabled={selectDisabled}>
            <option value="all">All</option>
            {STATUS_ROWS.map((row) => (
              <option key={row.key} value={row.key}>
                {row.label}
              </option>
            ))}
          </SelectField>
        }
      />
      {notice ? (
        <p className="flex shrink-0 items-center gap-2 text-[11px] leading-snug text-hyper-danger">
          <WarningIcon size={12} className="shrink-0" />
          <span className="min-w-0">{notice}</span>
          <button type="button" className="shrink-0 font-medium text-hyper-primary" onClick={onNoticeRetry}>
            Retry
          </button>
        </p>
      ) : null}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-hyper-base" aria-busy={listLoading}>
        <div className="flex h-7 shrink-0 items-center gap-2 overflow-hidden border-b border-b-hyper-line border-l-2 border-l-transparent px-3 text-[10px] font-semibold tracking-[0.06em] whitespace-nowrap text-hyper-subtle uppercase">
          <span className="w-[76px] shrink-0">Status</span>
          <span className="min-w-0 flex-1 overflow-hidden">Instance</span>
          <span className="w-[48px] shrink-0">Started</span>
          <span className="w-[56px] shrink-0 text-right">Duration</span>
          <span className="w-[36px] shrink-0 text-right">Steps</span>
          <span className="w-6 shrink-0" />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {listLoading ? (
            <InstanceSkeletonRows />
          ) : health == null ? (
            notice ? null : <p className="px-3 py-3 text-[11px] text-hyper-subtle">Connect Cloudflare to load instances.</p>
          ) : instances.length === 0 ? (
            <p className="px-3 py-3 text-[11px] text-hyper-subtle">
              {filter === "all" ? "No instances in the retention window." : "No instances match this filter."}
            </p>
          ) : (
            instances.map((row) => (
              <Fragment key={row.id}>
                <InstanceRow
                  row={row}
                  expanded={expandedId === row.id}
                  writesAllowed={writesAllowed}
                  onOpen={onOpen}
                  onRetry={() => onRetry(row)}
                  onPause={() => onPause(row)}
                  onResume={() => onResume(row)}
                  onTerminate={() => onTerminate(row)}
                  onDelete={() => onDelete(row)}
                />
                {expandedId === row.id ? (
                  <ExpandedBlock
                    row={row}
                    state={expanded?.state ?? "loading"}
                    detail={details.get(row.id) ?? null}
                    writesAllowed={writesAllowed}
                    onReload={() => onReloadDetail(row.id)}
                    onRetry={() => onRetry(row)}
                    onTerminate={() => onTerminate(row)}
                    onDelete={() => onDelete(row)}
                  />
                ) : null}
              </Fragment>
            ))
          )}
        </div>
      </div>
      {health == null ? null : (
        <p className="flex shrink-0 items-center justify-between gap-2 text-[10px] leading-[14px] text-hyper-subtle">
          <span className="min-w-0">
            {listLoading
              ? "Loading instances…"
              : `Showing latest ${instances.length}${filter === "all" ? "" : ` ${filterLabel.toLowerCase()}`} of ${total == null ? "—" : total.toLocaleString()} · ${formatRetention(retentionMs)} retention`}
          </span>
          {truncated && !listLoading ? (
            <button type="button" className="shrink-0 font-medium text-hyper-primary disabled:opacity-40" disabled={moreBusy} onClick={onMore}>
              {moreBusy ? "Loading…" : "Load more"}
            </button>
          ) : null}
        </p>
      )}
    </div>
  );
}

function InstanceRow({
  row,
  expanded,
  writesAllowed,
  onOpen,
  onRetry,
  onPause,
  onResume,
  onTerminate,
  onDelete,
}: {
  row: WorkflowInstance;
  expanded: boolean;
  writesAllowed: boolean;
  onOpen: (id: string) => void;
  onRetry: () => void;
  onPause: () => void;
  onResume: () => void;
  onTerminate: () => void;
  onDelete: () => void;
}) {
  const status = row.status;
  const items: KebabItem[] = [];
  if (status === "errored" || status === "terminated" || status === "complete") {
    items.push({ label: "Retry", icon: <ArrowClockwiseIcon size={14} />, onClick: onRetry });
  }
  if (status === "running" || status === "waiting") {
    items.push({ label: "Pause", icon: <PauseIcon size={14} />, onClick: onPause });
  }
  if (status === "paused" || status === "waitingForPause") {
    items.push({ label: "Resume", icon: <PlayIcon size={14} />, onClick: onResume });
  }
  if (status === "queued" || status === "running" || status === "waiting" || status === "paused" || status === "waitingForPause" || status === "rollingBack") {
    items.push({ label: "Terminate…", icon: <StopCircleIcon size={14} />, danger: true, onClick: onTerminate });
  }
  items.push({ label: "Delete", icon: <TrashIcon size={14} />, danger: true, onClick: onDelete });
  return (
    <div
      className={`flex h-[30px] shrink-0 items-center gap-2 border-b border-b-hyper-line border-l-2 px-3 text-[11px] ${
        expanded ? "border-l-hyper-primary bg-hyper-tint" : "border-l-transparent"
      }`}
    >
      <button type="button" className="flex min-w-0 flex-1 items-center gap-2 text-left" aria-expanded={expanded} onClick={() => onOpen(row.id)}>
        <span className="w-[76px] shrink-0">
          {status ? (
            <span className={`inline-flex max-w-full items-center px-1.5 py-0.5 text-[10px] font-medium ${statusTone[status].chip}`} title={statusLabel[status]}>
              <span className="truncate">{rowStatusLabel[status]}</span>
            </span>
          ) : (
            <span className="text-hyper-subtle">—</span>
          )}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono font-medium text-hyper-ink" title={row.id}>
          {rowId(row.id)}
        </span>
        <span className="w-[48px] shrink-0 font-mono text-hyper-subtle">{formatAge(row.startedOn ?? row.createdOn)}</span>
        <span className="w-[56px] shrink-0 text-right font-mono text-hyper-ink">{formatDuration(row.durationMs)}</span>
        <span className="w-[36px] shrink-0 text-right font-mono text-hyper-ink">{row.steps ?? "—"}</span>
      </button>
      <KebabMenu label="Instance actions" disabled={!writesAllowed} items={items} />
    </div>
  );
}

function ExpandedBlock({
  row,
  state,
  detail,
  writesAllowed,
  onReload,
  onRetry,
  onTerminate,
  onDelete,
}: {
  row: WorkflowInstance;
  state: "loading" | "ready" | "error";
  detail: WorkflowInstanceDetail | null;
  writesAllowed: boolean;
  onReload: () => void;
  onRetry: () => void;
  onTerminate: () => void;
  onDelete: () => void;
}) {
  const status = row.status;
  const canRetry = status === "errored" || status === "terminated" || status === "complete";
  const canTerminate =
    status === "queued" || status === "running" || status === "waiting" || status === "paused" || status === "waitingForPause" || status === "rollingBack";
  return (
    <div className="flex flex-col gap-2 border-b border-b-hyper-line border-l-2 border-l-hyper-primary bg-hyper-base px-3 py-2">
      {state === "loading" ? (
        <div className="flex flex-col gap-1.5" role="status" aria-label="Loading instance detail">
          <Skeleton className="h-3 w-44" />
          <Skeleton className="h-3 w-56" />
          <Skeleton className="h-3 w-24" />
        </div>
      ) : state === "error" ? (
        <p className="flex items-center gap-2 text-[11px] leading-snug text-hyper-danger">
          <WarningIcon size={12} className="shrink-0" />
          <span className="min-w-0">Couldn't load this instance.</span>
          <button type="button" className="shrink-0 font-medium text-hyper-primary" onClick={onReload}>
            Retry
          </button>
        </p>
      ) : detail ? (
        <>
          <p className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] leading-snug">
            <span className="font-mono text-hyper-success">current step {detail.currentStep || "—"}</span>
            <span className="text-hyper-muted">·</span>
            <span className="text-hyper-subtle">attempt {detail.attempts ?? "—"}</span>
            <span className="text-hyper-muted">·</span>
            <span className="bg-hyper-tint px-1.5 py-px font-mono text-hyper-soft">{detail.triggerSource || "—"}</span>
          </p>
          {detail.error ? (
            <p className="line-clamp-2 text-[11px] leading-snug text-hyper-danger" title={`${detail.error.name}: ${detail.error.message}`}>
              {detail.error.message}
            </p>
          ) : (
            <p className="text-[11px] leading-snug text-hyper-subtle">
              queued {formatAge(detail.queuedAt)} · {detail.stepCount ?? "—"} steps
            </p>
          )}
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {canRetry ? <ActionButton label="Retry" disabled={!writesAllowed} onClick={onRetry} /> : null}
            {canTerminate ? <ActionButton label="Terminate" danger disabled={!writesAllowed} onClick={onTerminate} /> : null}
            <ActionButton label="Delete" danger disabled={!writesAllowed} onClick={onDelete} />
          </div>
        </>
      ) : null}
    </div>
  );
}

function ActionButton({ label, disabled, danger, onClick }: { label: string; disabled: boolean; danger?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      className={`fp-btn fp-btn-secondary h-[26px] px-2 text-[11px] font-medium ${danger ? "text-hyper-danger" : ""}`}
      disabled={disabled}
      onClick={onClick}
    >
      {label}
    </button>
  );
}

function InstanceSkeletonRows() {
  return (
    <div className="flex flex-col" role="status" aria-label="Loading instances">
      {Array.from({ length: 8 }, (_, index) => (
        <span key={index} className="flex h-[30px] shrink-0 items-center gap-2 border-b border-b-hyper-line border-l-2 border-l-transparent px-3">
          <Skeleton className="h-3 w-[60px]" />
          <Skeleton className="h-3 min-w-0 flex-1" />
          <Skeleton className="h-3 w-[40px]" />
          <Skeleton className="h-3 w-[46px]" />
          <Skeleton className="h-3 w-[26px]" />
          <Skeleton className="h-3 w-3" />
        </span>
      ))}
    </div>
  );
}

function MetricsColumn({
  metrics,
  skeleton,
  busy,
  error,
  range,
  metric,
  onRange,
  onMetric,
  onRetry,
}: {
  metrics: WorkflowMetrics | null;
  skeleton: boolean;
  busy: boolean;
  error: boolean;
  range: WorkflowRange;
  metric: MetricKey;
  onRange: (next: WorkflowRange) => void;
  onMetric: (next: MetricKey) => void;
  onRetry: () => void;
}) {
  const totals = metrics?.totals ?? null;
  const dim = busy && metrics != null;
  return (
    <div className="flex h-full min-h-0 flex-col gap-2 overflow-hidden px-5 py-4">
      <SectionHead title={rangeTitle(range)} aside={<RangeTabs value={range} onChange={onRange} />} />
      {error ? (
        <p className="flex shrink-0 items-center gap-2 text-[11px] leading-snug text-hyper-danger">
          <WarningIcon size={12} className="shrink-0" />
          <span className="min-w-0">Couldn't load analytics for this range.</span>
          <button type="button" className="shrink-0 font-medium text-hyper-primary" onClick={onRetry}>
            Retry
          </button>
        </p>
      ) : null}
      <div className={`flex min-h-0 flex-1 flex-col gap-2 ${dim ? "opacity-50" : ""}`} aria-busy={busy}>
        <div className="grid shrink-0 grid-cols-3 divide-x divide-y divide-hyper-line outline outline-1 -outline-offset-1 outline-hyper-line">
          <MetricTile
            label="Instances"
            loading={skeleton}
            value={totals?.instances == null ? "—" : compactCount(totals.instances)}
            detail={totals?.instances == null ? "not reported" : "invocations"}
          />
          <MetricTile
            label="Steps"
            loading={skeleton}
            value={totals?.steps == null ? "—" : compactCount(totals.steps)}
            detail={totals?.steps == null ? "not reported" : "step starts"}
          />
          <MetricTile
            label="Retries"
            loading={skeleton}
            value={totals?.retries == null ? "—" : compactCount(totals.retries)}
            detail={totals?.retries == null ? "not reported" : "attempts"}
          />
          <MetricTile
            label="Wall time"
            loading={skeleton}
            value={totals?.wallTimeMs == null ? "—" : formatDuration(totals.wallTimeMs)}
            detail={totals?.wallTimeMs == null ? "not reported" : "completed"}
          />
          <MetricTile
            label="CPU time"
            loading={skeleton}
            value={totals?.cpuTimeMs == null ? "—" : formatDuration(totals.cpuTimeMs)}
            detail={totals?.cpuTimeMs == null ? "not reported" : "compute"}
          />
          <MetricTile
            label="Storage"
            loading={skeleton}
            value={totals?.storageBytes == null ? "—" : formatBytes(totals.storageBytes)}
            detail={totals?.storageBytes == null ? "not reported" : "retained"}
          />
        </div>
        <MetricsChart metrics={metrics} metric={metric} range={range} loading={skeleton} onMetric={onMetric} />
      </div>
    </div>
  );
}

function MetricTile({ label, value, detail, loading }: { label: string; value: string; detail: string; loading?: boolean }) {
  return (
    <div className="flex min-h-[54px] flex-col justify-center gap-0.5 bg-hyper-sidebar px-2.5 py-1.5">
      <span className="text-[11px] text-hyper-subtle">{label}</span>
      {loading ? (
        <>
          <Skeleton className="h-5 w-12" />
          <Skeleton className="h-[11px] w-16" />
        </>
      ) : (
        <>
          <span className="truncate text-[20px] leading-none font-semibold text-hyper-ink">{value}</span>
          <span className="truncate text-[11px] leading-snug text-hyper-subtle">{detail}</span>
        </>
      )}
    </div>
  );
}

function RangeTabs({ value, onChange }: { value: WorkflowRange; onChange: (next: WorkflowRange) => void }) {
  return (
    <div className="flex gap-0.5 bg-hyper-base p-0.5 outline outline-1 -outline-offset-1 outline-hyper-ring">
      {RANGES.map((item) => (
        <button
          key={item.value}
          type="button"
          className={`px-2 py-0.5 text-[11px] ${value === item.value ? "bg-hyper-tint font-medium text-hyper-ink" : "font-normal text-hyper-subtle"}`}
          aria-pressed={value === item.value}
          onClick={() => onChange(item.value)}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

function MetricsChart({
  metrics,
  metric,
  range,
  loading,
  onMetric,
}: {
  metrics: WorkflowMetrics | null;
  metric: MetricKey;
  range: WorkflowRange;
  loading: boolean;
  onMetric: (next: MetricKey) => void;
}) {
  const buckets = metrics?.buckets ?? EXPECTED_BUCKETS[range];
  const series = seriesOf(metrics, metric);
  const failedSeries = metric === "instances" ? metrics?.failed ?? null : null;
  const main = series ? pad(series, buckets) : [];
  const failed = failedSeries ? pad(failedSeries, buckets) : [];
  const max = Math.max(1, ...main.map((value, index) => value + (metric === "instances" ? failed[index] : 0)));
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-hidden">
      <div className="flex shrink-0 gap-0.5 bg-hyper-base p-0.5 outline outline-1 -outline-offset-1 outline-hyper-ring">
        {METRICS.map((item) => (
          <button
            key={item.key}
            type="button"
            className={`px-2 py-0.5 text-[11px] ${metric === item.key ? "bg-hyper-tint font-medium text-hyper-ink" : "font-normal text-hyper-subtle"}`}
            aria-pressed={metric === item.key}
            onClick={() => onMetric(item.key)}
          >
            {item.label}
          </button>
        ))}
      </div>
      <div className="flex shrink-0 gap-3.5 text-[11px] text-hyper-subtle">
        <Legend swatch={METRIC_BAR[metric]} label={METRICS.find((item) => item.key === metric)?.label ?? ""} />
        {metric === "instances" ? <Legend swatch="bg-[#FF4D4D]" label="Failed" /> : null}
      </div>
      <div
        className="flex min-h-[56px] flex-1 items-end gap-[3px]"
        role={loading ? "status" : undefined}
        aria-label={loading ? "Loading chart" : "Workflow metrics over time"}
      >
        {loading ? (
          skeletonBars(buckets).map((value, index) => (
            <span key={index} className="flex min-w-0 flex-1 flex-col justify-end" style={{ height: `${value}%` }}>
              <span className="fp-skeleton-rect w-full flex-1" />
            </span>
          ))
        ) : series == null ? (
          <span className="flex h-full w-full items-center justify-center text-[11px] text-hyper-subtle">Not reported by Cloudflare</span>
        ) : (
          main.map((value, index) => {
            const base = value;
            const fail = metric === "instances" ? failed[index] : 0;
            const sum = base + fail;
            const height = sum > 0 ? Math.max(8, (sum / max) * 100) : 0;
            return (
              <span key={index} className="flex min-w-0 flex-1 flex-col justify-end gap-px" style={{ height: `${height}%` }}>
                {fail > 0 ? <span className="w-full bg-[#FF4D4D]" style={{ height: `${(fail / Math.max(sum, 1)) * 100}%` }} /> : null}
                {base > 0 ? <span className={`w-full flex-1 ${METRIC_BAR[metric]}`} /> : null}
              </span>
            );
          })
        )}
      </div>
      <div className="flex shrink-0 justify-between text-[10px] text-hyper-muted">
        <span>{rangeLabel(metrics?.range ?? range)}</span>
        <span>{midLabel(metrics?.range ?? range)}</span>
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

function SettingsColumn({
  retention,
  stepLimit,
  concurrency,
  schedules,
  loading,
  writesAllowed,
  preview,
  productionTarget,
  notice,
  noticeError,
  failed,
  onRetry,
  onTrigger,
  onEditSuccess,
  onEditError,
  onEditSteps,
}: {
  retention: WorkflowRetention | null;
  stepLimit: number | null;
  concurrency: number | null;
  schedules: WorkflowSchedule[];
  loading: boolean;
  writesAllowed: boolean;
  preview: boolean;
  productionTarget: string | null;
  notice: string;
  failed?: boolean;
  noticeError: boolean;
  onRetry?: () => void;
  onTrigger: () => void;
  onEditSuccess: () => void;
  onEditError: () => void;
  onEditSteps: () => void;
}) {
  const canEdit = writesAllowed && !loading && retention != null;
  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden px-5 py-4">
      <SectionHead
        title="Settings"
        aside={
          writesAllowed ? (
            <KebabMenu label="Workflow actions" items={[{ label: "Trigger instance…", icon: <LightningIcon size={14} />, onClick: onTrigger }]} />
          ) : undefined
        }
      />
      {notice ? (
        <p className={`text-[11px] ${noticeError ? "text-hyper-danger" : "text-hyper-success"}`}>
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
        <SettingBlock
          label="Success retention"
          value={formatRetention(retention?.successMs ?? null)}
          loading={loading}
          onEdit={canEdit ? onEditSuccess : undefined}
        />
        <SettingBlock
          label="Error retention"
          value={formatRetention(retention?.errorMs ?? null)}
          loading={loading}
          onEdit={canEdit ? onEditError : undefined}
        />
        <SettingBlock
          label="Step limit"
          value={stepLimit == null ? "—" : stepLimit.toLocaleString()}
          loading={loading}
          onEdit={canEdit ? onEditSteps : undefined}
        />
        <SettingBlock
          label="Concurrency limit"
          value={concurrency == null ? "Unlimited" : String(concurrency)}
          loading={loading}
        />
      </ul>
      <div className="h-0.5 shrink-0" />
      <SectionHead title="Schedules" />
      <ul className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-hyper-base">
        {loading ? (
          [0, 1].map((index) => (
            <li key={index} className="flex flex-col gap-1 border-b border-hyper-line px-3 py-2">
              <Skeleton className="h-3 w-20" />
              <Skeleton className="h-3 w-32" />
            </li>
          ))
        ) : schedules.length === 0 ? (
          <li className="px-3 py-2 text-[11px] leading-snug text-hyper-subtle">No schedules on this Workflow.</li>
        ) : (
          schedules.map((row, index) => <ScheduleRow key={`${row.cron}-${index}`} row={row} />)
        )}
      </ul>
    </div>
  );
}

function SettingBlock({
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
    <li className="flex min-h-[38px] items-center justify-between gap-3 border-b border-hyper-line px-3 py-2.5 last:border-b-0">
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="truncate text-[12px] text-hyper-subtle">{label}</span>
      </span>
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

function ScheduleRow({ row }: { row: WorkflowSchedule }) {
  return (
    <li className="flex items-center justify-between gap-2 border-b border-hyper-line px-3 py-1.5 last:border-b-0">
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate font-mono text-[11px] text-hyper-success" title={row.cron}>
          {row.cron}
        </span>
        <span className="truncate text-[11px] text-hyper-subtle" title={describeCron(row.cron)}>
          {describeCron(row.cron)}
        </span>
      </span>
      <span className="shrink-0 font-mono text-[10px] text-hyper-muted">next {formatAge(row.nextInstance)}</span>
    </li>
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

function TerminateModal({
  busy,
  notice,
  onClose,
  onSubmit,
}: {
  busy: boolean;
  notice: string;
  onClose: () => void;
  onSubmit: (rollback: boolean) => void;
}) {
  const [rollback, setRollback] = useState(false);
  return (
    <FormDialog
      title="Terminate this instance?"
      subtitle="The instance stops running and cannot be resumed. Only a restart can run it again."
      busy={busy}
      submitLabel="Terminate"
      notice={notice}
      onClose={onClose}
      onSubmit={() => onSubmit(rollback)}
    >
      <p className="text-[12px] leading-5 text-hyper-subtle">Steps after the current one will not run. Results already stored are kept until retention expires.</p>
      <label className="flex items-start gap-2 text-[12px] leading-5 text-hyper-ink">
        <input
          type="checkbox"
          className="mt-0.5 size-3.5 shrink-0 accent-hyper-primary"
          checked={rollback}
          onChange={(event) => setRollback(event.target.checked)}
        />
        <span className="flex min-w-0 flex-col gap-0.5">
          <span>Run rollback handlers first</span>
          <span className="text-[11px] leading-snug text-hyper-subtle">Compensates the steps that already completed before stopping.</span>
        </span>
      </label>
    </FormDialog>
  );
}

function TriggerModal({
  busy,
  notice,
  onClose,
  onSubmit,
}: {
  busy: boolean;
  notice: string;
  onClose: () => void;
  onSubmit: (params: unknown, instanceId: string | undefined) => void;
}) {
  const [params, setParams] = useState("{}");
  const [instanceId, setInstanceId] = useState("");
  const parsed = parseJson(params);
  return (
    <FormDialog
      title="Trigger instance"
      subtitle="Starts a new instance of this Workflow with the params below."
      busy={busy}
      submitLabel="Trigger"
      submitDisabled={parsed == null}
      notice={notice}
      onClose={onClose}
      onSubmit={() => onSubmit(parsed ?? {}, instanceId.trim() || undefined)}
    >
      <label className="flex flex-col gap-1.5">
        <span className="text-[12px] font-medium text-hyper-ink">Params (JSON)</span>
        <textarea
          value={params}
          rows={3}
          spellCheck={false}
          className="min-h-[72px] w-full resize-y bg-hyper-canvas px-2.5 py-2 font-mono text-[12px] leading-snug text-hyper-ink outline outline-1 -outline-offset-1 outline-hyper-ring placeholder:text-hyper-muted focus:outline-hyper-primary"
          onChange={(event) => setParams(event.target.value)}
        />
      </label>
      <label className="flex flex-col gap-1.5">
        <span className="text-[12px] font-medium text-hyper-ink">Instance ID (optional)</span>
        <input
          value={instanceId}
          autoComplete="off"
          spellCheck={false}
          placeholder="auto-generated"
          className="h-[34px] w-full bg-hyper-canvas px-2.5 font-mono text-[12px] text-hyper-ink outline outline-1 -outline-offset-1 outline-hyper-ring placeholder:text-hyper-muted focus:outline-hyper-primary"
          onChange={(event) => setInstanceId(event.target.value)}
        />
      </label>
      <p className="text-[12px] text-hyper-subtle">{parsed == null ? "Enter valid JSON" : "Params are passed to the instance when it starts."}</p>
    </FormDialog>
  );
}

function toFilter(value: string): Filter {
  return STATUS_ROWS.some((row) => row.key === value) ? (value as Filter) : "all";
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

// Retry restarts from the failed step when the expanded detail has one; without a
// detail the API restarts the instance from the beginning.
function failedStepFrom(detail: WorkflowInstanceDetail | undefined): { name: string; count?: number; type?: "do" | "sleep" | "waitForEvent" } | undefined {
  const failed = detail?.steps.find((step) => step.success === false);
  if (!failed) return undefined;
  const type = failed.type === "step" ? "do" : failed.type === "sleep" || failed.type === "waitForEvent" ? failed.type : undefined;
  return { name: failed.name, count: failed.attempts ?? undefined, type };
}

function seriesOf(metrics: WorkflowMetrics | null, metric: MetricKey): number[] | null {
  if (!metrics) return null;
  if (metric === "instances") return metrics.instances;
  if (metric === "steps") return metrics.steps;
  if (metric === "retries") return metrics.retries;
  return metrics.wallTimeMs;
}

function rangeTitle(range: WorkflowRange): string {
  if (range === "7d") return "Last 7 days";
  if (range === "30d") return "Last 30 days";
  return "Last 24 hours";
}

function rangeLabel(range: WorkflowRange | undefined): string {
  if (range === "7d") return "7d ago";
  if (range === "30d") return "30d ago";
  return "24h ago";
}

function midLabel(range: WorkflowRange | undefined): string {
  if (range === "7d") return "3d 12h";
  if (range === "30d") return "15d";
  return "12h";
}

function pad(values: number[], count: number): number[] {
  const next = values.slice(-count);
  while (next.length < count) next.unshift(0);
  return next;
}

// The 24-value queue skeleton, repeated to whatever bucket count the range needs.
function skeletonBars(count: number): number[] {
  return Array.from({ length: count }, (_, index) => CHART_SKELETON[index % CHART_SKELETON.length] ?? 0);
}

function shortId(id: string): string {
  if (!id) return "—";
  if (id.length <= 13) return id;
  return `${id.slice(0, 8)}…${id.slice(-4)}`;
}

// The 30px rows only have room for the prefix; the full id stays in the title.
function rowId(id: string): string {
  if (!id) return "—";
  if (id.length <= 9) return id;
  return `${id.slice(0, 8)}…`;
}

function formatDate(value: string | null | undefined): string {
  if (!value) return "—";
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return "—";
  return new Date(ms).toISOString().slice(0, 10);
}

function formatAge(iso: string | null): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "—";
  const delta = Date.now() - ms;
  if (delta < 0) return `in ${ageSpan(-delta)}`;
  return ageSpan(delta);
}

function ageSpan(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d`;
}

function formatDuration(ms: number | null): string {
  if (ms == null || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 60_000) return `${trimDecimal(ms / 1000)} s`;
  const totalSeconds = Math.floor(ms / 1000);
  if (ms < 3_600_000) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  }
  if (ms < 86_400_000) {
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    if (minutes === 0) return `${hours}h`;
    return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  }
  return `${Math.floor(totalSeconds / 86_400)}d`;
}

function formatRetention(ms: number | null): string {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return "—";
  if (ms % DAY_MS === 0) {
    const days = ms / DAY_MS;
    return `${days} day${days === 1 ? "" : "s"}`;
  }
  const hours = ms / 3_600_000;
  return `${Number.isInteger(hours) ? String(hours) : trimDecimal(hours)} h`;
}

function retentionDaysInput(ms: number | null): number {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return 30;
  return Math.max(1, Math.round(ms / DAY_MS));
}

function retentionMaxDays(ms: number | null): number {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return 30;
  return Math.max(1, Math.floor(ms / DAY_MS));
}

function formatBytes(bytes: number | null): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "—";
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

function formatPct(percent: number): string {
  if (percent > 0 && percent < 0.1) return "<0.1%";
  return `${percent.toFixed(1)}%`;
}

function errorCopy(code: string): string {
  if (code === "reconnect") return "Reconnect Cloudflare to change this Workflow.";
  if (code === "workflow_unauthorized") return "Cloudflare refused the query. The connect grant needs Workflows read.";
  if (code === "workflow_write_unauthorized") return "Cloudflare refused the write. Reconnect so the grant includes Workflows write.";
  if (code === "not_found") return "This Workflow is not in the connected Worker scan.";
  if (code === "invalid_input") return "Check the value and try again.";
  if (code === "worker_not_selected") return "Choose a Worker on the Connect screen.";
  if (code === "not_connected") return "Connect Cloudflare and choose a Worker.";
  if (code === "cloudflare_request_failed") return "Couldn't load Workflows data from Cloudflare.";
  if (code === "cursor_expired") return "The instance list changed. Retry to see the latest.";
  return "Could not save that change.";
}
