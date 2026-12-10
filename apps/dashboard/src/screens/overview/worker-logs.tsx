import { MagnifyingGlassIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  connectWorkerLogs,
  connectWorkerLogsLiveUrl,
  reconnectCloudflare,
  type WorkerLogEvent,
  type WorkerLogFact,
} from "../../connect-api.ts";
import { Skeleton } from "./parts.tsx";

type Mode = "all" | "errors" | "live";

export function WorkerLogs({
  script,
  logsEnabled = null,
}: {
  script: string;
  logsEnabled?: boolean | null;
}) {
  const [mode, setMode] = useState<Mode>("all");
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<"loading" | "ok" | "reconnect" | "unavailable">("loading");
  const [liveState, setLiveState] = useState<"off" | "connecting" | "live" | "error">("off");
  const [events, setEvents] = useState<WorkerLogEvent[]>([]);
  const [nextOffset, setNextOffset] = useState<string | null>(null);
  const [range, setRange] = useState<{ from: number; to: number } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const seen = useRef(new Set<string>());
  const live = mode === "live";
  const errorsOnly = mode === "errors";

  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    seen.current = new Set();
    setEvents([]);
    setNextOffset(null);
    setOpenId(null);
    setRange(null);
    if (live) {
      setStatus("ok");
      return;
    }
    if (!script) {
      setStatus("unavailable");
      return;
    }
    const controller = new AbortController();
    setStatus("loading");
    void connectWorkerLogs(script, { q: search, errors: errorsOnly, signal: controller.signal })
      .then((page) => {
        if (controller.signal.aborted) return;
        setStatus(page.status);
        setRange({ from: page.from, to: page.to });
        setNextOffset(page.nextOffset);
        const rows = page.events.filter((row) => {
          if (seen.current.has(row.id)) return false;
          seen.current.add(row.id);
          return true;
        });
        setEvents(rows);
      })
      .catch(() => {
        if (!controller.signal.aborted) setStatus("unavailable");
      });
    return () => controller.abort();
  }, [script, search, errorsOnly, live]);

  useEffect(() => {
    if (!live || !script || logsEnabled === false) {
      setLiveState("off");
      return;
    }
    let socket: WebSocket | null = null;
    let closed = false;
    let ping: ReturnType<typeof setInterval> | undefined;
    setLiveState("connecting");
    // The URL may need a ticket first (runtime mode), so the socket opens after an await.
    void (async () => {
      let url: string;
      try {
        url = await connectWorkerLogsLiveUrl(script, { q: search });
      } catch {
        if (!closed) setLiveState("error");
        return;
      }
      if (closed) return;
      try {
        socket = new WebSocket(url);
      } catch {
        setLiveState("error");
        return;
      }
      socket.addEventListener("open", () => {
        if (closed) return;
        setLiveState("live");
        ping = setInterval(() => {
          if (socket?.readyState === WebSocket.OPEN) socket.send("ping");
        }, 15_000);
      });
      socket.addEventListener("message", (event) => {
        let parsed: { type?: string; status?: string; event?: WorkerLogEvent } | null = null;
        try {
          parsed = JSON.parse(String(event.data)) as { type?: string; status?: string; event?: WorkerLogEvent };
        } catch {
          return;
        }
        if (parsed?.type === "status") {
          if (parsed.status === "live") setLiveState("live");
          return;
        }
        const row = parsed?.event;
        if (!row?.id || seen.current.has(row.id)) return;
        seen.current.add(row.id);
        setEvents((current) => [row, ...current]);
      });
      socket.addEventListener("close", () => {
        if (!closed) setLiveState("error");
      });
      socket.addEventListener("error", () => {
        if (!closed) setLiveState("error");
      });
    })();
    return () => {
      closed = true;
      if (ping) clearInterval(ping);
      socket?.close();
      setLiveState("off");
    };
  }, [live, script, search, logsEnabled]);

  const loadMore = useCallback(async () => {
    if (live || !script || !nextOffset || loadingMore || status !== "ok") return;
    setLoadingMore(true);
    try {
      const page = await connectWorkerLogs(script, {
        q: search,
        errors: errorsOnly,
        from: range?.from,
        to: range?.to,
        offset: nextOffset,
      });
      setNextOffset(page.nextOffset);
      setEvents((current) => [
        ...current,
        ...page.events.filter((row) => {
          if (seen.current.has(row.id)) return false;
          seen.current.add(row.id);
          return true;
        }),
      ]);
    } finally {
      setLoadingMore(false);
    }
  }, [live, script, nextOffset, loadingMore, status, search, errorsOnly, range]);

  function onScroll() {
    const node = listRef.current;
    if (!node || live) return;
    if (node.scrollHeight - node.scrollTop - node.clientHeight < 80) void loadMore();
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-3 border-b border-hyper-line px-5 py-2">
        <label className="relative min-w-0 flex-1">
          <MagnifyingGlassIcon size={13} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-hyper-muted" />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={live ? "Filter live events" : "Search logs"}
            className="h-[30px] w-full bg-hyper-base pr-3 pl-8 text-[12px] text-hyper-ink outline outline-1 -outline-offset-1 outline-hyper-ring placeholder:text-hyper-muted"
          />
        </label>
        <div
          role="tablist"
          aria-label="Log view"
          className="inline-flex h-[30px] shrink-0 items-center gap-[2px] bg-hyper-base p-[3px] outline outline-1 -outline-offset-[0.5px] outline-hyper-line"
        >
          <Segment current={mode === "all"} onClick={() => setMode("all")}>
            All events
          </Segment>
          <Segment current={mode === "errors"} onClick={() => setMode("errors")}>
            Errors
          </Segment>
          <Segment current={mode === "live"} onClick={() => setMode("live")}>
            Live view
          </Segment>
        </div>
      </div>
      <div ref={listRef} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto px-5 py-2">
        {logsEnabled === false ? <LogsDisabled /> : null}
        {live && logsEnabled !== false ? <LivePane liveState={liveState} events={events} openId={openId} onOpen={setOpenId} /> : null}
        {!live && status === "loading" ? <LogsSkeleton rows={8} /> : null}
        {!live && status === "reconnect" ? <Reconnect /> : null}
        {!live && status === "unavailable" ? <p className="py-6 text-center text-[13px] text-hyper-subtle">Couldn't load logs.</p> : null}
        {!live && status === "ok" && events.length === 0 && logsEnabled !== false ? (
          <p className="py-6 text-center text-[13px] text-hyper-subtle">
            {errorsOnly ? "No errors in the last hour." : "No logs in the last hour."}
          </p>
        ) : null}
        {!live
          ? events.map((row) => (
              <LogRow key={row.id} row={row} open={openId === row.id} onToggle={() => setOpenId((current) => (current === row.id ? null : row.id))} />
            ))
          : null}
        {!live && loadingMore ? <LogsSkeleton rows={3} /> : null}
        {!live && status === "ok" && events.length > 0 && !nextOffset ? <p className="py-2 text-center text-[11px] text-hyper-muted">End of this window</p> : null}
      </div>
    </div>
  );
}

function Segment({ current, onClick, children }: { current: boolean; onClick: () => void; children: string }) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={current}
      onClick={onClick}
      className={`flex h-full cursor-pointer items-center px-2.5 text-[12px] font-medium ${current ? "bg-hyper-tint text-hyper-ink" : "text-hyper-subtle"}`}
    >
      {children}
    </button>
  );
}

function LivePane({
  liveState,
  events,
  openId,
  onOpen,
}: {
  liveState: "off" | "connecting" | "live" | "error";
  events: WorkerLogEvent[];
  openId: string | null;
  onOpen: (id: string | null) => void;
}) {
  if (liveState === "error" && events.length === 0) {
    return (
      <div className="flex h-full min-h-[12rem] flex-col items-center justify-center gap-3">
        <p className="text-[13px] text-hyper-subtle">Couldn't start a live tail.</p>
        <button type="button" className="fp-btn fp-btn-secondary h-[30px] px-3 text-[12px]" onClick={() => reconnectCloudflare()}>
          Reconnect Cloudflare
        </button>
      </div>
    );
  }
  return (
    <div className={events.length === 0 ? "flex h-full min-h-[12rem] flex-col items-center justify-center gap-3" : "flex flex-col"}>
      <Listening compact={events.length > 0} />
      {events.map((row) => (
        <LogRow key={row.id} row={row} open={openId === row.id} onToggle={() => onOpen(openId === row.id ? null : row.id)} />
      ))}
    </div>
  );
}

function Listening({ compact }: { compact: boolean }) {
  return (
    <div className={`flex items-center gap-2.5 ${compact ? "border-b border-hyper-line py-2" : ""}`} role="status">
      <span className="fp-live-beacon" aria-hidden />
      <span className="fp-status-checking text-[13px] font-medium">Listening for events...</span>
    </div>
  );
}

const logSkeletonWidths = ["w-3/5", "w-4/5", "w-2/3", "w-1/2", "w-3/4", "w-5/6", "w-2/5", "w-3/5"];

function LogsSkeleton({ rows }: { rows: number }) {
  return (
    <div className="flex flex-col" role="status" aria-label="Loading logs" aria-busy="true">
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="flex w-full items-baseline gap-2 border-b border-hyper-line py-1.5 last:border-b-0">
          <span className="w-[4.5rem] shrink-0">
            <Skeleton className="h-[11px] w-14" />
          </span>
          <Skeleton className="h-[10px] w-8 shrink-0" />
          <Skeleton className={`h-3 ${logSkeletonWidths[index % logSkeletonWidths.length]}`} />
        </div>
      ))}
    </div>
  );
}

function LogsDisabled() {
  return (
    <p
      className="mb-2 flex items-start gap-2 bg-hyper-warning/10 px-2.5 py-2 text-[12px] leading-snug text-hyper-ink outline outline-1 -outline-offset-1 outline-hyper-warning"
      role="status"
    >
      <WarningCircleIcon size={13} className="mt-px shrink-0 text-hyper-warning" />
      Logs are disabled on this Worker. Events are not being captured.
    </p>
  );
}

function Reconnect() {
  return (
    <div className="flex flex-col items-start gap-2 py-6">
      <p className="text-[13px] text-hyper-subtle">Reconnect Cloudflare to read Workers Logs.</p>
      <button type="button" className="fp-btn fp-btn-secondary h-[30px] px-3 text-[12px]" onClick={() => reconnectCloudflare()}>
        Reconnect Cloudflare
      </button>
    </div>
  );
}

function LogRow({ row, open, onToggle }: { row: WorkerLogEvent; open: boolean; onToggle: () => void }) {
  const error = row.level === "error" || (row.outcome && row.outcome !== "ok");
  const facts = factsOf(row);
  const detail = row.detail?.trim() || null;
  return (
    <button type="button" onClick={onToggle} className="flex w-full flex-col gap-1 border-b border-hyper-line py-1.5 text-left last:border-b-0">
      <span className="flex min-w-0 items-baseline gap-2">
        <span className="w-[4.5rem] shrink-0 font-mono text-[11px] text-hyper-muted">{formatTime(row.timestamp)}</span>
        <span className={`shrink-0 text-[10px] font-medium uppercase ${error ? "text-hyper-danger" : "text-hyper-subtle"}`}>{error ? "error" : row.level || "log"}</span>
        <span className={`min-w-0 truncate font-mono text-[12px] ${error ? "text-hyper-danger" : "text-hyper-ink"}`}>{row.message}</span>
        {error ? <WarningCircleIcon size={12} className="ml-auto shrink-0 text-hyper-danger" /> : null}
      </span>
      {open && facts.length ? (
        <span className="flex flex-wrap gap-x-4 gap-y-0.5 pb-0.5 pl-[4.5rem]">
          {facts.map((fact) => (
            <span key={`${fact.label}:${fact.value}`} className="font-mono text-[11px] text-hyper-subtle">
              <span className="tracking-[0.8px] text-hyper-muted uppercase">{fact.label}</span> {fact.value}
            </span>
          ))}
        </span>
      ) : null}
      {open && detail ? (
        <pre className="mb-1 max-h-48 overflow-auto pl-[4.5rem] font-mono text-[11px] leading-4 text-hyper-subtle whitespace-pre-wrap">{detail}</pre>
      ) : null}
    </button>
  );
}

function factsOf(row: WorkerLogEvent): WorkerLogFact[] {
  if (Array.isArray(row.facts)) return row.facts.filter((fact) => fact?.label && fact.value);
  const facts: WorkerLogFact[] = [];
  const add = (label: string, value: string | number | null | undefined) => {
    if (value == null || value === "") return;
    facts.push({ label, value: String(value) });
  };
  add("req", [row.method, row.path].filter(Boolean).join(" ") || null);
  add("status", row.status);
  add("outcome", row.outcome);
  add("cpu", row.cpuMs != null ? `${row.cpuMs} ms` : null);
  return facts;
}

function formatTime(timestamp: number): string {
  if (!timestamp) return "—";
  const ms = timestamp > 1e12 ? timestamp : timestamp > 1e9 ? timestamp * 1000 : timestamp;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleTimeString("en-US", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}
