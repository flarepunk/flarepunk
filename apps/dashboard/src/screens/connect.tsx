import { Button } from "@cloudflare/kumo/components/button";
import { Text } from "@cloudflare/kumo/components/text";
import {
  CheckCircleIcon,
  CircleDashedIcon,
  CircleNotchIcon,
  CloudIcon,
  LightningIcon,
  LockIcon,
  MagnifyingGlassIcon,
  WarningIcon,
} from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { loadConfig, parseScopes, type DashboardConfig } from "../config.ts";
import { progressFor, type ConnectProgress, type ProgressState, type StepState } from "../connect-progress.ts";
import { beginSignIn, saveRuntimeUrl } from "../runtime-session.ts";
import { hasRuntime, runtimeOrigin } from "../service-apis/transport.ts";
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
import { McpEndpoint } from "./mcp-endpoint.tsx";
import { ErrorText } from "./page.tsx";

/** Shown instead of the sign-in button when /config.json has no public client: there is no other way in. */
export const UNCONFIGURED = "This Flarepunk install is not configured (oauthClientId missing)";

const errors: Record<string, string> = {
  no_runtime: "This browser has no backend yet. Connect Cloudflare to set one up.",
  invalid_scope: "Cloudflare rejected a requested scope. Add that scope on the OAuth client, then connect again.",
  oauth_failed: "Cloudflare did not complete the sign-in. Try again.",
  oauth_no_refresh: "The grant cannot be refreshed. Enable refresh grants on the OAuth client and connect again.",
  oauth_no_account: "Cloudflare did not return an account for this grant.",
  invalid_state: "That login expired. Connect again.",
  access_denied: "You did not approve access in Cloudflare. Connect again when you are ready.",
  not_owner: "That Cloudflare account is not the one this backend belongs to. Sign in with the account that set it up.",
  already_installed: "This backend is already installed. Sign in again to connect to it.",
  provisioner_not_configured: "First connect is not configured on this build. Set OAUTH_PUBLIC_CLIENT_ID and PROVISIONER_SEAL_KEY on the cloud Worker.",
  continuation_invalid: "That setup session expired. Connect again.",
  needs_confirmation: "Flarepunk stopped before changing anything. Confirm the resources it may reuse, then try again.",
  conflict: "A resource with that name exists and is not Flarepunk's. Nothing was changed.",
  runtime_unreachable: "Your backend did not answer. Check the URL, then try again.",
  runtime_url_invalid: "That does not look like a backend URL.",
  auth_exchange_failed: "Your backend could not finish the sign-in. Try again.",
  reconnect_required: "Your Cloudflare grant needs renewing. Sign in again.",
  stream_incomplete: "Setup stopped before it finished. Try again; it resumes where it left off.",
  rate_limited: "Too many login attempts. Wait a minute and try again.",
  not_connected: "Connect Cloudflare first.",
  worker_not_found: "That Worker is not in the granted account.",
  worker_list_failed: "Could not list Workers. The grant may be missing workers-scripts.metadata_read.",
  connection_status_failed: "Could not read your backend's status. Try again in a moment.",
  worker_clear_failed: "Could not disconnect that Worker.",
  name_taken: "A project with that name already exists in this organization.",
  worker_select_failed: "Could not save that Worker.",
  scan_failed: "Could not read that Worker. The grant may be missing workers-scripts.metadata_read.",
  live_failed: "Could not load live Worker details.",
};

/** The four resources first connect creates, in the user's own account. */
const created = [
  { title: "Worker flarepunk-runtime", detail: "Your backend: projects, settings, activity and the Cloudflare grant." },
  { title: "Worker flarepunk-mcp", detail: "MCP front door for AI agents. It forwards to the runtime." },
  { title: "D1 database flarepunk-data", detail: "Store of record for your projects, settings and activity." },
  { title: "KV namespace flarepunk-cache", detail: "Cache and screenshots, rebuildable from D1 and the Cloudflare API." },
];

/** The write scopes are the ones that would otherwise look alarming; each gets its reason. */
const scopeReasons = [
  { scope: "workers-scripts.edit", detail: "Deploy and update your backend." },
  { scope: "d1.write", detail: "Create and migrate flarepunk-data, and D1 edits you make." },
  { scope: "workers-kv-storage.write", detail: "Create flarepunk-cache, and KV edits you make." },
];

export type ConnectMode = "grant" | "bootstrap" | "assign" | "rebind";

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
  const [config, setConfig] = useState<DashboardConfig | null>(null);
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
  // Bumped when this browser starts pointing at a backend it was told about instead of signing in to install one.
  const [reload, setReload] = useState(0);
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
    const params = new URLSearchParams(window.location.search);
    const code = params.get("error");
    const rejected = params.get("scope");
    if (code === "invalid_scope" && rejected) {
      setError(`Cloudflare rejected the scope ${rejected}. Add it on the OAuth client, then connect again.`);
    } else if (code) setError(errors[code] ?? "Cloudflare login failed.");
    let stopped = false;
    const ac = new AbortController();
    void (async () => {
      // No backend yet: the sign-in card is the whole screen until /callback installs one. Nothing to ask.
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
        // No bearer in this tab is not a failure: the sign-in card below is the answer, and it says so.
        if (!(reason instanceof Error && reason.message === "reconnect_required")) setError(connectErrorMessage(reason));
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
  }, [reload]);

  useEffect(() => {
    let stopped = false;
    void loadConfig()
      .then((next) => {
        if (!stopped) setConfig(next);
      })
      .catch(() => {});
    return () => {
      stopped = true;
    };
  }, []);

  function startLogin() {
    if (!config?.oauthClientId) {
      setError(UNCONFIGURED);
      return;
    }
    setError("");
    setOpening(true);
    if (leaveTimer.current) window.clearTimeout(leaveTimer.current);
    leaveTimer.current = window.setTimeout(() => {
      leaveTimer.current = null;
      // The public client (PKCE, no secret) sends the browser to Cloudflare and comes back on /callback, which drives
      // the provisioner on first connect and the runtime's own exchange after that.
      void beginSignIn(config)
        .then((url) => window.location.assign(url))
        .catch(() => {
          setOpening(false);
          setError(connectErrorMessage(new Error("invalid_state")));
        });
    }, 450);
  }

  function cancel() {    if (opening) {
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
    if (!picked) return;    saveAbort.current?.abort();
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

  /**
   * A backend URL pasted on a browser that had none: the URL is stored (PasteBackend) and the connection is read again,
   * which now signs in to that backend instead of provisioning a second one.
   */
  function usePastedBackend(): void {
    setError("");
    setStatus(null);
    setReload((count) => count + 1);
  }

  const connected = status?.status === "connected";
  const busyLink = saving || warming || adding;
  const showConnected = mode !== "assign" && mode !== "rebind" && connected && Boolean(status?.scriptName) && !choosing && !listing && !busyLink && !opening;
  const showSelect = connected && !opening && !listing && !busyLink && !showConnected;
  const progress = progressFor(progressState());
  const outages = useConnectOutages();

  // This screen only signs in and lists Workers, which creates nothing, so its steps stop at the Worker list. The
  // first-connect and returning steps belong to /callback, which drives the provisioner or the runtime.
  function progressState(): ProgressState {
    if (busyLink) {
      return { flow: "grant", stage: "workers", detail: { account: accountDetail(status), workers: linkDetail() } };
    }
    if (listing) {
      const account = accountDetail(status);
      return {
        flow: "grant",
        stage: status?.accountId ? "workers" : "account",
        detail: { account, workers: linkDetail() },
      };
    }
    return {
      flow: "grant",
      stage: "authorize",
      detail: { authorize: opening ? "Sending you to Cloudflare." : "Approve access in Cloudflare." },
    };
  }

  function linkDetail(): string {
    const worker = picked || "the Worker";
    if (adding) return `Saving ${worker} as a project.`;
    if (warming) return `Reading ${worker} into the project cache.`;
    if (saving) return `Saving ${worker} for ${project}.`;
    return "Asking Cloudflare for script names.";
  }

  const lead = busyLink
    ? adding
      ? "Keep this tab open. Adding this Worker as a project."
      : warming
        ? "Keep this tab open. Loading the project cache before the dashboard opens."
        : "Keep this tab open. Saving the Worker you picked."
    : listing
      ? "Keep this tab open. Reading the account and its Workers."
      : "Keep this tab open. You are about to leave for Cloudflare.";

  return (
    <div className="mx-auto flex w-full max-w-[560px] flex-col items-stretch gap-4">
      <OutageBanner items={outages} />
      {opening || listing || busyLink ? (
        <ConnectProgressCard projectName={projectName} progress={progress} lead={lead} error={error} onCancel={cancel} />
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
      ) : config && !config.oauthClientId ? (
        <QuietCard title={UNCONFIGURED} detail="This dashboard signs in with the public OAuth client named in /config.json. Set oauthClientId there and reload the page." />
      ) : status.status === "pending" ? (
        <IdleCard
          projectName={projectName}
          title="Sign-in not finished"
          description="Cloudflare did not finish the grant. Connect again to continue. Nothing was stored yet."
          error={error}
          onConnect={startLogin}
        />
      ) : (
        <>
          <IdleCard
            projectName={projectName}
            title="Connect your Cloudflare account"
            headline="Your data stays in your Cloudflare account."
            description="On first connect, Flarepunk sets up a small backend in the account you choose: two Workers (flarepunk-runtime, flarepunk-mcp), a D1 database (flarepunk-data) and a KV namespace (flarepunk-cache). Your projects, settings and activity are stored there, not on Flarepunk servers. It's designed to run comfortably within Cloudflare's free tier, and you can delete it any time."
            error={error}
            onConnect={startLogin}
            scopes={config ? parseScopes(config.oauthScopes) : []}
            docsUrl={config?.docsUrl ?? ""}
            showDataNote
            showSignup
          />
          {/* A new browser does not have to install anything: the account may already run a backend. */}
          {hasRuntime() ? null : <PasteBackend onSaved={usePastedBackend} />}
        </>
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
  headline = "",
  description,
  error,
  onConnect,
  scopes = [],
  docsUrl = "",
  showDataNote = false,
  showSignup = false,
}: {
  projectName: string;
  title: string;
  headline?: string;
  description: string;
  error: string;
  onConnect: () => void;
  scopes?: string[];
  docsUrl?: string;
  showDataNote?: boolean;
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
            {headline ? <p className="text-sm font-medium text-kumo-default">{headline}</p> : null}
            <Text variant="secondary">{description}</Text>
          </div>
          <ErrorText>{error}</ErrorText>
        </div>
        {showDataNote ? <WhatWeCreate scopes={scopes} docsUrl={docsUrl} /> : null}
        <div className="flex flex-col gap-3.5 border-t border-kumo-line bg-kumo-recessed px-8 py-5">
          <Button variant="primary" className="w-full" icon={CloudIcon} onClick={onConnect}>
            Connect with Cloudflare
          </Button>
          <p className="flex items-center gap-1.5 text-xs text-kumo-subtle">
            <LockIcon className="size-3.5 shrink-0" aria-hidden />
            Revoke the grant in Cloudflare at any time. Deleting the backend from your account removes the data.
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

/** The disclosure behind the headline: what first connect creates, which scopes it needs, and the one disclosed hop. */
function WhatWeCreate({ scopes, docsUrl }: { scopes: string[]; docsUrl: string }) {
  return (
    <details className="border-t border-kumo-line px-8 py-5">
      <summary className="cursor-pointer text-[13px] font-medium text-kumo-default">What we create</summary>
      <div className="mt-3.5 flex flex-col gap-4">
        <div className="flex flex-col gap-3">
          {created.map((item) => (
            <div key={item.title} className="flex items-start gap-3">
              <CheckCircleIcon className="mt-0.5 size-3.5 shrink-0 text-kumo-brand" aria-hidden />
              <div className="min-w-0">
                <p className="text-[13px] font-medium text-kumo-default">{item.title}</p>
                <p className="text-xs text-kumo-subtle">{item.detail}</p>
              </div>
            </div>
          ))}
        </div>
        <div className="flex flex-col gap-2">
          <p className="text-[11px] font-medium tracking-[0.06em] text-kumo-subtle uppercase">Why these write scopes</p>
          {scopeReasons.map((item) => (
            <p key={item.scope} className="text-xs text-kumo-subtle">
              <span className="font-medium text-kumo-default">{item.scope}</span> — {item.detail}
            </p>
          ))}
        </div>
        {scopes.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            <p className="text-[11px] font-medium tracking-[0.06em] text-kumo-subtle uppercase">Scopes requested</p>
            <p className="break-words text-xs text-kumo-subtle">{scopes.join(" ")}</p>
          </div>
        ) : null}
        <p className="text-xs text-kumo-subtle">
          During first setup your Cloudflare token passes through Flarepunk&apos;s setup service once. It isn&apos;t stored or logged. After
          that the dashboard talks straight to your backend.
        </p>
        <a
          className="text-xs font-medium text-kumo-default underline-offset-2 hover:underline"
          href={docsUrl || "/privacy"}
          {...(docsUrl ? { target: "_blank", rel: "noreferrer" } : {})}
        >
          Read the privacy page
        </a>
      </div>
    </details>
  );
}

/** The progress card both the connect screen and /callback draw. */
export function ConnectProgressCard({
  projectName,
  progress,
  lead,
  title = "Connecting to Cloudflare…",
  error = "",
  onCancel,
}: {
  projectName: string;
  progress: ConnectProgress;
  lead: string;
  title?: string;
  error?: string;
  onCancel?: () => void;
}) {
  const current = progress.steps[progress.step - 1];
  const live = current?.detail || current?.title || "";
  const dots = Math.round((progress.percent / 100) * 5);
  return (
    <section className="overflow-hidden rounded-xl border border-kumo-line bg-kumo-base" aria-busy="true">
      <div className="flex flex-col gap-5 px-8 py-8">
        <LinkGraphic projectName={projectName} filled={dots} />
        <div className="flex flex-col gap-2">
          <Text variant="heading" size="lg" as="h1">
            {title}
          </Text>
          <Text variant="secondary">{lead}</Text>
        </div>
      </div>
      <div className="flex flex-col gap-3.5 border-t border-kumo-line px-8 py-5">
        <p className="text-[11px] font-medium tracking-[0.06em] text-kumo-subtle uppercase">Progress</p>
        <ol className="flex flex-col gap-3.5">
          {progress.steps.map((step) => (
            <li key={step.title} className="flex items-start gap-3">
              <StepMark state={step.state} />
              <div className="min-w-0">
                <p
                  className={`text-[13px] font-medium ${
                    step.state === "wait" ? "text-kumo-inactive" : step.state === "error" ? "text-kumo-danger" : "text-kumo-default"
                  }`}
                >
                  {step.title}
                </p>
                {step.detail ? <p className="text-xs text-kumo-subtle">{step.detail}</p> : null}
              </div>
            </li>
          ))}
        </ol>
        <ErrorText>{error}</ErrorText>
      </div>
      <div className="flex flex-col gap-3.5 border-t border-kumo-line bg-kumo-recessed px-8 py-5">
        <div className="flex items-center justify-between gap-3 text-xs">
          <span className="font-medium text-kumo-default">
            Step {progress.step} of {progress.total}
          </span>
          <span className="text-kumo-subtle">{progress.percent}%</span>
        </div>
        <div
          className="h-1.5 overflow-hidden rounded-full bg-kumo-fill"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progress.percent}
          aria-valuetext={live}
        >
          <div className="fp-connect-fill h-full rounded-full bg-kumo-brand" style={{ width: `${progress.percent}%` }} />
        </div>
        <div className="flex items-center justify-between gap-3">
          <p className="flex min-w-0 items-center gap-2 text-xs text-kumo-default" aria-live="polite">
            <span className="fp-connect-pulse size-1.5 shrink-0 rounded-full bg-kumo-brand" aria-hidden />
            <span className="truncate">{live}</span>
          </p>
          {onCancel ? (
            <Button variant="secondary" onClick={onCancel}>
              Cancel
            </Button>
          ) : null}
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

/**
 * The alternative to signing in on a browser that has no backend: paste the URL of the one this account already runs. The
 * URL is the only thing stored (`fp-runtime-url`), and the next connection read signs in to it.
 */
function PasteBackend({ onSaved }: { onSaved: () => void }) {
  const [value, setValue] = useState("");
  const [note, setNote] = useState("");
  function save(): void {
    try {
      saveRuntimeUrl(value);
      setNote("");
      onSaved();
    } catch {
      setNote("That is not a backend URL. Paste the https://…workers.dev address your backend was installed at.");
    }
  }
  return (
    <details className="rounded-xl border border-kumo-line bg-kumo-base px-6 py-4">
      <summary className="cursor-pointer text-[13px] font-medium text-kumo-default">Already have a backend?</summary>
      <form
        className="mt-3 flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <label className="sr-only" htmlFor="backend-url">
          Backend URL
        </label>
        <input
          id="backend-url"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder="https://flarepunk-runtime.<account>.workers.dev"
          autoComplete="off"
          spellCheck={false}
          className="h-9 rounded-md border border-kumo-line bg-kumo-control px-2.5 text-sm text-kumo-default outline-none placeholder:text-kumo-placeholder"
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-kumo-subtle">
            A new browser can point at the backend this account already runs instead of setting up a second one.
          </p>
          <Button variant="secondary" type="submit" disabled={!value.trim()}>
            Use this backend
          </Button>
        </div>
        <ErrorText>{note}</ErrorText>
      </form>
    </details>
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

function StepMark({ state }: { state: StepState }) {
  if (state === "done") return <CheckCircleIcon className="mt-0.5 size-3.5 shrink-0 text-kumo-success" weight="fill" aria-hidden />;
  if (state === "active") return <CircleNotchIcon className="fp-connect-spin mt-0.5 size-3.5 shrink-0 text-kumo-brand" aria-hidden />;
  if (state === "error") return <WarningIcon className="mt-0.5 size-3.5 shrink-0 text-kumo-danger" weight="fill" aria-hidden />;
  return <CircleDashedIcon className="mt-0.5 size-3.5 shrink-0 text-kumo-inactive" aria-hidden />;
}

function accountDetail(status: ConnectStatus | null): string {
  return accountLabel(status) || "Account id was not returned.";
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

/** Error codes from the connect, provisioner and runtime calls become the copy the screens show. */
export function connectErrorMessage(reason: unknown): string {
  const code = typeof reason === "string" ? reason : reason instanceof Error ? reason.message : "connection_status_failed";
  return errors[code] ?? code;
}

function isAbort(reason: unknown): boolean {
  return reason instanceof DOMException && reason.name === "AbortError";
}
