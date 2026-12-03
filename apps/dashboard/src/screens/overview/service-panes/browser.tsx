import { CaretDownIcon, CaretUpIcon, CheckIcon, FunnelSimpleIcon, MinusIcon, WarningIcon } from "@phosphor-icons/react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cloudflareDashUrl } from "../dash-url.ts";
import {
  connectBrowserOverview,
  connectBrowserRuns,
  type BrowserOverview,
  type BrowserRange,
  type BrowserRun,
  type BrowserRuns,
  type RunTone,
} from "../../../service-apis/browser.ts";
import { IdRow, MetricStat, NameRow, SectionHead, Skeleton, StatusDot, type ServicePaneProps } from "./shared.tsx";

// Documented Browser Run limits (developers.cloudflare.com/browser-run/limits). The account's
// Workers plan is not readable with this grant, so both caps are labelled instead of guessed.
const FREE_CONCURRENT = 3;
const PAID_CONCURRENT = 200;
const IDLE_DEFAULT = "60s default";
const RANGES: { value: BrowserRange; label: string }[] = [
  { value: "24h", label: "24h" },
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
];

const CHIP: Record<RunTone, string> = {
  ok: "bg-[#3DDC971A] text-hyper-success",
  warn: "bg-[#FFC94D1A] text-hyper-warning",
  fail: "bg-hyper-danger/10 text-hyper-danger",
  info: "bg-hyper-info/10 text-hyper-info",
};

export function BrowserPane({ resource, workers, cloudOrigin, accountId, tab = "overview" }: ServicePaneProps) {
  const resourceId = resource.resourceId ?? "";
  const worker = workers.map((item) => item.script).join(", ") || null;
  const [range, setRange] = useState<BrowserRange>("24h");
  // Both tabs stay mounted once visited, so toggling Overview <-> Runs reuses the data,
  // the filter selection and the scroll position. Closing the inspector still drops it all.
  const [runsVisited, setRunsVisited] = useState(tab === "runs");
  useEffect(() => {
    if (tab === "runs") setRunsVisited(true);
  }, [tab]);
  return (
    <div className="h-full">
      <div className={tab === "overview" ? "h-full" : "hidden"}>
        <OverviewTab
          key={resourceId}
          resourceId={resourceId}
          fallbackName={resource.name}
          accountId={accountId ?? ""}
          worker={worker}
          cloudOrigin={cloudOrigin}
          range={range}
          onRange={setRange}
        />
      </div>
      {runsVisited ? (
        <div className={tab === "runs" ? "h-full" : "hidden"}>
          <RunsTab key={resourceId} resourceId={resourceId} cloudOrigin={cloudOrigin} range={range} onRange={setRange} />
        </div>
      ) : null}
    </div>
  );
}

function OverviewTab({
  resourceId,
  fallbackName,
  accountId,
  worker,
  cloudOrigin,
  range,
  onRange,
}: {
  resourceId: string;
  fallbackName: string;
  accountId: string;
  worker: string | null;
  cloudOrigin: string;
  range: BrowserRange;
  onRange: (range: BrowserRange) => void;
}) {
  const [data, setData] = useState<BrowserOverview | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">(cloudOrigin && resourceId ? "loading" : "ready");
  const [notice, setNotice] = useState("");
  const [tick, setTick] = useState(0);
  const hasData = useRef(false);
  hasData.current = data != null;

  useEffect(() => {
    if (!cloudOrigin || !resourceId) {
      setData(null);
      setStatus("ready");
      return;
    }
    const controller = new AbortController();
    if (!hasData.current) setStatus("loading");
    setNotice("");
    void connectBrowserOverview(cloudOrigin, resourceId, range, controller.signal)
      .then((row) => {
        if (controller.signal.aborted) return;
        setData(row);
        setStatus("ready");
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
        if (hasData.current) {
          setStatus("ready");
          return;
        }
        setData(null);
        setStatus("error");
      });
    return () => controller.abort();
  }, [cloudOrigin, resourceId, range, tick]);

  const loading = status === "loading" && !data;
  const banner = notice || (data?.error ? errorCopy(data.error) : "");
  const totals = data?.totals ?? null;
  const series = data?.series ?? null;
  const open = data?.open ?? null;
  const openCount = open?.count ?? null;
  const atCap = openCount != null && openCount >= FREE_CONCURRENT;
  const peakSessions = series ? Math.max(0, ...series.sessions) : 0;
  const peakHours = series ? Math.max(0, ...series.browserMs) : 0;
  const peakQuick = series ? Math.max(0, ...series.quickActions) : 0;

  return (
    <div className="grid h-full grid-cols-1 divide-y divide-hyper-line overflow-hidden lg:grid-cols-[18.75rem_minmax(0,1fr)] lg:divide-x lg:divide-y-0">
      <BindingColumn binding={data?.binding || resourceId || fallbackName} accountId={accountId} worker={worker} />
      <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
        <SectionHead
          title="Metrics"
          aside={
            <div className="flex items-center gap-2">
              <span className="font-mono text-[10px] text-hyper-subtle">account-wide</span>
              <RangeTabs value={range} onChange={onRange} />
            </div>
          }
        />
        {banner ? (
          <p className={`flex shrink-0 items-center gap-2 text-[11px] leading-snug ${totals || data?.open ? "text-hyper-warning" : "text-hyper-danger"}`}>
            <WarningIcon size={12} className="shrink-0" />
            <span className="min-w-0">{banner}</span>
            <button type="button" className="shrink-0 font-medium text-hyper-primary" onClick={() => setTick((value) => value + 1)}>
              Retry
            </button>
          </p>
        ) : null}
        <div className="grid shrink-0 grid-cols-2 divide-x divide-hyper-line outline outline-1 -outline-offset-1 outline-hyper-line lg:grid-cols-5">
          <MetricStat
            label="Open now"
            value={loading ? "—" : openCount == null ? "—" : String(openCount)}
            detail={loading ? "—" : openCount == null ? "Not reported by Cloudflare" : capCopy(openCount)}
            warning={atCap}
            loading={loading}
          />
          <MetricStat
            label="Sessions"
            value={loading ? "—" : totals?.sessions == null ? "—" : compactCount(totals.sessions)}
            detail={loading ? "—" : totals == null ? "Not reported by Cloudflare" : `binding · ${range}`}
            loading={loading}
          />
          <MetricStat
            label="Avg concurrent"
            value={loading ? "—" : totals?.avgConcurrent == null ? "—" : trimDecimal(totals.avgConcurrent)}
            detail={
              loading
                ? "—"
                : totals == null
                  ? "Not reported by Cloudflare"
                  : totals.avgConcurrent == null
                    ? "No sessions in range"
                    : `peak ${peakSessions}`
            }
            loading={loading}
          />
          <MetricStat
            label="Browser hours"
            value={loading ? "—" : totals?.browserMs == null ? "—" : formatHours(totals.browserMs)}
            detail={loading ? "—" : "10 h/mo incl. on Paid"}
            loading={loading}
          />
          <MetricStat
            label="Quick actions"
            value={loading ? "—" : totals?.quickActions == null ? "—" : compactCount(totals.quickActions)}
            detail={loading ? "—" : "REST API requests"}
            loading={loading}
          />
        </div>
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-hidden lg:grid-cols-3">
          <ChartCard
            title="Browser sessions"
            peak={loading || !series ? "" : `peak ${peakSessions}`}
            buckets={series?.buckets ?? []}
            values={series?.sessions ?? []}
            loading={loading}
            available={series != null}
            color="text-hyper-secondary"
            range={range}
          />
          <ChartCard
            title="Browser hours"
            peak={loading || !series ? "" : `peak ${formatHours(peakHours)}`}
            buckets={series?.buckets ?? []}
            values={series?.browserMs ?? []}
            loading={loading}
            available={series != null}
            color="text-hyper-secondary"
            range={range}
          />
          <ChartCard
            title="Quick actions"
            peak={loading || !series ? "" : `peak ${peakQuick}`}
            buckets={series?.buckets ?? []}
            values={series?.quickActions ?? []}
            loading={loading}
            available={series != null}
            color="text-hyper-secondary"
            range={range}
          />
        </div>
      </div>
    </div>
  );
}

function BindingColumn({ binding, accountId, worker }: { binding: string; accountId: string; worker: string | null }) {
  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden px-5 py-4">
      <SectionHead title="Binding" />
      <ul className="flex shrink-0 flex-col">
        <NameRow value={binding} href={cloudflareDashUrl("browser")} />
        <IdRow label="Account ID" value={accountId} />
        <InfoRow label="Worker" value={worker ?? "—"} mono />
        <InfoRow label="Idle timeout" value={IDLE_DEFAULT} mono />
      </ul>
      <div className="h-0.5 shrink-0" />
      <SectionHead title="Plan caps" />
      <div className="flex flex-col gap-2.5 bg-hyper-base p-3">
        <CapBlock label="Browser time" free="10 min / day" paid="10 h / mo incl." />
        <span className="h-px w-full shrink-0 bg-hyper-line" />
        <CapBlock label="Concurrent browsers" free={`${FREE_CONCURRENT} / account`} paid={`${PAID_CONCURRENT} / account`} />
      </div>
    </div>
  );
}

function CapBlock({ label, free, paid }: { label: string; free: string; paid: string }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-[11px] text-hyper-soft">{label}</span>
      <div className="flex gap-2">
        <span className="flex min-w-0 flex-1 flex-col gap-px">
          <span className="text-[9px] font-semibold tracking-[0.06em] text-hyper-subtle">FREE</span>
          <span className="font-mono text-[11px] font-medium text-hyper-ink">{free}</span>
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-px">
          <span className="text-[9px] font-semibold tracking-[0.06em] text-hyper-subtle">PAID</span>
          <span className="font-mono text-[11px] font-medium text-hyper-ink">{paid}</span>
        </span>
      </div>
    </div>
  );
}

function RunsTab({
  resourceId,
  cloudOrigin,
  range,
  onRange,
}: {
  resourceId: string;
  cloudOrigin: string;
  range: BrowserRange;
  onRange: (range: BrowserRange) => void;
}) {
  const [data, setData] = useState<BrowserRuns | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">(cloudOrigin && resourceId ? "loading" : "ready");
  const [notice, setNotice] = useState("");
  const [tick, setTick] = useState(0);
  const [hidden, setHidden] = useState<string[]>([]);
  const hasData = useRef(false);
  hasData.current = data != null;

  useEffect(() => {
    if (!cloudOrigin || !resourceId) {
      setData(null);
      setStatus("ready");
      return;
    }
    const controller = new AbortController();
    if (!hasData.current) setStatus("loading");
    setNotice("");
    void connectBrowserRuns(cloudOrigin, resourceId, range, controller.signal)
      .then((row) => {
        if (controller.signal.aborted) return;
        setData(row);
        setStatus("ready");
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
        if (hasData.current) {
          setStatus("ready");
          return;
        }
        setData(null);
        setStatus("error");
      });
    return () => controller.abort();
  }, [cloudOrigin, resourceId, range, tick]);

  const loading = status === "loading" && !data;
  const runs = data?.runs ?? [];
  const types = useMemo(() => tallyTypes(runs), [runs]);
  const visible = hidden.length === 0 ? runs : runs.filter((run) => !hidden.includes(run.type));

  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden px-5 py-4">
      <SectionHead
        title="Runs"
        aside={<RangeTabs value={range} onChange={onRange} />}
      />
      {notice ? (
        <p className="flex shrink-0 items-center gap-2 text-[11px] leading-snug text-hyper-danger">
          <WarningIcon size={12} className="shrink-0" />
          <span className="min-w-0">{notice}</span>
          <button type="button" className="shrink-0 font-medium text-hyper-primary" onClick={() => setTick((value) => value + 1)}>
            Retry
          </button>
        </p>
      ) : null}
      <div className="flex shrink-0 items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <FilterMenu types={types} hidden={hidden} onChange={setHidden} disabled={loading || runs.length === 0} />
          <span className="text-[11px] text-hyper-subtle">
            {loading ? "Loading runs…" : `${visible.length} of ${runs.length} runs`}
            {hidden.length > 0 ? ` · ${hidden.length} type${hidden.length === 1 ? "" : "s"} hidden` : ""}
          </span>
        </div>
        <span className="font-mono text-[10px] text-hyper-subtle">account-wide · last {range}</span>
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-hyper-base" aria-busy={loading}>
        <div className="flex h-7 shrink-0 items-center gap-3 border-b border-hyper-line px-3 text-[10px] font-semibold tracking-[0.06em] text-hyper-subtle uppercase">
          <span className="w-[104px] shrink-0">Type</span>
          <span className="w-[124px] shrink-0">Run</span>
          <span className="min-w-0 flex-1">Worker / target</span>
          <span className="w-[104px] shrink-0">Started</span>
          <span className="w-[68px] shrink-0 text-right">Duration</span>
          <span className="w-[112px] shrink-0 text-right">Status</span>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {loading ? (
            <RunSkeletonRows />
          ) : runs.length === 0 ? (
            <p className="px-3 py-3 text-[11px] text-hyper-subtle">
              {data ? `No runs in the last ${range}.` : "Not reported by Cloudflare."}
            </p>
          ) : visible.length === 0 ? (
            <p className="px-3 py-3 text-[11px] text-hyper-subtle">No runs match these filters.</p>
          ) : (
            visible.map((run) => <RunRow key={`${run.kind}-${run.id}`} run={run} range={range} />)
          )}
        </div>
      </div>
    </div>
  );
}

function RunRow({ run, range }: { run: BrowserRun; range: BrowserRange }) {
  const detail = run.kind === "session" ? run.worker ?? run.detail : run.target ?? run.detail;
  return (
    <div className="flex h-[30px] shrink-0 items-center gap-3 border-b border-hyper-line px-3 text-[11px]">
      <span className="w-[104px] shrink-0">
        <span
          className={`inline-flex max-w-full items-center gap-1 px-1.5 py-0.5 text-[10px] font-medium ${
            run.kind === "session" ? "bg-hyper-info/10 text-hyper-info" : "bg-hyper-tint text-hyper-soft"
          }`}
        >
          {run.kind === "session" ? <StatusDot className="bg-hyper-info" /> : null}
          <span className="truncate">{run.label}</span>
        </span>
      </span>
      <span className="w-[124px] shrink-0 truncate font-mono font-medium text-hyper-ink" title={run.id}>
        {shortId(run.id)}
      </span>
      <span className="min-w-0 flex-1 truncate text-hyper-subtle" title={detail ?? undefined}>
        {detail ?? "—"}
      </span>
      <span className="w-[104px] shrink-0 font-mono text-hyper-subtle">{formatRunTime(run.startedAt, range)}</span>
      <span className="w-[68px] shrink-0 text-right font-mono text-hyper-ink">{formatDuration(run.durationMs)}</span>
      <span className="flex w-[112px] shrink-0 justify-end">
        {run.status ? (
          <span className={`inline-flex items-center px-1.5 py-0.5 text-[10px] font-medium ${CHIP[run.tone]}`}>{run.status}</span>
        ) : (
          <span className="text-hyper-subtle">—</span>
        )}
      </span>
    </div>
  );
}

function RunSkeletonRows() {
  return (
    <div className="flex flex-col">
      {Array.from({ length: 7 }, (_, index) => (
        <span key={index} className="flex h-[30px] items-center gap-3 border-b border-hyper-line px-3">
          <Skeleton className="h-3 w-16" />
          <Skeleton className="h-3 w-20" />
          <Skeleton className="h-3 flex-1" />
          <Skeleton className="h-3 w-12" />
          <Skeleton className="h-3 w-8" />
          <Skeleton className="h-3 w-14" />
        </span>
      ))}
    </div>
  );
}

type FilterType = { type: string; label: string; count: number; kind: "session" | "quick" };

function FilterMenu({
  types,
  hidden,
  onChange,
  disabled,
}: {
  types: FilterType[];
  hidden: string[];
  onChange: (hidden: string[]) => void;
  disabled?: boolean;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ top: 0, left: 0 });
  const [maxHeight, setMaxHeight] = useState(39 + 30 * 8);
  const [more, setMore] = useState(0);
  const [atBottom, setAtBottom] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const allShown = hidden.length === 0;
  const selected = types.length - hidden.length;

  useEffect(() => {
    if (!open) return;
    function onDoc(event: MouseEvent) {
      const target = event.target as Node;
      if (buttonRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onDoc);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // Size the list to whole 30px rows so a row is never sliced at the fold, and say how many
  // filters are still below when the window is too short to show them all.
  useLayoutEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    const button = buttonRef.current;
    if (!menu || !button) return;
    const box = button.getBoundingClientRect();
    const width = menu.offsetWidth || 228;
    const pad = 8;
    const gap = 4;
    const chrome = 30 + 9;
    const footer = 27;
    const below = window.innerHeight - box.bottom - gap - pad;
    const above = box.top - gap - pad;
    const space = Math.max(below, above) - 8;
    const fits = Math.floor((space - chrome) / 30);
    const rows = Math.max(3, Math.min(types.length, fits));
    const hiddenRows = Math.max(0, types.length - rows);
    setMaxHeight(chrome + rows * 30);
    setMore(hiddenRows);
    setAtBottom(false);
    setScrolled(false);
    const height = 8 + chrome + rows * 30 + (hiddenRows > 0 ? footer : 0);
    const left = Math.min(Math.max(pad, box.left), Math.max(pad, window.innerWidth - width - pad));
    let top = box.bottom + gap;
    if (below < height && above > below) top = box.top - height - gap;
    setPos({ top: Math.min(Math.max(pad, top), Math.max(pad, window.innerHeight - height - pad)), left });
  }, [open, types.length]);

  function toggle(type: string) {
    onChange(hidden.includes(type) ? hidden.filter((item) => item !== type) : [...hidden, type]);
  }

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="fp-btn fp-btn-secondary flex h-[28px] items-center gap-1.5 px-2.5 text-[12px] font-medium"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => {
          if (open) {
            setOpen(false);
            return;
          }
          const box = buttonRef.current?.getBoundingClientRect();
          if (box) setPos({ top: box.bottom + 4, left: Math.max(8, box.left) });
          setOpen(true);
        }}
      >
        <FunnelSimpleIcon size={13} />
        Filters
        <span className="flex h-[16px] min-w-[16px] items-center justify-center rounded-full bg-hyper-canvas px-1 font-mono text-[10px] font-semibold text-hyper-soft outline outline-1 -outline-offset-1 outline-hyper-ring">
          {selected}
        </span>
        <CaretDownIcon size={11} className="text-hyper-subtle" />
      </button>
      {open
        ? createPortal(
            <div
              ref={menuRef}
              role="menu"
              aria-label="Run type filters"
              className="fixed z-[200] w-[228px] bg-hyper-base p-1 shadow-[0_16px_40px_#000000B3] outline outline-1 -outline-offset-1 outline-hyper-ring"
              style={{ top: pos.top, left: pos.left }}
            >
              <div
                ref={listRef}
                className={`overflow-y-auto [scrollbar-color:var(--hyper-ring)_transparent] [scrollbar-width:thin] ${
                  scrolled ? "[mask-image:linear-gradient(to_bottom,transparent,black_10px)]" : ""
                }`}
                style={{ maxHeight }}
                onScroll={(event) => {
                  const list = event.currentTarget;
                  setScrolled(list.scrollTop > 2);
                  setAtBottom(list.scrollTop + list.clientHeight >= list.scrollHeight - 2);
                }}
              >
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={allShown}
                  className="flex h-[30px] w-full items-center gap-2 px-2 text-left text-[13px] text-hyper-ink"
                  onClick={(event) => {
                    event.stopPropagation();
                    onChange(allShown ? types.map((item) => item.type) : []);
                  }}
                >
                  <CheckBox on={allShown} mixed={!allShown && hidden.length < types.length} />
                  Select all
                </button>
                <span className="my-1 block h-px w-full bg-hyper-line" />
                {types.map((item) => {
                  const on = !hidden.includes(item.type);
                  return (
                    <button
                      key={item.type}
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={on}
                      className="flex h-[30px] w-full items-center gap-2 px-2 text-left text-[13px] text-hyper-ink"
                      onClick={(event) => {
                        event.stopPropagation();
                        toggle(item.type);
                      }}
                    >
                      <CheckBox on={on} />
                      <span className="min-w-0 flex-1 truncate">{item.label}</span>
                      <span className="shrink-0 font-mono text-[10px] text-hyper-subtle">{item.count}</span>
                    </button>
                  );
                })}
              </div>
              {more > 0 ? (
                atBottom ? (
                  <button
                    type="button"
                    className="mt-1 flex h-[22px] w-full items-center justify-center gap-1 border-t border-hyper-line text-[10px] text-hyper-subtle hover:text-hyper-ink"
                    onClick={(event) => {
                      event.stopPropagation();
                      listRef.current?.scrollTo({ top: 0 });
                    }}
                  >
                    <CaretUpIcon size={10} /> back to top
                  </button>
                ) : (
                  <div className="mt-1 flex h-[22px] items-center justify-center gap-1 border-t border-hyper-line text-[10px] text-hyper-subtle">
                    <CaretDownIcon size={10} />+{more} more · scroll
                  </div>
                )
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

function CheckBox({ on, mixed }: { on: boolean; mixed?: boolean }) {
  const filled = on || mixed === true;
  return (
    <span
      className={`flex size-[14px] shrink-0 items-center justify-center outline outline-1 -outline-offset-1 ${
        filled ? "bg-hyper-primary text-hyper-on-primary outline-hyper-primary" : "bg-hyper-canvas text-transparent outline-hyper-ring"
      }`}
      aria-hidden
    >
      {mixed && !on ? <MinusIcon size={10} weight="bold" /> : <CheckIcon size={10} weight="bold" />}
    </span>
  );
}

function RangeTabs({ value, onChange }: { value: BrowserRange; onChange: (range: BrowserRange) => void }) {
  return (
    <div className="flex gap-0.5 bg-hyper-base p-0.5 outline outline-1 -outline-offset-1 outline-hyper-ring">
      {RANGES.map((item) => (
        <button
          key={item.value}
          type="button"
          className={`px-2 py-0.5 font-mono text-[10px] ${
            value === item.value ? "bg-hyper-tint font-medium text-hyper-ink" : "font-normal text-hyper-subtle"
          }`}
          aria-pressed={value === item.value}
          onClick={() => onChange(item.value)}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

function ChartCard({
  title,
  peak,
  buckets,
  values,
  loading,
  available,
  color,
  range,
}: {
  title: string;
  peak: string;
  buckets: string[];
  values: number[];
  loading: boolean;
  available: boolean;
  color: string;
  range: BrowserRange;
}) {
  const max = Math.max(1, ...values);
  const points = values
    .map((value, index) => {
      const x = values.length <= 1 ? 0 : (index / (values.length - 1)) * 100;
      const y = 30 - (value / max) * 28;
      return `${x.toFixed(2)},${y.toFixed(2)}`;
    })
    .join(" ");
  return (
    <div className="flex min-h-0 flex-col gap-1.5 overflow-hidden bg-hyper-base p-3">
      <div className="flex shrink-0 items-center justify-between gap-2">
        <span className="text-[11px] text-hyper-subtle">{title}</span>
        <span className="truncate font-mono text-[10px] text-hyper-subtle">{peak}</span>
      </div>
      <div className="relative flex min-h-0 flex-1 items-end" role={loading ? "status" : undefined} aria-label={loading ? `Loading ${title}` : title}>
        {loading ? (
          <span className="fp-skeleton-rect h-full w-full" />
        ) : !available ? (
          <span className="flex h-full w-full items-center justify-center text-[11px] text-hyper-subtle">Not reported by Cloudflare</span>
        ) : (
          <svg viewBox="0 0 100 30" preserveAspectRatio="none" className="h-full w-full overflow-visible px-0.5" aria-hidden>
            {[2, 9, 16, 23, 30].map((y) => (
              <line key={y} x1="0" x2="100" y1={y} y2={y} stroke="currentColor" strokeWidth="0.5" vectorEffect="non-scaling-stroke" className="text-hyper-line" />
            ))}
            <polyline
              points={points}
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
              className={color}
            />
          </svg>
        )}
      </div>
      <div className="flex shrink-0 items-center justify-between gap-2 font-mono text-[10px] text-hyper-subtle">
        {loading ? (
          <>
            <Skeleton className="h-2.5 w-10" />
            <Skeleton className="h-2.5 w-10" />
            <Skeleton className="h-2.5 w-10" />
          </>
        ) : available ? (
          xLabels(buckets, range).map((label, index) => <span key={`${label}-${index}`}>{label}</span>)
        ) : (
          <span />
        )}
      </div>
    </div>
  );
}

function InfoRow({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <li className="flex h-[26.5px] items-center justify-between gap-2 border-b border-hyper-line">
      <span className="text-[12px] text-hyper-subtle">{label}</span>
      <span className={`truncate text-[11px] font-medium text-hyper-ink ${mono ? "font-mono" : ""}`}>{value || "—"}</span>
    </li>
  );
}

function tallyTypes(runs: BrowserRun[]): FilterType[] {
  const order = new Map<string, FilterType>();
  for (const run of runs) {
    const row = order.get(run.type);
    if (row) row.count += 1;
    else order.set(run.type, { type: run.type, label: run.label, count: 1, kind: run.kind });
  }
  return [...order.values()].sort((a, b) => (a.kind === b.kind ? a.label.localeCompare(b.label) : a.kind === "session" ? -1 : 1));
}

function xLabels(buckets: string[], range: BrowserRange): string[] {
  if (buckets.length === 0) return ["", "", ""];
  const pick = [buckets[0]!, buckets[Math.floor((buckets.length - 1) / 2)]!, buckets[buckets.length - 1]!];
  return pick.map((bucket) => {
    const ms = Date.parse(bucket);
    if (Number.isNaN(ms)) return "—";
    const date = new Date(ms);
    return range === "24h" ? `${String(date.getUTCHours()).padStart(2, "0")}:00` : date.toISOString().slice(5, 10);
  });
}

function formatRunTime(iso: string | null, range: BrowserRange): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "—";
  const date = new Date(ms);
  const time = `${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")}`;
  if (range === "24h") return time;
  return `${date.toISOString().slice(5, 10)} ${time}`;
}

function formatDuration(ms: number | null): string {
  if (ms == null) return "—";
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  if (ms < 60_000) return `${trimDecimal(ms / 1000)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

function formatHours(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0 h";
  const hours = ms / 3_600_000;
  if (hours < 0.1) return `${Math.max(1, Math.round(ms / 60_000))} min`;
  return `${trimDecimal(hours)} h`;
}

function capCopy(openCount: number): string {
  if (openCount > FREE_CONCURRENT) return "Above Free cap";
  if (openCount === FREE_CONCURRENT) return "At Free cap";
  return `Free ${FREE_CONCURRENT} · Paid ${PAID_CONCURRENT}`;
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

function shortId(id: string): string {
  if (!id) return "—";
  if (id.length <= 13) return id;
  return `${id.slice(0, 8)}…${id.slice(-4)}`;
}

function errorCopy(code: string): string {
  if (code === "reconnect") return "Reconnect Cloudflare to read Browser Run.";
  if (code === "browser_unauthorized") return "Cloudflare refused Browser Run. The grant needs Browser Rendering read.";
  if (code === "not_found") return "This browser binding is not in the connected Worker scan.";
  if (code === "invalid_input") return "Cloudflare rejected the binding id.";
  if (code === "worker_not_selected") return "Choose a Worker on the Connect screen.";
  if (code === "not_connected") return "Connect Cloudflare and choose a Worker.";
  if (code === "cloudflare_request_failed") return "Couldn't load Browser Run data from Cloudflare.";
  return "Could not load Browser Run data.";
}
