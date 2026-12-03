import { ClockIcon, CurrencyDollarIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { cloudflareDashUrl } from "../dash-url.ts";
import { connectAiHealth, type AiHealth, type AiModelUsage } from "../../../service-apis/ai.ts";
import { IdRow, NameRow, SectionHead, Skeleton, type ServicePaneProps } from "./shared.tsx";

const TASK_ORDER = ["Text Generation", "Text-to-Image", "Text Embeddings", "Automatic Speech Recognition"];
const OTHER_TASK = "Other";
const CHART_SKELETON = [38, 46, 34, 52, 41, 58, 47, 63, 50, 44, 55, 68, 59, 49, 61, 43, 72, 64, 57, 51, 66, 60, 54, 48];

type Unit = "neurons" | "cost";

export function AiPane({ resource, workers, cloudOrigin, accountId }: ServicePaneProps) {
  const resourceId = resource.resourceId ?? "";
  const binding = resource.variable || resource.name;
  const [health, setHealth] = useState<AiHealth | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">(cloudOrigin && resourceId ? "loading" : "ready");
  const [notice, setNotice] = useState("");
  const [tick, setTick] = useState(0);
  const [unit, setUnit] = useState<Unit>("neurons");
  const hasHealth = useRef(false);
  hasHealth.current = health != null;

  useEffect(() => {
    setHealth(null);
    setNotice("");
    setUnit("neurons");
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
    void connectAiHealth(cloudOrigin, resourceId, controller.signal)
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
  const configured = Boolean(cloudOrigin && resourceId);
  const live = health;
  const usage = live?.status === "ok" ? live.last24h : null;
  const allowance = live?.allowance ?? { neuronsPerDay: 10_000, pricePer1k: 0.011 };
  const todayNeurons = live?.today?.neurons ?? null;
  const unavailable = live?.status === "unavailable";
  const paneNotice = notice || (unavailable ? "Cloudflare didn't report Workers AI usage for this account." : "");

  return (
    <div className="grid h-full grid-cols-1 divide-y divide-hyper-line overflow-x-auto overflow-y-hidden lg:grid-cols-[18.75rem_minmax(20rem,1fr)_26.25rem] lg:divide-x lg:divide-y-0">
      <BindingColumn
        binding={binding}
        worker={workerLabel(workers.map((worker) => worker.script))}
        accountId={live?.accountId || accountId || null}
        allowance={allowance}
        loading={loading}
      />
      <UsageColumn
        usage={usage}
        todayNeurons={todayNeurons}
        allowance={allowance}
        loading={loading}
        unit={unit}
        onUnit={setUnit}
        notice={paneNotice}
        failed={status === "error" || unavailable}
        configured={configured}
        onRetry={() => setTick((current) => current + 1)}
      />
      <ModelsColumn models={live?.status === "ok" ? live.models : null} loading={loading} configured={configured} />
    </div>
  );
}

function BindingColumn({
  binding,
  worker,
  accountId,
  allowance,
  loading,
}: {
  binding: string;
  worker: string;
  accountId: string | null;
  allowance: AiHealth["allowance"];
  loading: boolean;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden px-5 py-4" aria-busy={loading}>
      <SectionHead title="Binding" />
      <ul className="flex shrink-0 flex-col">
        <NameRow value={binding} href={cloudflareDashUrl("ai")} />
        <InfoRow label="Worker" value={worker} mono loading={loading} />
        <IdRow label="Account ID" value={accountId} loading={loading} />
      </ul>
      <div className="h-1 shrink-0" />
      <SectionHead title="Free allowance" />
      <div className="flex flex-col gap-2 bg-hyper-base p-3">
        <div className="flex items-end gap-1.5">
          <span className="text-[20px] leading-none font-semibold text-hyper-ink">{allowance.neuronsPerDay.toLocaleString()}</span>
          <span className="text-[12px] leading-[20px] text-hyper-subtle">neurons / day</span>
        </div>
        <span className="flex items-center gap-1.5 text-[11px] leading-none text-hyper-subtle">
          <ClockIcon size={12} className="shrink-0 text-hyper-muted" />
          Resets 00:00 UTC
        </span>
        <span className="flex items-center gap-1.5 text-[11px] leading-none text-hyper-subtle">
          <CurrencyDollarIcon size={12} className="shrink-0 text-hyper-muted" />
          ${allowance.pricePer1k.toFixed(3)} per 1k neurons after
        </span>
      </div>
    </div>
  );
}

function UsageColumn({
  usage,
  todayNeurons,
  allowance,
  loading,
  unit,
  onUnit,
  notice,
  failed,
  configured,
  onRetry,
}: {
  usage: AiHealth["last24h"];
  todayNeurons: number | null;
  allowance: AiHealth["allowance"];
  loading: boolean;
  unit: Unit;
  onUnit: (unit: Unit) => void;
  notice: string;
  failed: boolean;
  configured: boolean;
  onRetry: () => void;
}) {
  const neurons = todayNeurons;
  const percent = neurons == null ? null : (neurons / allowance.neuronsPerDay) * 100;
  const cost = neurons == null ? null : (neurons / 1000) * allowance.pricePer1k;
  const requests = usage?.requests ?? null;
  const prior = usage?.requestsPrior ?? null;
  const delta = requests != null && prior != null && prior > 0 ? ((requests - prior) / prior) * 100 : null;
  const tokens = usage ? usage.tokensIn + usage.tokensOut : null;
  const emptyDetail = configured ? "Not reported" : "Not connected";
  const total =
    unit === "cost" ? (cost == null ? "—" : `$${cost.toFixed(2)}`) : neurons == null ? "—" : neurons.toLocaleString();
  const detail =
    unit === "cost"
      ? neurons == null
        ? emptyDetail
        : `${neurons.toLocaleString()} neurons today`
      : cost == null
        ? emptyDetail
        : `≈ $${cost.toFixed(2)} at $${allowance.pricePer1k.toFixed(3)}/1k`;

  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden px-5 py-4">
      <SectionHead
        title="Last 24 hours"
        aside={
          <div className="flex gap-0.5 bg-hyper-base p-0.5 outline outline-1 -outline-offset-1 outline-hyper-ring">
            <UnitTab label="Neurons" current={unit === "neurons"} onClick={() => onUnit("neurons")} />
            <UnitTab label="Cost" current={unit === "cost"} onClick={() => onUnit("cost")} />
          </div>
        }
      />
      {notice ? (
        <p className="shrink-0 text-[11px] leading-snug text-hyper-danger">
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
      <div
        className="grid shrink-0 grid-cols-3 divide-x divide-hyper-line outline outline-1 -outline-offset-1 outline-hyper-line"
        aria-busy={loading}
      >
        <UsageStat label="Neurons · today" value={total} detail={detail} bar={percent} loading={loading} />
        <UsageStat
          label="Requests"
          value={requests == null ? "—" : requests.toLocaleString()}
          detail={delta == null ? (usage == null ? emptyDetail : "No prior day") : `${delta >= 0 ? "+" : ""}${delta.toFixed(0)}% vs prior day`}
          success={delta != null && delta >= 0}
          loading={loading}
        />
        <UsageStat
          label="Tokens"
          value={compactCount(tokens)}
          detail={
            usage ? `${compactCount(usage.tokensIn)} in · ${compactCount(usage.tokensOut)} out` : loading ? "—" : emptyDetail
          }
          loading={loading}
        />
      </div>
      <RequestsChart
        bars={usage?.bars ?? []}
        loading={loading}
        emptyLabel={
          !configured
            ? "Connect Cloudflare to read usage."
            : usage == null
              ? "Cloudflare didn't report usage."
              : "No requests reported in the last 24 hours."
        }
      />
    </div>
  );
}

function ModelsColumn({ models, loading, configured }: { models: AiModelUsage[] | null; loading: boolean; configured: boolean }) {
  const groups = groupModels(models ?? []);
  const total = (models ?? []).length;
  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden px-5 py-4" aria-busy={loading}>
      <SectionHead
        title="Models · 24h"
        aside={loading ? <Skeleton className="h-3 w-16" /> : <span className="text-[11px] text-hyper-subtle">{models == null ? "—" : `${total} models · 24h`}</span>}
      />
      <ul className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
        {loading ? (
          <ModelSkeleton />
        ) : groups.length === 0 ? (
          <li className="text-[12px] text-hyper-subtle">
            {!configured
              ? "Connect Cloudflare to read model usage."
              : models == null
                ? "Cloudflare didn't report model usage."
                : "No model usage in the last 24 hours."}
          </li>
        ) : (
          groups.map((group) => <ModelGroup key={group.task} group={group} />)
        )}
      </ul>
    </div>
  );
}

type Group = { task: string; requests: number; neurons: number; models: AiModelUsage[] };

function ModelGroup({ group }: { group: Group }) {
  return (
    <li className="flex flex-col">
      <div className="flex items-baseline justify-between gap-2">
        <span className="truncate text-[11px] font-semibold tracking-[0.04em] text-hyper-ink">{group.task}</span>
        <span className="flex shrink-0 gap-2 text-[10px] tabular-nums text-hyper-subtle">
          <span>{group.requests.toLocaleString()} req</span>
          <span>{group.neurons.toLocaleString()} n</span>
        </span>
      </div>
      <ul className="mt-1 flex flex-col">
        {group.models.map((model) => {
          const share = group.neurons > 0 ? (model.neurons / group.neurons) * 100 : 0;
          return (
            <li key={model.id} className="py-1">
              <span className="block truncate font-mono text-[11px] leading-[15px] text-hyper-ink" title={model.id}>
                {displayModel(model.id)}
              </span>
              <span className="mt-1 flex items-center gap-2">
                <span className="relative h-[3px] min-w-0 flex-1 bg-hyper-tint">
                  <span className="absolute inset-y-0 left-0 bg-hyper-secondary" style={{ width: `${Math.min(100, share)}%` }} />
                </span>
                <span className="w-12 shrink-0 text-right text-[10px] tabular-nums text-hyper-subtle">
                  {model.requests.toLocaleString()}
                </span>
                <span className="w-14 shrink-0 text-right text-[10px] tabular-nums text-hyper-soft">
                  {model.neurons.toLocaleString()} n
                </span>
              </span>
            </li>
          );
        })}
      </ul>
    </li>
  );
}

function ModelSkeleton() {
  return (
    <li className="flex flex-col gap-3" role="status" aria-label="Loading model usage">
      {[0, 1].map((group) => (
        <div key={group} className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <Skeleton className="h-3 w-24" />
            <Skeleton className="h-3 w-20" />
          </div>
          <Skeleton className="h-[11px] w-44" />
          {[0, 1].map((row) => (
            <div key={row} className="flex flex-col gap-1 py-1">
              <Skeleton className="h-[11px] w-52" />
              <Skeleton className="h-[3px] w-full" />
            </div>
          ))}
        </div>
      ))}
    </li>
  );
}

function UsageStat({
  label,
  value,
  detail,
  bar,
  success,
  loading,
}: {
  label: string;
  value: string;
  detail: string;
  bar?: number | null;
  success?: boolean;
  loading?: boolean;
}) {
  return (
    <div className="flex min-h-[97px] flex-col justify-center gap-1.5 bg-hyper-sidebar px-3 py-2.5">
      <span className="truncate text-[11px] text-hyper-subtle">{label}</span>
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
                <span
                  className="absolute inset-y-0 left-0 rounded-sm bg-hyper-secondary"
                  style={{ width: `${Math.min(100, Math.max(0, bar))}%` }}
                />
              </span>
              <span className="font-mono text-[10px] font-medium text-hyper-soft">{Math.round(bar)}%</span>
            </span>
          ) : null}
          <span className={`text-[11px] leading-[14px] ${success ? "text-hyper-success" : "text-hyper-subtle"}`} title={detail}>
            {detail}
          </span>
        </>
      )}
    </div>
  );
}

function RequestsChart({ bars, loading, emptyLabel }: { bars: number[]; loading?: boolean; emptyLabel: string }) {
  const values = pad(bars);
  const max = Math.max(1, ...values);
  if (!loading && values.every((value) => value === 0)) {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-hidden">
        <span className="flex min-h-0 flex-1 items-center justify-center text-[11px] text-hyper-muted">{emptyLabel}</span>
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-hidden" aria-busy={loading}>
      <span className="shrink-0 text-[11px] text-hyper-subtle">Requests / hour</span>
      <div
        className="flex min-h-0 flex-1 items-end gap-[3px]"
        role={loading ? "status" : undefined}
        aria-label={loading ? "Loading chart" : "Requests per hour over 24 hours"}
      >
        {(loading ? CHART_SKELETON : values).map((value, index) => (
          <span
            key={index}
            className={loading ? "fp-skeleton-rect min-w-0 flex-1" : "min-w-0 flex-1 bg-hyper-secondary"}
            style={{ height: `${loading ? value : Math.max(3, (value / max) * 100)}%` }}
          />
        ))}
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

function UnitTab({ label, current, onClick }: { label: string; current: boolean; onClick: () => void }) {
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

function InfoRow({
  label,
  value,
  title,
  loading,
  mono,
}: {
  label: string;
  value: string;
  title?: string;
  loading?: boolean;
  mono?: boolean;
}) {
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

function groupModels(models: AiModelUsage[]): Group[] {
  const byTask = new Map<string, Group>();
  for (const model of models) {
    const task = model.task || OTHER_TASK;
    const group = byTask.get(task) ?? { task, requests: 0, neurons: 0, models: [] };
    group.requests += model.requests;
    group.neurons += model.neurons;
    group.models.push(model);
    byTask.set(task, group);
  }
  for (const group of byTask.values()) {
    group.models.sort((a, b) => b.neurons - a.neurons || b.requests - a.requests);
  }
  return [...byTask.values()].sort((a, b) => {
    const ai = TASK_ORDER.indexOf(a.task);
    const bi = TASK_ORDER.indexOf(b.task);
    if (ai !== bi) return (ai < 0 ? TASK_ORDER.length : ai) - (bi < 0 ? TASK_ORDER.length : bi);
    return b.requests - a.requests;
  });
}

function pad(values: number[]): number[] {
  const next = values.slice(-24);
  while (next.length < 24) next.unshift(0);
  return next;
}

function workerLabel(scripts: string[]): string {
  if (scripts.length === 0) return "—";
  if (scripts.length === 1) return scripts[0];
  return `${scripts[0]} +${scripts.length - 1}`;
}

function displayModel(id: string): string {
  return id.startsWith("@cf/") ? id.slice(4) : id;
}

function compactCount(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  if (value >= 1_000_000) {
    const millions = value / 1_000_000;
    return `${millions.toFixed(millions >= 10 ? 0 : 2).replace(/\.?0+$/, "")}M`;
  }
  if (value >= 10_000) return `${Math.round(value / 1000)}K`;
  if (value >= 1000) return `${trimDecimal(value / 1000)}K`;
  return value.toLocaleString();
}

function trimDecimal(value: number): string {
  return value.toFixed(value >= 10 ? 0 : 1).replace(/\.0$/, "");
}

function errorCopy(code: string): string {
  if (code === "reconnect") return "Reconnect Cloudflare to read Workers AI usage.";
  if (code === "ai_unauthorized") return "Cloudflare refused the query. The connect grant needs Workers AI read and Analytics read.";
  if (code === "not_found") return "This AI binding is not in the connected Worker scan.";
  if (code === "worker_not_selected") return "Choose a Worker on the Connect screen.";
  if (code === "not_connected") return "Connect Cloudflare and choose a Worker.";
  return "Couldn't load Workers AI usage from Cloudflare.";
}
