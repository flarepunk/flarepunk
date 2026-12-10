import { Button } from "@cloudflare/kumo/components/button";
import { Text } from "@cloudflare/kumo/components/text";
import {
  CheckCircleIcon,
  CloudIcon,
  LightningIcon,
  MagnifyingGlassIcon,
  WarningIcon,
} from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import {
  accountLabel,
  connectArchitecture,
  connectArchitectureLive,
  connectClearWorker,
  connectSelect,
  connectStatus,
  connectWorkers,
  type ArchitectureLive,
  type ConnectStatus,
  type WorkerChoice,
} from "../connect-api.ts";
import type { OverviewModel } from "./overview/model.ts";
import { loadConnectOutages, type ConnectOutage } from "../cloudflare-status.ts";
import { initials } from "../shell/mark.tsx";
import { hasRuntime, runtimeOrigin } from "../service-apis/transport.ts";
import { McpEndpoint } from "./mcp-endpoint.tsx";
import { connectErrorMessage } from "./connect-errors.ts";
import { ErrorText } from "./page.tsx";

/**
 * The signed-in connect screen: pick, change or disconnect the primary Worker of a Project. The sign-in itself is not
 * here — that is the splash (screens/start/start.tsx), and Cloudflare returns to /callback.
 */
export type ConnectMode = "bootstrap" | "assign" | "rebind";

export function Connect({
  projectName,
  mode,
  ensureProject,
  onWorkerCleared,
  onSelected,
}: {
  projectName: string;
  mode: ConnectMode;
  ensureProject: (scriptName: string) => Promise<void>;
  onWorkerCleared: () => void;
  onSelected: (scriptName: string, ready?: { map: OverviewModel; live: ArchitectureLive | null; liveNotice: string }) => void;
}) {
  const [status, setStatus] = useState<ConnectStatus | null>(null);
  const [workers, setWorkers] = useState<WorkerChoice[] | null>(null);
  const [picked, setPicked] = useState("");
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [listNote, setListNote] = useState("");
  const [choosing, setChoosing] = useState(false);
  const [listing, setListing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [warming, setWarming] = useState(false);
  const [adding, setAdding] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const listAbort = useRef<AbortController | null>(null);
  const saveAbort = useRef<AbortController | null>(null);
  const listGen = useRef(0);
  const project = projectName.trim() || "this project";

  async function loadWorkers(keepScript: string | null) {
    listAbort.current?.abort();
    const gen = ++listGen.current;
    const ac = new AbortController();
    listAbort.current = ac;
    setListing(true);
    setListNote("");
    try {
      const list = await connectWorkers(ac.signal);
      if (gen !== listGen.current) return;
      setWorkers(list);
      setPicked((current) => (current && list.some((worker) => worker.name === current) ? current : list[0]?.name ?? ""));
      setListing(false);
    } catch (reason: unknown) {
      if (gen !== listGen.current) return;
      setListing(false);
      if (isAbort(reason)) {
        if (keepScript) {
          setChoosing(false);
          return;
        }
        setWorkers((current) => current ?? []);
        setListNote("Worker list stopped. Try again.");
        return;
      }
      setWorkers([]);
      setListNote(connectErrorMessage(reason));
    }
  }

  useEffect(() => {
    let stopped = false;
    const ac = new AbortController();
    void (async () => {
      // No backend in this browser: nothing to ask. The splash signs in and /callback sets one up.
      if (!hasRuntime()) {
        setStatus({ status: "disconnected" });
        return;
      }
      try {
        const next = await connectStatus(ac.signal);
        if (stopped) return;
        setStatus(next);
        if (next.status === "connected" && (!next.scriptName || mode === "assign" || mode === "rebind")) {
          await loadWorkers(next.scriptName ?? null);
        }
      } catch (reason: unknown) {
        if (stopped || isAbort(reason)) return;
        // No bearer in this tab is not a failure: the splash is the answer, and app.tsx routes there.
        if (!(reason instanceof Error && reason.message === "reconnect_required")) setError(connectErrorMessage(reason));
        setStatus({ status: "disconnected" });
      }
    })();
    return () => {
      stopped = true;
      ac.abort();
      listGen.current += 1;
      listAbort.current?.abort();
      saveAbort.current?.abort();
    };
  }, [mode]);

  function cancel() {
    if (adding) {
      saveAbort.current?.abort();
      setAdding(false);
      setListNote("Project save stopped. The Worker is saved. Try again to finish.");
      return;
    }
    if (warming) {
      saveAbort.current?.abort();
      setWarming(false);
      setListNote("Cache load stopped. The Worker is saved. Try again to finish loading.");
      return;
    }
    if (saving) {
      saveAbort.current?.abort();
      setSaving(false);
      return;
    }
    if (listing) listAbort.current?.abort();
  }

  async function choose() {
    if (!picked) return;
    saveAbort.current?.abort();
    const ac = new AbortController();
    saveAbort.current = ac;
    setSaving(true);
    setWarming(false);
    setAdding(false);
    setError("");
    try {
      await connectSelect(picked, ac.signal);
      if (ac.signal.aborted) return;
      setSaving(false);
      setWarming(true);
      const map = await connectArchitecture(ac.signal);
      if (ac.signal.aborted) return;
      let live: ArchitectureLive | null = null;
      let liveNotice = "";
      try {
        live = await connectArchitectureLive(ac.signal);
      } catch (reason: unknown) {
        if (isAbort(reason) || ac.signal.aborted) return;
        liveNotice = connectErrorMessage(reason);
      }
      if (ac.signal.aborted) return;
      setWarming(false);
      setAdding(true);
      await ensureProject(picked);
      if (ac.signal.aborted) return;
      onSelected(picked, { map, live, liveNotice });
    } catch (reason: unknown) {
      if (isAbort(reason)) {
        setSaving(false);
        setWarming(false);
        setAdding(false);
        return;
      }
      setError(connectErrorMessage(reason));
      setSaving(false);
      setWarming(false);
      setAdding(false);
    }
  }

  async function disconnectWorker() {
    setDisconnecting(true);
    setError("");
    try {
      await connectClearWorker();
      setStatus((current) => (current ? { ...current, status: "connected", scriptName: null } : { status: "connected" }));
      setChoosing(true);
      setPicked("");
      setQuery("");
      onWorkerCleared();
      await loadWorkers(null);
    } catch (reason: unknown) {
      setError(connectErrorMessage(reason));
    } finally {
      setDisconnecting(false);
    }
  }

  const connected = status?.status === "connected";
  const busyLink = saving || warming || adding;
  const showConnected = mode !== "assign" && mode !== "rebind" && connected && Boolean(status?.scriptName) && !choosing && !listing && !busyLink;
  const showSelect = connected && !listing && !busyLink && !showConnected;
  const outages = useConnectOutages();
  const lead = adding
    ? "Keep this tab open. Adding this Worker as a project."
    : warming
      ? "Keep this tab open. Loading the project cache before the dashboard opens."
      : saving
        ? "Keep this tab open. Saving the Worker you picked."
        : "Keep this tab open. Reading the account and its Workers.";

  return (
    <div className="mx-auto flex w-full max-w-[560px] flex-col items-stretch gap-4">
      <OutageBanner items={outages} />
      {listing || busyLink ? (
        <BusyCard title={busyLink ? "Saving your Worker…" : "Reading your Workers…"} lead={lead} error={error} onCancel={cancel} />
      ) : !status ? (
        <QuietCard title="Reading connection" detail="Checking whether this browser already has a Cloudflare grant." />
      ) : showConnected ? (
        <>
          <div className="flex flex-col gap-3 rounded-xl border border-kumo-line bg-kumo-base p-6">
            <Text variant="heading" size="lg" as="h1">
              Connected
            </Text>
            <Text variant="body">Account{accountLabel(status) ? ` · ${accountLabel(status)}` : ""}</Text>
            <Text variant="body">Worker: {status.scriptName}</Text>
            <div className="flex flex-wrap gap-2">
              <Button variant="primary" onClick={() => onSelected(status.scriptName ?? "")}>
                View overview
              </Button>
              <Button
                disabled={disconnecting}
                onClick={() => {
                  setChoosing(true);
                  setQuery("");
                  void loadWorkers(status.scriptName ?? null);
                }}
              >
                Change worker
              </Button>
              <Button disabled={disconnecting} onClick={() => void disconnectWorker()}>
                Disconnect worker
              </Button>
            </div>
            <ErrorText>{error}</ErrorText>
          </div>
          <McpEndpoint runtimeUrl={runtimeOrigin()} />
        </>
      ) : showSelect ? (
        <SelectCard
          mode={mode}
          project={project}
          projectName={projectName}
          status={status}
          workers={workers ?? []}
          picked={picked}
          query={query}
          note={listNote}
          error={error}
          onQuery={setQuery}
          onPick={setPicked}
          onRetry={() => void loadWorkers(status.scriptName ?? null)}
          onChoose={choose}
        />
      ) : (
        <QuietCard
          title="Connect Cloudflare first"
          detail="Sign in from the start screen to connect a Cloudflare account and pick a Worker."
        />
      )}
    </div>
  );
}

function useConnectOutages(): ConnectOutage[] {
  const [items, setItems] = useState<ConnectOutage[]>([]);
  useEffect(() => {
    let stopped = false;
    const ac = new AbortController();
    const timer = window.setTimeout(() => ac.abort(), 8000);
    void loadConnectOutages(ac.signal)
      .then((next) => {
        if (!stopped) setItems(next);
      })
      .catch(() => {
        if (!stopped) setItems([]);
      });
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      ac.abort();
    };
  }, []);
  return items;
}

function OutageBanner({ items }: { items: ConnectOutage[] }) {
  if (items.length === 0) return null;
  const severe = items.some((item) => item.impact === "critical" || item.impact === "major");
  const tone = severe ? "border-kumo-danger/40 bg-kumo-danger/10 text-kumo-danger" : "border-kumo-warning/40 bg-kumo-warning/10 text-kumo-warning";
  return (
    <aside className={`rounded-xl border px-4 py-3 ${tone}`} role="status">
      <div className="flex items-start gap-2.5">
        <WarningIcon className="mt-0.5 size-4 shrink-0" weight="fill" aria-hidden />
        <div className="flex min-w-0 flex-col gap-1.5 text-kumo-default">
          <p className="text-[13px] font-medium">Cloudflare reports an issue that can block Connect.</p>
          <ul className="flex flex-col gap-1">
            {items.slice(0, 2).map((item) => (
              <li key={item.id} className="text-xs">
                <a className="font-medium underline-offset-2 hover:underline" href={item.href} target="_blank" rel="noreferrer">
                  {item.name}
                </a>
                <span className="text-kumo-subtle">
                  {" "}· {item.components.join(", ")} · {statusLabel(item.status)}
                </span>
              </li>
            ))}
          </ul>
          {items.length > 2 ? (
            <a className="text-xs text-kumo-subtle underline-offset-2 hover:underline" href="https://www.cloudflarestatus.com" target="_blank" rel="noreferrer">
              {items.length - 2} more on Cloudflare Status
            </a>
          ) : null}
        </div>
      </div>
    </aside>
  );
}

function statusLabel(status: string): string {
  if (status === "investigating") return "Investigating";
  if (status === "identified") return "Identified";
  if (status === "monitoring") return "Monitoring";
  return status;
}

/** Reading the Worker list or saving the picked one: one line of what is happening and a way out. */
function BusyCard({
  title,
  lead,
  error,
  onCancel,
}: {
  title: string;
  lead: string;
  error: string;
  onCancel: () => void;
}) {
  return (
    <section className="flex flex-col gap-3 rounded-xl border border-kumo-line bg-kumo-base px-8 py-8" aria-busy="true">
      <Text variant="heading" size="lg" as="h1">
        {title}
      </Text>
      <Text variant="secondary">{lead}</Text>
      <ErrorText>{error}</ErrorText>
      <div className="flex">
        <Button variant="secondary" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </section>
  );
}

function SelectCard({
  mode,
  project,
  projectName,
  status,
  workers,
  picked,
  query,
  note,
  error,
  onQuery,
  onPick,
  onRetry,
  onChoose,
}: {
  mode: ConnectMode;
  project: string;
  projectName: string;
  status: ConnectStatus;
  workers: WorkerChoice[];
  picked: string;
  query: string;
  note: string;
  error: string;
  onQuery: (value: string) => void;
  onPick: (name: string) => void;
  onRetry: () => void;
  onChoose: () => void;
}) {
  const needle = query.trim().toLowerCase();
  const shown = needle ? workers.filter((worker) => worker.name.toLowerCase().includes(needle)) : workers;
  const selected = workers.find((worker) => worker.name === picked);
  const cap = workers.length === 50 ? " The list may be incomplete." : "";
  const copy = selectCopy(mode, project);
  const description = workers.length === 0
    ? "This account returned no Workers."
    : `Found ${workers.length} ${workers.length === 1 ? "Worker" : "Workers"}. ${copy.description} You can change it later from Settings.${cap}`;

  return (
    <section className="overflow-hidden rounded-xl border border-kumo-line bg-kumo-base">
      <div className="flex flex-col gap-4 px-8 pt-6 pb-5">
        <div className="flex items-center justify-between gap-3">
          <LinkGraphic projectName={projectName} filled={5} />
          <span className="inline-flex max-w-[220px] items-center gap-1.5 rounded-full bg-kumo-success/15 px-2.5 py-1 text-xs font-medium text-kumo-success">
            <CheckCircleIcon className="size-3.5 shrink-0" weight="fill" aria-hidden />
            <span className="truncate" title={status.accountId ?? undefined}>{badgeLabel(status)}</span>
          </span>
        </div>
        <div className="flex flex-col gap-2">
          <Text variant="heading" size="lg" as="h1">
            {copy.title}
          </Text>
          <Text variant="secondary">{description}</Text>
        </div>
      </div>
      <div className="flex flex-col gap-1.5 border-t border-kumo-line px-5 py-3.5">
        {workers.length > 0 ? (
          <div className="mb-2 flex h-8 items-center gap-2 rounded-md border border-kumo-line bg-kumo-control px-2.5">
            <MagnifyingGlassIcon className="size-3.5 shrink-0 text-kumo-subtle" aria-hidden />
            <label className="sr-only" htmlFor="worker-search">
              Search Workers
            </label>
            <input
              id="worker-search"
              value={query}
              onChange={(event) => onQuery(event.target.value)}
              placeholder="Search Workers"
              className="min-w-0 flex-1 bg-transparent text-sm text-kumo-default outline-none placeholder:text-kumo-placeholder"
            />
          </div>
        ) : null}
        <div className="flex max-h-80 flex-col gap-1.5 overflow-y-auto" role="radiogroup" aria-label="Workers">
          {shown.map((worker) => {
            const selectedRow = worker.name === picked;
            return (
              <label
                key={worker.name}
                className={`flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2 ${selectedRow ? "bg-kumo-brand/10 ring-1 ring-kumo-brand/40" : "hover:bg-kumo-fill"}`}
              >
                <input className="sr-only" type="radio" name="worker" checked={selectedRow} onChange={() => onPick(worker.name)} />
                <span className={`flex size-4 shrink-0 items-center justify-center rounded-full ring-2 ${selectedRow ? "bg-kumo-brand/20 ring-kumo-brand" : "ring-kumo-line"}`} aria-hidden>
                  {selectedRow ? <span className="size-2 rounded-full bg-kumo-brand" /> : null}
                </span>
                <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-kumo-fill text-kumo-subtle">
                  <LightningIcon className="size-3.5" aria-hidden />
                </span>
                <span className="min-w-0">
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-[13px] font-medium text-kumo-default">{worker.name}</span>
                    {worker.previewOnly ? <span className="shrink-0 rounded bg-kumo-fill px-1.5 py-0.5 text-[11px] text-kumo-subtle">Preview only</span> : null}
                  </span>
                  <span className="block truncate text-xs text-kumo-subtle">{worker.modifiedOn ? `Updated ${worker.modifiedOn.slice(0, 16).replace("T", " ")}` : "No update time"}</span>
                </span>
              </label>
            );
          })}
          {workers.length > 0 && shown.length === 0 ? <p className="px-3 py-2 text-sm text-kumo-subtle">No Workers match that search.</p> : null}
        </div>
        {note ? (
          <div className="flex flex-wrap items-center gap-2 px-1 pt-2">
            <Text variant="error">{note}</Text>
            <Button onClick={onRetry}>Try again</Button>
          </div>
        ) : null}
        <ErrorText>{error}</ErrorText>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-kumo-line bg-kumo-recessed px-8 py-4">
        <div className="min-w-0">
          <p className="truncate text-[13px] font-medium text-kumo-default">{selected ? `${selected.name} selected` : "No Worker selected"}</p>
          <p className="text-xs text-kumo-subtle">{copy.footer}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="fp-btn fp-btn-primary" disabled={!picked} onClick={onChoose}>
            {copy.cta}
          </button>
        </div>
      </div>
    </section>
  );
}

function QuietCard({ title, detail }: { title: string; detail: string }) {
  return (
    <section className="rounded-xl border border-kumo-line bg-kumo-base px-8 py-8">
      <Text variant="heading" size="lg" as="h1">
        {title}
      </Text>
      <Text variant="secondary">{detail}</Text>
    </section>
  );
}

function LinkGraphic({ projectName, filled }: { projectName: string; filled: number }) {
  const mark = initials(projectName).slice(0, 1) || "·";
  return (
    <div className="flex items-center gap-2.5" aria-hidden>
      <span className="flex size-11 items-center justify-center rounded-[10px] bg-kumo-fill text-lg font-semibold text-kumo-default">{mark}</span>
      <span className="flex items-center gap-1">
        {Array.from({ length: 5 }, (_, index) => (
          <span key={index} className={`fp-connect-dot size-1 rounded-full ${index < filled ? "bg-kumo-brand" : "bg-kumo-line"}`} />
        ))}
      </span>
      <span className="flex size-11 items-center justify-center rounded-[10px] bg-kumo-brand/15 text-kumo-brand">
        <CloudIcon className="size-5" />
      </span>
    </div>
  );
}

function selectCopy(mode: ConnectMode, project: string): { title: string; footer: string; cta: string; description: string } {
  if (mode === "bootstrap") {
    return {
      title: "Choose a Worker to start a project",
      footer: "This Worker becomes your first project",
      cta: "Create project",
      description: "Select one to start your first project.",
    };
  }
  if (mode === "assign") {
    return {
      title: `Choose a primary Worker for ${project}`,
      footer: `Sets the primary Worker for ${project}`,
      cta: "Set primary Worker",
      description: `Select the one that becomes the primary Worker for ${project}.`,
    };
  }
  return {
    title: `Change primary Worker for ${project}`,
    footer: `Replaces the primary Worker for ${project}`,
    cta: "Use this Worker",
    description: `Select the one that replaces the primary Worker for ${project}.`,
  };
}

function badgeLabel(status: ConnectStatus): string {
  if (status.accountId) return `Connected · ${accountLabel(status)}`;
  return "Connected";
}

function isAbort(reason: unknown): boolean {
  return reason instanceof DOMException && reason.name === "AbortError";
}
