import { Button } from "@cloudflare/kumo/components/button";
import { Text } from "@cloudflare/kumo/components/text";
import {
  CheckCircleIcon,
  CheckIcon,
  CircleDashedIcon,
  CircleNotchIcon,
  CloudIcon,
  LightningIcon,
  LockIcon,
  MagnifyingGlassIcon,
  WarningIcon,
} from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import {
  accountLabel,
  connectArchitecture,
  connectArchitectureLive,
  connectClearWorker,
  connectLogin,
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
import { ErrorText } from "./page.tsx";

const errors: Record<string, string> = {
  oauth_not_configured: "Add OAUTH_CLIENT_ID and OAUTH_CLIENT_SECRET to apps/cloud/.dev.vars, then restart pnpm dev:cloud.",
  invalid_scope: "Cloudflare rejected a requested scope. Add that scope on the OAuth client, then connect again.",
  oauth_failed: "Cloudflare did not complete the grant. Check the client secret, redirect URI, and read scopes.",
  oauth_no_refresh: "The grant cannot be refreshed. Enable refresh grants on the OAuth client and connect again.",
  oauth_no_account: "Cloudflare did not return an account for this grant.",
  invalid_state: "That login expired. Connect again.",
  rate_limited: "Too many login attempts. Wait a minute and try again.",
  not_connected: "Connect Cloudflare first.",
  worker_not_found: "That Worker is not in the granted account.",
  worker_list_failed: "Could not list Workers. The grant may be missing workers-scripts.metadata_read.",
  connection_status_failed: "The connect service is not running. Start it with pnpm dev.",
  connection_disconnect_failed: "Could not log out.",
  worker_clear_failed: "Could not disconnect that Worker.",
  name_taken: "A project with that name already exists in this organization.",
  worker_select_failed: "Could not save that Worker.",
  scan_failed: "Could not read that Worker. The grant may be missing workers-scripts.metadata_read.",
  live_failed: "Could not load live Worker details.",
};

const access = [
  { title: "Workers", detail: "Read script names and metadata" },
  { title: "DNS and routes", detail: "Read zones, DNS records, and routes" },
  { title: "Storage", detail: "Read D1 databases, KV namespaces, and queues" },
  { title: "Observability", detail: "Read request and error metrics when Cloudflare returns them" },
];

export type ConnectMode = "grant" | "bootstrap" | "assign" | "rebind";

type Step = { title: string; detail: string; state: "done" | "active" | "wait" };

export function Connect({
  cloudOrigin,
  projectName,
  mode,
  ensureProject,
  onWorkerCleared,
  onSelected,
}: {
  cloudOrigin: string;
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
  const [opening, setOpening] = useState(false);
  const [listing, setListing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [warming, setWarming] = useState(false);
  const [adding, setAdding] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const leaveTimer = useRef<number | null>(null);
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
      const list = await connectWorkers(cloudOrigin, ac.signal);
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
      setListNote(message(reason));
    }
  }

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const code = params.get("error");
    const rejected = params.get("scope");
    if (code === "invalid_scope" && rejected) {
      setError(`Cloudflare rejected the scope ${rejected}. Add it on the OAuth client, then connect again.`);
    } else if (code) setError(errors[code] ?? "Cloudflare login failed.");
    let stopped = false;
    const ac = new AbortController();
    void (async () => {
      try {
        const next = await connectStatus(cloudOrigin, ac.signal);
        if (stopped) return;
        setStatus(next);
        if (next.status === "connected" && (!next.scriptName || mode === "assign" || mode === "rebind")) {
          await loadWorkers(next.scriptName ?? null);
        }
      } catch (reason: unknown) {
        if (stopped || isAbort(reason)) return;
        setError(message(reason));
        setStatus({ status: "disconnected" });
      }
    })();
    return () => {
      stopped = true;
      ac.abort();
      if (leaveTimer.current) window.clearTimeout(leaveTimer.current);
      listGen.current += 1;
      listAbort.current?.abort();
      saveAbort.current?.abort();
    };
  }, [cloudOrigin]);

  function startLogin() {
    setError("");
    setOpening(true);
    if (leaveTimer.current) window.clearTimeout(leaveTimer.current);
    leaveTimer.current = window.setTimeout(() => {
      leaveTimer.current = null;
      window.location.assign(connectLogin(cloudOrigin));
    }, 450);
  }

  function cancel() {
    if (opening) {
      if (leaveTimer.current) window.clearTimeout(leaveTimer.current);
      leaveTimer.current = null;
      setOpening(false);
      return;
    }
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
      await connectSelect(cloudOrigin, picked, ac.signal);
      if (ac.signal.aborted) return;
      setSaving(false);
      setWarming(true);
      const map = await connectArchitecture(cloudOrigin, ac.signal);
      if (ac.signal.aborted) return;
      let live: ArchitectureLive | null = null;
      let liveNotice = "";
      try {
        live = await connectArchitectureLive(cloudOrigin, ac.signal);
      } catch (reason: unknown) {
        if (isAbort(reason) || ac.signal.aborted) return;
        liveNotice = message(reason);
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
      setError(message(reason));
      setSaving(false);
      setWarming(false);
      setAdding(false);
    }
  }

  async function disconnectWorker() {
    setDisconnecting(true);
    setError("");
    try {
      await connectClearWorker(cloudOrigin);
      setStatus((current) => (current ? { ...current, status: "connected", scriptName: null } : { status: "connected" }));
      setChoosing(true);
      setPicked("");
      setQuery("");
      onWorkerCleared();
      await loadWorkers(null);
    } catch (reason: unknown) {
      setError(message(reason));
    } finally {
      setDisconnecting(false);
    }
  }

  const connected = status?.status === "connected";
  const busyLink = saving || warming || adding;
  const showConnected = mode !== "assign" && mode !== "rebind" && connected && Boolean(status?.scriptName) && !choosing && !listing && !busyLink && !opening;
  const showSelect = connected && !opening && !listing && !busyLink && !showConnected;
  const progress = progressFor({ opening, listing, saving, warming, adding, status, workers, picked, project });
  const outages = useConnectOutages();

  return (
    <div className="mx-auto flex w-full max-w-[560px] flex-col items-stretch gap-4">
      <OutageBanner items={outages} />
      {opening || listing || busyLink ? (
        <ConnectingCard projectName={projectName} progress={progress} error={error} onCancel={cancel} />
      ) : !status ? (
        <QuietCard title="Reading connection" detail="Checking whether this browser already has a Cloudflare grant." />
      ) : showConnected ? (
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
      ) : status.status === "pending" ? (
        <IdleCard
          projectName={projectName}
          title="Sign-in not finished"
          description="Cloudflare did not finish the grant. Connect again to continue. Nothing was stored yet."
          error={error}
          onConnect={startLogin}
        />
      ) : (
        <IdleCard
          projectName={projectName}
          title="Connect your Cloudflare account"
          description={`Link a Cloudflare account so ${project} can read one Worker and its bindings. Flarepunk does not deploy or change that account.`}
          error={error}
          onConnect={startLogin}
          showAccess
          showSignup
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

function IdleCard({
  projectName,
  title,
  description,
  error,
  onConnect,
  showAccess = false,
  showSignup = false,
}: {
  projectName: string;
  title: string;
  description: string;
  error: string;
  onConnect: () => void;
  showAccess?: boolean;
  showSignup?: boolean;
}) {
  return (
    <>
      <section className="overflow-hidden rounded-xl border border-kumo-line bg-kumo-base">
        <div className="flex flex-col gap-5 px-8 py-8">
          <LinkGraphic projectName={projectName} filled={0} />
          <div className="flex flex-col gap-2">
            <Text variant="heading" size="lg" as="h1">
              {title}
            </Text>
            <Text variant="secondary">{description}</Text>
          </div>
          <ErrorText>{error}</ErrorText>
        </div>
        {showAccess ? (
          <div className="flex flex-col gap-3.5 border-t border-kumo-line px-8 py-5">
            <p className="text-[11px] font-medium tracking-[0.06em] text-kumo-subtle uppercase">This grant can read</p>
            {access.map((item) => (
              <div key={item.title} className="flex items-start gap-3">
                <CheckIcon className="mt-0.5 size-3.5 shrink-0 text-kumo-brand" aria-hidden />
                <div className="min-w-0">
                  <p className="text-[13px] font-medium text-kumo-default">{item.title}</p>
                  <p className="text-xs text-kumo-subtle">{item.detail}</p>
                </div>
              </div>
            ))}
          </div>
        ) : null}
        <div className="flex flex-col gap-3.5 border-t border-kumo-line bg-kumo-recessed px-8 py-5">
          <Button variant="primary" className="w-full" icon={CloudIcon} onClick={onConnect}>
            Connect with Cloudflare
          </Button>
          <p className="flex items-center gap-1.5 text-xs text-kumo-subtle">
            <LockIcon className="size-3.5 shrink-0" aria-hidden />
            Read-only OAuth. Log out from Account settings deletes our copy. Revoke the grant in Cloudflare.
          </p>
        </div>
      </section>
      {showSignup ? (
        <p className="text-center text-xs text-kumo-subtle">
          Don&apos;t have a Cloudflare account?{" "}
          <a className="font-medium text-kumo-default underline-offset-2 hover:underline" href="https://dash.cloudflare.com/sign-up" target="_blank" rel="noreferrer">
            Create one for free
          </a>
        </p>
      ) : null}
    </>
  );
}

function ConnectingCard({
  projectName,
  progress,
  error,
  onCancel,
}: {
  projectName: string;
  progress: ReturnType<typeof progressFor>;
  error: string;
  onCancel: () => void;
}) {
  return (
    <section className="overflow-hidden rounded-xl border border-kumo-line bg-kumo-base" aria-busy="true">
      <div className="flex flex-col gap-5 px-8 py-8">
        <LinkGraphic projectName={projectName} filled={progress.dots} />
        <div className="flex flex-col gap-2">
          <Text variant="heading" size="lg" as="h1">
            Connecting to Cloudflare…
          </Text>
          <Text variant="secondary">{progress.lead}</Text>
        </div>
      </div>
      <div className="flex flex-col gap-3.5 border-t border-kumo-line px-8 py-5">
        <p className="text-[11px] font-medium tracking-[0.06em] text-kumo-subtle uppercase">Progress</p>
        <ol className="flex flex-col gap-3.5">
          {progress.steps.map((step) => (
            <li key={step.title} className="flex items-start gap-3">
              <StepMark state={step.state} />
              <div className="min-w-0">
                <p className={`text-[13px] font-medium ${step.state === "wait" ? "text-kumo-inactive" : "text-kumo-default"}`}>{step.title}</p>
                {step.detail ? <p className="text-xs text-kumo-subtle">{step.detail}</p> : null}
              </div>
            </li>
          ))}
        </ol>
        <ErrorText>{error}</ErrorText>
      </div>
      <div className="flex flex-col gap-3.5 border-t border-kumo-line bg-kumo-recessed px-8 py-5">
        <div className="flex items-center justify-between gap-3 text-xs">
          <span className="font-medium text-kumo-default">Step {progress.step} of 4</span>
          <span className="text-kumo-subtle">{progress.percent}%</span>
        </div>
        <div
          className="h-1.5 overflow-hidden rounded-full bg-kumo-fill"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progress.percent}
          aria-valuetext={progress.live}
        >
          <div className="fp-connect-fill h-full rounded-full bg-kumo-brand" style={{ width: `${progress.percent}%` }} />
        </div>
        <div className="flex items-center justify-between gap-3">
          <p className="flex min-w-0 items-center gap-2 text-xs text-kumo-default" aria-live="polite">
            <span className="fp-connect-pulse size-1.5 shrink-0 rounded-full bg-kumo-brand" aria-hidden />
            <span className="truncate">{progress.live}</span>
          </p>
          <Button variant="secondary" onClick={onCancel}>
            Cancel
          </Button>
        </div>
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

function StepMark({ state }: { state: Step["state"] }) {
  if (state === "done") return <CheckCircleIcon className="mt-0.5 size-3.5 shrink-0 text-kumo-success" weight="fill" aria-hidden />;
  if (state === "active") return <CircleNotchIcon className="fp-connect-spin mt-0.5 size-3.5 shrink-0 text-kumo-brand" aria-hidden />;
  return <CircleDashedIcon className="mt-0.5 size-3.5 shrink-0 text-kumo-inactive" aria-hidden />;
}

function progressFor({
  opening,
  listing,
  saving,
  warming,
  adding,
  status,
  workers,
  picked,
  project,
}: {
  opening: boolean;
  listing: boolean;
  saving: boolean;
  warming: boolean;
  adding: boolean;
  status: ConnectStatus | null;
  workers: WorkerChoice[] | null;
  picked: string;
  project: string;
}) {
  if (saving || warming || adding) {
    const lead = adding
      ? "Keep this tab open. Adding this Worker as a project."
      : warming
        ? "Keep this tab open. Loading the project cache before the dashboard opens."
        : "Keep this tab open. Saving the Worker you picked.";
    const live = adding ? `Adding ${picked || "the Worker"} as a project…` : warming ? "Loading bindings, routes, and health…" : picked ? `Saving ${picked}…` : "Saving the Worker…";
    const detail = adding
      ? `Saving ${picked || "the Worker"} as a project.`
      : warming
        ? `Reading ${picked || "the Worker"} into the project cache.`
        : `Saving ${picked || "the Worker"} for ${project}.`;
    return {
      percent: adding ? 96 : warming ? 92 : 72,
      step: 4,
      dots: 5,
      lead,
      live,
      steps: [
        done("Authorization approved", "Read-only grant saved."),
        done("Account selected", accountDetail(status)),
        done("Workers listed", workerCount(workers)),
        active("Linking", detail),
      ],
    };
  }
  if (listing) {
    const hasAccount = Boolean(status?.accountId);
    return {
      percent: hasAccount ? 55 : 40,
      step: hasAccount ? 3 : 2,
      dots: hasAccount ? 3 : 2,
      lead: "Keep this tab open. Reading the account and its Workers.",
      live: hasAccount ? "Listing Workers…" : "Reading the account…",
      steps: [
        done("Authorization approved", "Read-only grant saved."),
        hasAccount ? done("Account selected", accountDetail(status)) : active("Account selected", "Reading the account on this grant."),
        hasAccount ? active("Listing Workers", "Asking Cloudflare for script names.") : wait("Listing Workers", ""),
        wait("Link", ""),
      ],
    };
  }
  return {
    percent: opening ? 15 : 8,
    step: 1,
    dots: 1,
    lead: "Keep this tab open. You are about to leave for Cloudflare.",
    live: "Opening Cloudflare…",
    steps: [
      active("Opening Cloudflare", "Sending you to approve read access."),
      wait("Account", ""),
      wait("Workers", ""),
      wait("Link", ""),
    ],
  };
}

function done(title: string, detail: string): Step {
  return { title, detail, state: "done" };
}

function active(title: string, detail: string): Step {
  return { title, detail, state: "active" };
}

function wait(title: string, detail: string): Step {
  return { title, detail, state: "wait" };
}

function accountDetail(status: ConnectStatus | null): string {
  return accountLabel(status) || "Account id was not returned.";
}

function workerCount(workers: WorkerChoice[] | null): string {
  if (!workers) return "Worker list not loaded.";
  if (workers.length === 0) return "This account returned no Workers.";
  const noun = workers.length === 1 ? "Worker" : "Workers";
  return `Found ${workers.length} ${noun}.${workers.length === 50 ? " The list may be incomplete." : ""}`;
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

function message(reason: unknown): string {
  const code = reason instanceof Error ? reason.message : "connection_status_failed";
  return errors[code] ?? code;
}

function isAbort(reason: unknown): boolean {
  return reason instanceof DOMException && reason.name === "AbortError";
}
