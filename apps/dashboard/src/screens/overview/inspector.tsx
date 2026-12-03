import {
  CaretLeftIcon,
  CaretRightIcon,
  ClockIcon,
  CodeIcon,
  GitCommitIcon,
  GlobeIcon,
  LightningIcon,
  UserIcon,
  LockSimpleIcon,
  QueueIcon,
  EnvelopeSimpleIcon,
  PlugsConnectedIcon,
  BroadcastIcon,
  MagnifyingGlassIcon,
  TableIcon,
  ImagesSquareIcon,
  FolderOpenIcon,
  FileCodeIcon,
  XIcon,
} from "@phosphor-icons/react";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import {
  connectLatestBuild,
  connectWorkerConfig,
  connectWorkerMetrics,
  connectWorkerVars,
  type LatestBuild,
  type WorkerConfigWrite,
  type WorkerMetrics,
} from "../../connect-api.ts";
import { WorkerLogs } from "./worker-logs.tsx";
import type { RepoLink } from "../code/model.ts";
import { describeCron } from "./cron.ts";
import type { Fact, Resource, Route, Worker, WorkerSettings } from "./model.ts";
import { KindIcon, Skeleton, StatusDot } from "./parts.tsx";
import type { CanvasSelection, SelectionView } from "./selection.ts";
import { ConfirmDialog, CpuModal, CronModal, KebabMenu, RateLimitModal, RuntimeModal, SecretModal, VariableModal } from "./worker-config-modals.tsx";
import { AppLink } from "../../shell/link.tsx";
import { WranglerModal } from "../start/wrangler-modal.tsx";
import { snippetType, wranglerSnippet } from "../start/wrangler-snippet.ts";
import { GenericPane } from "./service-panes/generic.tsx";
import { HostPane, hostnameOf, isWorkersDev, zoneWarnings, type HostPaneContext, type HostTab } from "./service-panes/host.tsx";
import { servicePaneFor } from "./service-panes/registry.tsx";
import { cloudflareDashUrl } from "./dash-url.ts";
import { IdRow, NameRow, type PaneHeader, type ResourceTab, type ServicePaneProps } from "./service-panes/shared.tsx";

const SelectionContext = createContext<{
  selection: CanvasSelection | null;
  select: (next: CanvasSelection) => void;
} | null>(null);

export function InspectorProvider({
  selection,
  select,
  children,
}: {
  selection: CanvasSelection | null;
  select: (next: CanvasSelection) => void;
  children: ReactNode;
}) {
  return <SelectionContext.Provider value={{ selection, select }}>{children}</SelectionContext.Provider>;
}

export function useInspectorSelection() {
  return useContext(SelectionContext);
}

export type { HostPaneContext, HostTab };

export type WorkerPaneContext = {
  worker: Worker;
  routes: Route[];
  facts: Fact[];
  source?: string | null;
  repo?: RepoLink | null;
  openUrl: string;
  freeTierEligible: boolean;
  isPrimary: boolean;
  cloudOrigin: string;
  onRefresh?: () => void;
};

export function Inspector({
  view,
  onClose,
  workerPane,
  servicePane,
  hostPane,
}: {
  view: SelectionView;
  onClose: () => void;
  workerPane?: WorkerPaneContext | null;
  servicePane?: ServicePaneProps | null;
  hostPane?: HostPaneContext | null;
}) {
  const workerMode = view.icon === "worker";
  const routeMode = view.icon === "route";
  const tallPane =
    workerMode ||
    routeMode ||
    view.icon === "d1" ||
    view.icon === "kv" ||
    view.icon === "images" ||
    view.icon === "queue" ||
    view.icon === "object" ||
    view.icon === "workflow" ||
    view.icon === "r2" ||
    view.icon === "browser" ||
    view.icon === "email" ||
    view.icon === "ai" ||
    view.icon === "vector" ||
    view.icon === "hyperdrive";
  const [tab, setTab] = useState<WorkerTab>("overview");
  const [hostTab, setHostTab] = useState<HostTab>("overview");
  const [resourceTab, setResourceTab] = useState<ResourceTab>("overview");
  // Panes that can only judge health after a fetch (Email Sending) report it up here.
  const [paneHeader, setPaneHeader] = useState<PaneHeader | null>(null);
  useEffect(() => {
    setTab("overview");
    setHostTab("overview");
    setResourceTab("overview");
    setPaneHeader(null);
  }, [view.title]);
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      if (event.defaultPrevented) return;
      if (document.querySelector("[role='dialog']")) return;
      onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <section
      aria-label={`${view.title} inspector`}
      className={`flex shrink-0 flex-col overflow-hidden border-t border-hyper-ring bg-hyper-sidebar shadow-[0_-12px_40px_#000000B3] ${tallPane ? "h-[452px]" : "h-[calc(51.5px+264px+1px)]"}`}
    >
      {workerMode ? (
        <WorkerHeader view={view} worker={workerPane?.worker ?? null} tab={tab} onTab={setTab} onClose={onClose} />
      ) : routeMode ? (
        <HostHeader view={view} pane={hostPane ?? null} tab={hostTab} onTab={setHostTab} onClose={onClose} />
      ) : (
        <ResourceHeader
          view={view}
          paneHeader={paneHeader}
          onClose={onClose}
          tab={resourceTab}
          onTab={setResourceTab}
          exploreHref={exploreHrefFor(view.icon, servicePane?.resource.resourceId)}
          exploreLabel={view.icon === "kv" ? "Browse keys" : view.icon === "vector" ? "Browse vectors" : view.icon === "images" ? "Explore Images" : view.icon === "r2" ? "Browse objects" : "Explore data"}
          exploreIcon={view.icon === "kv" || view.icon === "vector" ? "search" : view.icon === "images" ? "images" : view.icon === "r2" ? "folder" : "table"}
          exploreStub={view.icon === "images"}
        />
      )}
      <div className={`shrink-0 overflow-hidden ${tallPane ? "h-[400px]" : "h-[264px]"}`}>
        {workerMode ? (
          <WorkerBody tab={tab} pane={workerPane ?? null} />
        ) : routeMode && hostPane ? (
          <HostPane pane={hostPane} tab={hostTab} />
        ) : (
          <ServiceBody view={view} pane={servicePane ?? null} tab={resourceTab} onHeader={setPaneHeader} />
        )}
      </div>
    </section>
  );
}

function ServiceBody({
  view,
  pane,
  tab,
  onHeader,
}: {
  view: SelectionView;
  pane: ServicePaneProps | null;
  tab: ResourceTab;
  onHeader?: (next: PaneHeader | null) => void;
}) {
  if (pane) {
    const Pane = servicePaneFor(pane.resource.kind);
    return <Pane {...pane} tab={tab} onHeader={onHeader} />;
  }
  return (
    <GenericPane
      view={view}
      resource={fallbackResource(view)}
      workers={[]}
      cloudOrigin=""
      preview={false}
      productionTarget={null}
    />
  );
}

function fallbackResource(view: SelectionView): Resource {
  return {
    name: view.title,
    summary: view.subtitle,
    kind: "generic",
    detail: view.subtitle,
  };
}

function exploreHrefFor(icon: SelectionView["icon"], resourceId: string | null | undefined): string | null {
  if (!resourceId) return null;
  if (icon === "d1") return `/databases/d1/${encodeURIComponent(resourceId)}`;
  if (icon === "kv") return `/databases/kv/${encodeURIComponent(resourceId)}`;
  if (icon === "r2") return `/storage/r2/${encodeURIComponent(resourceId)}`;
  if (icon === "vector") return `/databases/vectorize/${encodeURIComponent(resourceId)}`;
  return null;
}

function ResourceHeader({
  view,
  paneHeader,
  onClose,
  exploreHref,
  exploreLabel,
  exploreIcon,
  exploreStub,
  tab,
  onTab,
}: {
  view: SelectionView;
  paneHeader?: PaneHeader | null;
  onClose: () => void;
  tab: ResourceTab;
  onTab: (tab: ResourceTab) => void;
  exploreHref?: string | null;
  exploreLabel?: string;
  exploreIcon?: "table" | "search" | "images" | "folder";
  exploreStub?: boolean;
}) {
  const statusTone = paneHeader?.healthTone ?? (view.health && view.health !== "ok" ? (view.health === "error" ? "danger" : "warning") : "ok");
  const statusLabel =
    paneHeader?.healthTone != null
      ? (paneHeader.healthLabel ?? "")
      : view.health === "error"
        ? "Errors"
        : view.health === "stale"
          ? "Older errors"
          : view.health === "unknown"
            ? "Unknown"
            : "Healthy";
  const explore = exploreHref || exploreStub ? (
    <>
      {exploreHref && !exploreStub ? (
        <AppLink href={exploreHref} className="fp-btn fp-btn-secondary h-[30px] px-2.5 text-[12px] font-medium no-underline">
          <ExploreIcon icon={exploreIcon} />
          {exploreLabel ?? "Explore data"}
        </AppLink>
      ) : (
        <button type="button" className="fp-btn fp-btn-secondary h-[30px] px-2.5 text-[12px] font-medium">
          <ExploreIcon icon={exploreIcon} />
          {exploreLabel ?? "Explore data"}
        </button>
      )}
      <span className="h-5 w-px bg-hyper-line" />
    </>
  ) : null;
  return (
    <header className="flex h-[51.5px] shrink-0 items-end gap-4 overflow-hidden border-b border-hyper-line px-5 pt-2">
      <div className="flex items-center gap-3 pb-2">
        <InspectorIcon view={view} />
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="flex items-center gap-2">
            <span className="truncate text-[16px] font-semibold leading-none text-hyper-ink">{view.title}</span>
            {view.sharedCount > 1 ? (
              <span className="bg-hyper-tint px-1.5 py-px text-[10px] font-medium text-hyper-subtle">Shared · {view.sharedCount}</span>
            ) : null}
          </span>
          <span className="flex items-center gap-1.5 text-[12px] leading-none text-hyper-subtle">
            <span className="truncate">{paneHeader?.subtitle ?? view.subtitle}</span>
            {statusTone === "danger" ? (
              <>
                <StatusDot className="bg-hyper-danger" />
                <span className="shrink-0 whitespace-nowrap text-hyper-danger">{statusLabel}</span>
              </>
            ) : statusTone === "warning" ? (
              <>
                <StatusDot className="bg-hyper-warning" />
                <span className="shrink-0 whitespace-nowrap text-hyper-warning">{statusLabel}</span>
              </>
            ) : (
              <>
                <StatusDot className="bg-hyper-success" />
                {view.icon === "images" ? null : <span className="shrink-0 whitespace-nowrap text-hyper-success">{statusLabel}</span>}
              </>
            )}
          </span>
        </div>
      </div>
      <nav aria-label="Inspector tabs" className="flex h-full min-w-0 flex-1 items-end gap-5 px-2">
        <Tab label="Overview" current={tab === "overview"} onClick={tab === "overview" && view.icon !== "browser" ? undefined : () => onTab("overview")} />
        {view.icon === "browser" ? <Tab label="Runs" current={tab === "runs"} onClick={() => onTab("runs")} /> : null}
        {view.icon === "object" ? <Tab label="Objects" current={tab === "objects"} onClick={() => onTab("objects")} /> : null}
      </nav>
      <div className="flex shrink-0 items-center gap-2 pb-2">
        {explore}
        <button type="button" className="fp-btn fp-btn-secondary h-[30px] px-2" aria-label="Close inspector" onClick={onClose}>
          <XIcon size={14} />
        </button>
      </div>
    </header>
  );
}

function ExploreIcon({ icon }: { icon?: "table" | "search" | "images" | "folder" }) {
  if (icon === "search") return <MagnifyingGlassIcon size={13} />;
  if (icon === "images") return <ImagesSquareIcon size={13} />;
  if (icon === "folder") return <FolderOpenIcon size={13} />;
  return <TableIcon size={13} />;
}

type WorkerTab = "overview" | "logs";

function WorkerHeader({
  view,
  worker,
  tab,
  onTab,
  onClose,
}: {
  view: SelectionView;
  worker: Worker | null;
  tab: WorkerTab;
  onTab: (tab: WorkerTab) => void;
  onClose: () => void;
}) {
  const [showConfig, setShowConfig] = useState(false);
  const snippetRows = (worker?.resources ?? [])
    .filter((row) => row.variable && row.bindingType && snippetType(row.bindingType))
    .map((row) => ({
      type: row.bindingType ?? "",
      name: row.resourceName || row.resourceId || "",
      binding: row.variable ?? "",
      resourceId: row.resourceId || row.resourceName || "",
    }));
  return (
    <header className="flex h-[52px] shrink-0 items-end gap-4 overflow-hidden border-b border-hyper-line px-5 pt-2">
      <div className="flex min-w-0 items-center gap-3 pb-2">
        <InspectorIcon view={view} />
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate text-[16px] font-semibold leading-none text-hyper-ink">{view.title}</span>
          <span className="truncate text-[11px] leading-none text-hyper-subtle">{view.subtitle}</span>
        </div>
      </div>
      <nav aria-label="Inspector tabs" className="flex h-full min-w-0 flex-1 items-end gap-5 px-2">
        <Tab label="Overview" current={tab === "overview"} onClick={() => onTab("overview")} />
        <Tab label="Logs" current={tab === "logs"} onClick={() => onTab("logs")} />
      </nav>
      <div className="flex shrink-0 items-center gap-2 pb-2">
        {worker && snippetRows.length > 0 ? (
          <button type="button" className="fp-btn fp-btn-ghost h-[30px] px-2.5 text-[12px] font-medium" onClick={() => setShowConfig(true)}>
            <FileCodeIcon size={13} />
            Wrangler config
          </button>
        ) : null}
        <button type="button" className="fp-btn fp-btn-secondary h-[30px] px-2" aria-label="Close inspector" onClick={onClose}>
          <XIcon size={14} />
        </button>
      </div>
      {showConfig && worker ? (
        <WranglerModal
          scriptName={worker.script}
          snippet={wranglerSnippet({ scriptName: worker.script, compatibilityDate: worker.settings?.compatibilityDate || "2025-09-01", resources: snippetRows })}
          count={snippetRows.length}
          warn={false}
          primaryLabel="Done"
          onPrimary={() => setShowConfig(false)}
          onClose={() => setShowConfig(false)}
        />
      ) : null}
    </header>
  );
}

function HostHeader({
  view,
  pane,
  tab,
  onTab,
  onClose,
}: {
  view: SelectionView;
  pane: HostPaneContext | null;
  tab: HostTab;
  onTab: (tab: HostTab) => void;
  onClose: () => void;
}) {
  const route = pane?.route;
  const host = route ? hostnameOf(route) : view.title;
  const workersDev = route ? isWorkersDev(route) : false;
  const warnings = route ? zoneWarnings(route) : [];
  const zoneName = route?.zoneName?.trim() || host;
  const zoneStatus = route?.zone && route.zone !== "Unavailable" ? route.zone : "";
  return (
    <header className="flex h-[51.5px] shrink-0 items-end gap-4 overflow-hidden border-b border-hyper-line px-5 pt-2">
      <div className="flex min-w-0 items-center gap-3 pb-2">
        <InspectorIcon view={view} />
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate font-mono text-[16px] font-semibold leading-none text-hyper-ink">{workersDev ? host : zoneName}</span>
            <span className="bg-hyper-tint px-1.5 py-px text-[10px] font-medium lowercase text-hyper-subtle">{workersDev ? "workers.dev" : "zone"}</span>
          </span>
          <span className="flex min-w-0 items-center gap-1.5 text-[12px] leading-none text-hyper-subtle">
            {workersDev ? (
              <>
                <StatusDot className="bg-hyper-muted" />
                <span>Cloudflare-managed · no zone</span>
              </>
            ) : warnings.length > 0 ? (
              <>
                <StatusDot className="bg-hyper-warning" />
                <span className="text-hyper-warning">
                  {zoneStatus ? `${zoneStatus} · ` : ""}
                  {warnings.length} warning{warnings.length === 1 ? "" : "s"}
                </span>
              </>
            ) : (
              <>
                <StatusDot className="bg-hyper-success" />
                <span className="text-hyper-success">{zoneStatus ? `${zoneStatus} · ` : ""}Healthy</span>
              </>
            )}
          </span>
        </div>
      </div>
      <nav aria-label="Inspector tabs" className="flex h-full min-w-0 flex-1 items-end gap-5 px-2">
        <Tab label="Overview" current={tab === "overview"} onClick={() => onTab("overview")} />
        <Tab label="Redirects" current={tab === "redirects"} onClick={() => onTab("redirects")} />
        <Tab label="Rules" current={tab === "rules"} onClick={() => onTab("rules")} />
      </nav>
      <div className="flex shrink-0 items-center gap-2 pb-2">
        <button type="button" className="fp-btn fp-btn-secondary h-[30px] px-2" aria-label="Close inspector" onClick={onClose}>
          <XIcon size={14} />
        </button>
      </div>
    </header>
  );
}

function InspectorIcon({ view }: { view: SelectionView }) {
  if (view.icon === "worker") {
    return (
      <span className="flex size-9 shrink-0 items-center justify-center bg-kumo-brand/15 text-kumo-brand">
        <CodeIcon size={18} />
      </span>
    );
  }
  if (view.icon === "route") {
    return (
      <span className="flex size-8 shrink-0 items-center justify-center bg-hyper-tint text-hyper-subtle">
        <GlobeIcon size={16} />
      </span>
    );
  }
  return <KindIcon kind={view.icon} size={18} />;
}

function Tab({ label, current = false, onClick }: { label: string; current?: boolean; onClick?: () => void }) {
  const className = `flex h-full items-end border-b-2 pb-2 text-[13px] leading-none ${current ? "border-hyper-primary font-semibold text-hyper-ink" : "border-transparent font-medium text-hyper-subtle"}`;

  if (!onClick) {
    return <span className={className}>{label}</span>;
  }
  return (
    <button type="button" className={className} aria-current={current ? "page" : undefined} onClick={onClick}>
      {label}
    </button>
  );
}

function WorkerBody({ tab, pane }: { tab: WorkerTab; pane: WorkerPaneContext | null }) {
  if (tab === "logs") {
    return (
      <WorkerLogs
        cloudOrigin={pane?.cloudOrigin ?? ""}
        script={pane?.worker?.script ?? ""}
        logsEnabled={pane?.worker?.settings?.observabilityLogs ?? null}
      />
    );
  }
  return <WorkerOverview pane={pane} />;
}

type ConfigModal =
  | { kind: "variable"; name: string; value: string }
  | { kind: "secret"; name: string }
  | { kind: "cron"; expression: string }
  | { kind: "ratelimit" }
  | { kind: "cpu" }
  | { kind: "runtime" };

type ConfirmDelete =
  | { kind: "variable"; name: string }
  | { kind: "secret"; name: string }
  | { kind: "ratelimit" };

type WorkerOverlay = {
  vars?: { name: string; value: string }[];
  secretItems?: { name: string }[];
  crons?: string[];
  settings?: Partial<WorkerSettings>;
};

function WorkerOverview({ pane }: { pane: WorkerPaneContext | null }) {
  const worker = pane?.worker;
  const script = worker?.script ?? "";
  const [overlay, setOverlay] = useState<WorkerOverlay>({});
  const [modal, setModal] = useState<ConfigModal | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [toggleBusy, setToggleBusy] = useState("");
  const [cronIndex, setCronIndex] = useState(0);
  const [confirm, setConfirm] = useState<ConfirmDelete | null>(null);
  useEffect(() => {
    setOverlay({});
    setModal(null);
    setConfirm(null);
    setNotice("");
    setBusy(false);
    setToggleBusy("");
    setCronIndex(0);
  }, [script]);
  const vars = overlay.vars ?? worker?.vars ?? [];
  const secrets = overlay.secretItems ?? worker?.secretItems ?? [];
  const crons = overlay.crons ?? worker?.crons ?? [];
  const cron = crons[Math.min(cronIndex, Math.max(0, crons.length - 1))];
  const settings = { ...worker?.settings, ...overlay.settings };
  const hits = workerHits(worker, pane?.routes ?? [], pane?.openUrl ?? "");
  const triggers = workerTriggers(worker, hits.length);
  const canEdit = Boolean(pane?.cloudOrigin && script);

  async function save(write: WorkerConfigWrite, next: WorkerOverlay) {
    if (!pane?.cloudOrigin) return;
    setBusy(true);
    setNotice("");
    try {
      await connectWorkerConfig(pane.cloudOrigin, write);
      setOverlay((current) => ({ ...current, ...next, settings: { ...current.settings, ...next.settings } }));
      setModal(null);
      setConfirm(null);
      pane.onRefresh?.();
    } catch (error) {
      setNotice(configError(error));
    } finally {
      setBusy(false);
    }
  }

  async function toggle(op: "logs" | "placement", enabled: boolean) {
    if (!pane?.cloudOrigin || !script || toggleBusy) return;
    const key = op === "logs" ? "observabilityLogs" : "smartPlacement";
    const previous = overlay;
    setToggleBusy(op);
    setOverlay((current) => ({ ...current, settings: { ...current.settings, [key]: enabled } }));
    try {
      await connectWorkerConfig(pane.cloudOrigin, { script, op, enabled });
      pane.onRefresh?.();
    } catch (error) {
      setOverlay(previous);
      setNotice(configError(error));
    } finally {
      setToggleBusy("");
    }
  }

  async function openVariable(name: string) {
    if (!pane?.cloudOrigin || !script) return;
    if (!name) {
      setModal({ kind: "variable", name: "", value: "" });
      return;
    }
    setNotice("");
    try {
      const rows = await connectWorkerVars(pane.cloudOrigin, script);
      setOverlay((current) => ({ ...current, vars: rows }));
      setModal({ kind: "variable", name, value: rows.find((row) => row.name === name)?.value ?? "" });
    } catch (error) {
      setModal({ kind: "variable", name, value: vars.find((row) => row.name === name)?.value ?? "" });
      setNotice(configError(error));
    }
  }

  return (
    <div className="grid h-full grid-cols-1 divide-y divide-hyper-line overflow-x-auto overflow-y-hidden lg:grid-cols-[20.5rem_minmax(18rem,1fr)_21.25rem_18.75rem] lg:divide-x lg:divide-y-0">
      <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
        <ul className="flex shrink-0 flex-col">
          <NameRow value={script} href={script ? cloudflareDashUrl("worker", script) : null} />
          <IdRow value={script} />
        </ul>
        <LastBuild cloudOrigin={pane?.cloudOrigin ?? ""} script={script} />
      </div>
      <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
        <Last24Hours cloudOrigin={pane?.cloudOrigin ?? ""} script={script} freeTierEligible={pane?.freeTierEligible ?? false} />
      </div>
      <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
        <SectionHead
          title={`Variables · ${vars.length || worker?.variables || 0}`}
          aside={
            <button type="button" className="text-[12px] font-medium text-hyper-primary" disabled={!canEdit} onClick={() => void openVariable("")}>
              Add
            </button>
          }
        />
        <ul className="flex min-h-0 shrink-0 flex-col">
          {vars.length === 0 ? (
            <li className="text-[12px] text-hyper-subtle">No variables on this Worker.</li>
          ) : (
            vars.map((item) => (
              <li key={item.name} className="flex items-center gap-1">
                <button type="button" className="flex min-w-0 flex-1 items-center justify-between gap-3 py-1.5 text-left" disabled={!canEdit} onClick={() => void openVariable(item.name)}>
                  <span className="truncate font-mono text-[11px] text-hyper-info">{item.name}</span>
                  {item.value ? <span className="truncate font-mono text-[11px] text-hyper-ink">{item.value}</span> : null}
                </button>
                {canEdit ? <KebabMenu label={`Actions for ${item.name}`} onDelete={() => setConfirm({ kind: "variable", name: item.name })} /> : null}
              </li>
            ))
          )}
        </ul>
        <SectionHead
          title={`Secrets · ${secrets.length || worker?.secrets || 0}`}
          aside={
            <button type="button" className="text-[12px] font-medium text-hyper-primary" disabled={!canEdit} onClick={() => setModal({ kind: "secret", name: "" })}>
              Add
            </button>
          }
        />
        <ul className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {secrets.length === 0 ? (
            <li className="text-[12px] text-hyper-subtle">No secrets on this Worker.</li>
          ) : (
            secrets.map((item) => (
              <li key={item.name} className="flex items-center gap-1">
                <button type="button" className="flex min-w-0 flex-1 items-center justify-between gap-3 py-1.5 text-left" disabled={!canEdit} onClick={() => setModal({ kind: "secret", name: item.name })}>
                  <span className="flex min-w-0 items-center gap-1.5">
                    <LockSimpleIcon size={12} className="shrink-0 text-hyper-subtle" />
                    <span className="truncate font-mono text-[11px] text-hyper-ink">{item.name}</span>
                  </span>
                  <span className="shrink-0 text-[11px] text-hyper-muted">Set · hidden</span>
                </button>
                {canEdit ? <KebabMenu label={`Actions for ${item.name}`} onDelete={() => setConfirm({ kind: "secret", name: item.name })} /> : null}
              </li>
            ))
          )}
        </ul>
      </div>
      <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
        <SectionHead title={triggers.length <= 1 ? "Handlers" : `Handlers · ${triggers.length}`} />
        <ul className="flex shrink-0 flex-col">
          {triggers.map((item) => (
            <li key={`${item.kind}-${item.value}`} className="flex items-center gap-2 py-1">
              <span className="shrink-0 text-hyper-subtle">{item.icon}</span>
              <span className="text-[12px] font-medium text-hyper-ink">{item.kind}</span>
              <span className="truncate font-mono text-[11px] text-hyper-success">{item.value}</span>
              <span className="ml-auto shrink-0 text-[11px] text-hyper-subtle">{item.detail}</span>
            </li>
          ))}
        </ul>
        <SectionHead
          title={crons.length <= 1 ? "Cron" : `Cron · ${crons.length}`}
          aside={
            <span className="flex items-center gap-2">
              {crons.length > 1 ? (
                <span className="flex items-center gap-0.5">
                  <button
                    type="button"
                    className="flex size-5 items-center justify-center text-hyper-subtle"
                    aria-label="Previous cron"
                    onClick={() => setCronIndex((index) => (index - 1 + crons.length) % crons.length)}
                  >
                    <CaretLeftIcon size={12} />
                  </button>
                  <span className="min-w-[2rem] text-center text-[11px] tabular-nums text-hyper-subtle">
                    {Math.min(cronIndex, crons.length - 1) + 1}/{crons.length}
                  </span>
                  <button
                    type="button"
                    className="flex size-5 items-center justify-center text-hyper-subtle"
                    aria-label="Next cron"
                    onClick={() => setCronIndex((index) => (index + 1) % crons.length)}
                  >
                    <CaretRightIcon size={12} />
                  </button>
                </span>
              ) : null}
              <button type="button" className="text-[12px] font-medium text-hyper-primary" disabled={!canEdit} onClick={() => setModal({ kind: "cron", expression: "" })}>
                Add
              </button>
            </span>
          }
        />
        <div className="flex shrink-0 flex-col">
          {crons.length === 0 || !cron ? (
            <p className="text-[12px] text-hyper-subtle">No cron triggers on this Worker.</p>
          ) : (
            <button type="button" className="flex w-full items-start gap-2 py-1 text-left" disabled={!canEdit} onClick={() => setModal({ kind: "cron", expression: cron })}>
              <span className="shrink-0 text-hyper-subtle">
                <ClockIcon size={13} />
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="truncate font-mono text-[11px] text-hyper-success" title={cron}>
                  {cron}
                </span>
                <span className="truncate text-[11px] text-hyper-subtle" title={describeCron(cron)}>
                  {describeCron(cron)}
                </span>
              </span>
            </button>
          )}
        </div>
        <SectionHead title="Settings" />
        {notice && !modal ? <p className="text-[11px] text-hyper-danger">{notice}</p> : null}
        <ul className="flex min-h-0 flex-1 flex-col">
          <SettingRow
            label="Logs"
            toggle={settings.observabilityLogs === true}
            toggleBusy={toggleBusy === "logs"}
            onToggle={canEdit ? (enabled) => void toggle("logs", enabled) : undefined}
          />
          <SettingRow
            label="Rate limit"
            {...((settings.rateLimits?.length ?? 0) > 0 ? rateLimitSetting(settings.rateLimits) : {})}
            onEdit={canEdit && (settings.rateLimits?.length ?? 0) > 0 ? () => setModal({ kind: "ratelimit" }) : undefined}
            trailing={
              !canEdit ? null : (settings.rateLimits?.length ?? 0) > 0 ? (
                <KebabMenu label="Rate limit actions" onDelete={() => setConfirm({ kind: "ratelimit" })} />
              ) : (
                <button type="button" className="text-[12px] font-medium text-hyper-primary" onClick={() => setModal({ kind: "ratelimit" })}>
                  Add
                </button>
              )
            }
          />
          <SettingRow
            label="CPU max time"
            value={settings.cpuMs != null ? `${settings.cpuMs} ms` : "—"}
            onEdit={canEdit ? () => setModal({ kind: "cpu" }) : undefined}
          />
          <SettingRow
            label="Runtime"
            value={runtimeSetting(settings.compatibilityDate, settings.nodejsCompat)}
            onEdit={canEdit ? () => setModal({ kind: "runtime" }) : undefined}
          />
          <SettingRow
            label="Smart Placement"
            toggle={settings.smartPlacement === true}
            toggleBusy={toggleBusy === "placement"}
            onToggle={canEdit ? (enabled) => void toggle("placement", enabled) : undefined}
          />
        </ul>
      </div>
      {modal?.kind === "variable" ? (
        <VariableModal
          key={`variable-${modal.name}`}
          name={modal.name}
          value={modal.value}
          busy={busy}
          notice={notice}
          onClose={() => setModal(null)}
          onSubmit={(name, value) => {
            const next = modal.name ? vars.map((row) => (row.name === modal.name ? { name, value } : row)) : [...vars, { name, value }];
            void save({ script, op: "variable.put", name, value }, { vars: next });
          }}
        />
      ) : null}
      {modal?.kind === "secret" ? (
        <SecretModal
          key={`secret-${modal.name}`}
          name={modal.name}
          busy={busy}
          notice={notice}
          onClose={() => setModal(null)}
          onSubmit={(name, value) => {
            const next = secrets.some((row) => row.name === name) ? secrets : [...secrets, { name }];
            void save({ script, op: "secret.put", name, value }, { secretItems: next });
          }}
        />
      ) : null}
      {modal?.kind === "cron" ? (
        <CronModal
          key={`cron-${modal.expression}`}
          expression={modal.expression}
          busy={busy}
          notice={notice}
          onClose={() => setModal(null)}
          onSubmit={(expression) => {
            const next = modal.expression ? crons.map((row) => (row === modal.expression ? expression : row)) : [...crons, expression];
            void save({ script, op: "cron.set", crons: next }, { crons: next });
          }}
          onDelete={modal.expression ? () => void save({ script, op: "cron.set", crons: crons.filter((row) => row !== modal.expression) }, { crons: crons.filter((row) => row !== modal.expression) }) : undefined}
        />
      ) : null}
      {modal?.kind === "ratelimit" ? (
        <RateLimitModal
          limits={settings.rateLimits ?? []}
          busy={busy}
          notice={notice}
          onClose={() => setModal(null)}
          onSubmit={(limits) =>
            void save(
              { script, op: "ratelimit.set", limits },
              { settings: { rateLimits: limits.map((row) => ({ name: row.name, namespaceId: row.namespaceId ?? "", limit: row.limit, period: row.period })) } },
            )
          }
        />
      ) : null}
      {modal?.kind === "cpu" ? (
        <CpuModal
          cpuMs={settings.cpuMs ?? null}
          freeTier={pane?.freeTierEligible ?? false}
          busy={busy}
          notice={notice}
          onClose={() => setModal(null)}
          onSubmit={(cpuMs) => void save({ script, op: "cpu", cpuMs }, { settings: { cpuMs } })}
        />
      ) : null}
      {modal?.kind === "runtime" ? (
        <RuntimeModal
          date={settings.compatibilityDate ?? null}
          nodejs={settings.nodejsCompat === true}
          busy={busy}
          notice={notice}
          onClose={() => setModal(null)}
          onSubmit={(date, nodejs) => {
            void (async () => {
              if (!pane?.cloudOrigin) return;
              setBusy(true);
              setNotice("");
              try {
                if (date !== (settings.compatibilityDate ?? "")) await connectWorkerConfig(pane.cloudOrigin, { script, op: "compat", date });
                if (nodejs !== (settings.nodejsCompat === true)) await connectWorkerConfig(pane.cloudOrigin, { script, op: "nodejs", enabled: nodejs });
                setOverlay((current) => ({ ...current, settings: { ...current.settings, compatibilityDate: date, nodejsCompat: nodejs } }));
                setModal(null);
                pane.onRefresh?.();
              } catch (error) {
                setNotice(configError(error));
              } finally {
                setBusy(false);
              }
            })();
          }}
        />
      ) : null}
      {confirm ? (
        <ConfirmDialog
          title={confirm.kind === "ratelimit" ? "Delete rate limit?" : `Delete ${confirm.name}?`}
          subtitle={
            confirm.kind === "variable"
              ? "This removes the variable from this Worker."
              : confirm.kind === "secret"
                ? "This removes the secret from this Worker."
                : "This removes rate limiting from this Worker."
          }
          busy={busy}
          notice={notice}
          onClose={() => setConfirm(null)}
          onConfirm={() => {
            if (confirm.kind === "variable") {
              void save({ script, op: "variable.delete", name: confirm.name }, { vars: vars.filter((row) => row.name !== confirm.name) });
              return;
            }
            if (confirm.kind === "secret") {
              void save({ script, op: "secret.delete", name: confirm.name }, { secretItems: secrets.filter((row) => row.name !== confirm.name) });
              return;
            }
            void save({ script, op: "ratelimit.set", limits: [] }, { settings: { rateLimits: [] } });
          }}
        />
      ) : null}
    </div>
  );
}

function SectionHead({ title, aside }: { title: string; aside?: ReactNode }) {
  return (
    <div className="flex shrink-0 items-center justify-between gap-2">
      <h3 className="text-[11px] font-semibold tracking-[0.08em] text-hyper-subtle uppercase">{title}</h3>
      {aside}
    </div>
  );
}

function LastBuild({ cloudOrigin, script }: { cloudOrigin: string; script: string }) {
  const [build, setBuild] = useState<LatestBuild | null>(null);
  useEffect(() => {
    if (!cloudOrigin || !script) {
      setBuild(null);
      return;
    }
    const controller = new AbortController();
    setBuild(null);
    void connectLatestBuild(cloudOrigin, script, controller.signal)
      .then(setBuild)
      .catch(() => {
        if (!controller.signal.aborted) {
          setBuild({ status: "unavailable", outcome: null, durationMs: null, commit: null, commitMessage: null, author: null, trigger: null });
        }
      });
    return () => controller.abort();
  }, [cloudOrigin, script]);
  const heading = build?.outcome ? outcomeLabel(build.outcome) : build?.status === "none" ? "External build" : "Last build";
  return (
    <>
      <SectionHead title="Last build" />
      <div className="flex min-h-0 flex-col gap-2 border-l-2 border-hyper-primary pl-3" aria-busy={!build}>
        {!build ? (
          <LastBuildSkeleton />
        ) : (
          <>
            <div className="flex items-baseline justify-between gap-2">
              <span className={`text-[15px] font-semibold leading-none ${outcomeTone(build.outcome)}`}>{heading}</span>
              {build.durationMs != null ? <span className="text-[11px] text-hyper-subtle">{formatDuration(build.durationMs)}</span> : null}
            </div>
            {build.status === "none" ? (
              <p className="text-[11px] leading-snug text-hyper-subtle">Shipped with Wrangler or the dashboard, not Workers Builds.</p>
            ) : build.status === "reconnect" ? (
              <p className="text-[11px] leading-snug text-hyper-subtle">Reconnect Cloudflare to read Builds.</p>
            ) : build.status === "unavailable" ? (
              <p className="text-[11px] leading-snug text-hyper-subtle">Couldn't load Builds.</p>
            ) : (
              <>
                <LiveFact icon={<GitCommitIcon size={12} />} label="Commit" value={commitLine(build.commit, build.commitMessage)} tone="info" />
                <LiveFact icon={<UserIcon size={12} />} label="Who" value={build.author || "—"} />
                <LiveFact icon={<LightningIcon size={12} />} label="Trigger" value={triggerLabel(build.trigger)} />
              </>
            )}
          </>
        )}
      </div>
    </>
  );
}

function LastBuildSkeleton() {
  return (
    <div className="flex flex-col gap-2" role="status" aria-label="Loading last build">
      <div className="flex items-baseline justify-between gap-2">
        <Skeleton className="h-[15px] w-[5.5rem]" />
        <Skeleton className="h-[11px] w-8" />
      </div>
      <LiveFactSkeleton icon={<GitCommitIcon size={12} />} label="Commit" valueClass="w-36" />
      <LiveFactSkeleton icon={<UserIcon size={12} />} label="Who" valueClass="w-24" />
      <LiveFactSkeleton icon={<LightningIcon size={12} />} label="Trigger" valueClass="w-16" />
    </div>
  );
}

function LiveFactSkeleton({ icon, label, valueClass }: { icon: ReactNode; label: string; valueClass: string }) {
  return (
    <div className="flex items-center gap-2 text-[11px] leading-none">
      <span className="shrink-0 text-hyper-muted">{icon}</span>
      <span className="w-14 shrink-0 text-hyper-muted">{label}</span>
      <Skeleton className={`h-3 ${valueClass}`} />
    </div>
  );
}

function LiveFact({ icon, label, value, tone }: { icon: ReactNode; label: string; value: string; tone?: "info" }) {
  return (
    <div className="flex items-center gap-2 text-[11px] leading-none">
      <span className="shrink-0 text-hyper-subtle">{icon}</span>
      <span className="w-14 shrink-0 text-hyper-subtle">{label}</span>
      <span className={`min-w-0 truncate ${tone === "info" ? "text-hyper-info" : "text-hyper-ink"}`}>{value}</span>
    </div>
  );
}

function outcomeLabel(outcome: NonNullable<LatestBuild["outcome"]>): string {
  if (outcome === "success") return "Succeeded";
  if (outcome === "fail") return "Failed";
  if (outcome === "running") return "Running";
  if (outcome === "queued") return "Queued";
  if (outcome === "cancelled") return "Cancelled";
  if (outcome === "terminated") return "Terminated";
  return "Skipped";
}

function outcomeTone(outcome: LatestBuild["outcome"] | undefined): string {
  if (outcome === "fail") return "text-hyper-danger";
  if (outcome === "success") return "text-hyper-success";
  if (outcome === "running" || outcome === "queued") return "text-hyper-warning";
  return "text-hyper-ink";
}

function commitLine(commit: string | null | undefined, message: string | null | undefined): string {
  const sha = commit ? commit.slice(0, 7) : "";
  const note = (message || "").trim();
  if (sha && note) return `${sha} · ${note}`;
  return sha || note || "—";
}

function triggerLabel(trigger: string | null | undefined): string {
  if (!trigger) return "—";
  if (trigger === "push") return "Push";
  if (trigger === "pull_request") return "Pull request";
  if (trigger === "manual") return "Manual";
  if (trigger === "api") return "API";
  if (trigger === "deploy_hook") return "Deploy hook";
  return trigger;
}

function formatDuration(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rest = sec % 60;
  if (min < 60) return rest ? `${min}m ${rest}s` : `${min}m`;
  const hours = Math.floor(min / 60);
  return `${hours}h ${min % 60}m`;
}

function Last24Hours({ cloudOrigin, script, freeTierEligible }: { cloudOrigin: string; script: string; freeTierEligible: boolean }) {
  const [metrics, setMetrics] = useState<WorkerMetrics | null>(null);
  useEffect(() => {
    if (!cloudOrigin || !script) {
      setMetrics(null);
      return;
    }
    const controller = new AbortController();
    setMetrics(null);
    void connectWorkerMetrics(cloudOrigin, script, controller.signal)
      .then(setMetrics)
      .catch(() => {
        if (!controller.signal.aborted) setMetrics({ status: "unavailable", requests: 0, errors: 0, requestsPrior: 0, cpuP50Ms: null, cpuP99Ms: null, requestBars: [], errorBars: [] });
      });
    return () => controller.abort();
  }, [cloudOrigin, script]);
  const loading = metrics === null;
  const ready = metrics?.status === "ok";
  const requests = metrics?.requests ?? 0;
  const errors = metrics?.errors ?? 0;
  const rate = requests > 0 ? (errors / requests) * 100 : 0;
  const prior = metrics?.requestsPrior ?? 0;
  const delta = prior > 0 ? ((requests - prior) / prior) * 100 : null;
  const cpuP99 = metrics?.cpuP99Ms;
  const cpuP50 = metrics?.cpuP50Ms;
  const cpuLimit = freeTierEligible ? 10 : 30;
  const overLimit = cpuP99 != null && cpuP99 > cpuLimit;
  return (
    <>
      <SectionHead title="Last 24 hours" />
      <div className="grid shrink-0 grid-cols-4 divide-x divide-hyper-line outline outline-1 -outline-offset-1 outline-hyper-line" aria-busy={loading}>
        <MetricStat
          label="Requests"
          value={ready ? compactCount(requests) : "—"}
          detail={ready && delta != null ? `${delta >= 0 ? "+" : ""}${delta.toFixed(0)}% vs prior day` : ready ? "No prior day" : "Couldn't load"}
          success={ready && delta != null && delta >= 0}
          loading={loading}
        />
        <MetricStat label="Errors" value={ready ? compactCount(errors) : "—"} detail="crashes + limits" loading={loading} />
        <MetricStat
          label="Error rate"
          value={ready ? `${rate < 0.01 && errors > 0 ? "<0.01" : rate.toFixed(rate < 1 ? 2 : 1)}%` : "—"}
          detail={ready && prior >= 0 ? (rate > 0.1 ? "Above 0.1%" : "Stable") : ""}
          warning={ready && rate > 0.1}
          loading={loading}
        />
        <MetricStat
          label="CPU time · p99"
          value={ready && cpuP99 != null ? `${cpuP99 >= 10 ? cpuP99.toFixed(0) : cpuP99.toFixed(1)} ms` : "—"}
          detail={ready && cpuP50 != null ? `p50 ${cpuP50 < 10 ? cpuP50.toFixed(1) : cpuP50.toFixed(0)} ms` : "vs Worker limit"}
          bar={ready && cpuP99 != null ? Math.min(100, (cpuP99 / cpuLimit) * 100) : undefined}
          warning={overLimit}
          loading={loading}
        />
      </div>
      <WorkerChart requests={metrics?.requestBars ?? []} errors={metrics?.errorBars ?? []} loading={loading} />
    </>
  );
}

function MetricStat({
  label,
  value,
  detail,
  warning,
  success,
  bar,
  loading,
}: {
  label: string;
  value: string;
  detail: string;
  warning?: boolean;
  success?: boolean;
  bar?: number;
  loading?: boolean;
}) {
  return (
    <div className="flex min-h-[97px] flex-col justify-center gap-1 bg-hyper-sidebar px-3 py-2">
      <span className="text-[11px] text-hyper-subtle">{label}</span>
      {loading ? (
        <>
          <Skeleton className="h-5 w-16" />
          <Skeleton className="h-[11px] w-[4.75rem]" />
        </>
      ) : (
        <>
          <span className={`text-[20px] leading-none font-semibold ${warning ? "text-hyper-warning" : "text-hyper-ink"}`}>{value}</span>
          {bar != null ? (
            <span className="relative mt-1 h-[3px] w-full bg-hyper-tint">
              <span className={`absolute inset-y-0 left-0 ${warning ? "bg-hyper-warning" : "bg-hyper-secondary"}`} style={{ width: `${bar}%` }} />
            </span>
          ) : null}
          <span className={`text-[11px] ${warning ? "text-hyper-warning" : success ? "text-hyper-success" : "text-hyper-subtle"}`}>{detail}</span>
        </>
      )}
    </div>
  );
}

const chartSkeleton = [42, 58, 36, 70, 48, 62, 40, 78, 55, 33, 66, 50, 72, 44, 60, 38, 80, 52, 46, 68, 41, 74, 57, 49];

function WorkerChart({ requests, errors, loading }: { requests: number[]; errors: number[]; loading?: boolean }) {
  const req = padBars(requests);
  const err = padBars(errors);
  const maxReq = Math.max(1, ...req);
  const maxErr = Math.max(1, ...err);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden" aria-busy={loading}>
      <div className="flex shrink-0 gap-3.5 text-[11px] text-hyper-subtle">
        <span className="flex items-center gap-1.5">
          <span className="size-2 bg-hyper-secondary" />
          Successful requests
        </span>
        <span className="flex items-center gap-1.5">
          <span className="size-2 bg-hyper-danger" />
          Errors
        </span>
      </div>
      <div className="flex min-h-0 flex-1 items-end gap-px" role={loading ? "status" : undefined} aria-label={loading ? "Loading chart" : undefined}>
        {(loading ? chartSkeleton : req).map((value, index) => (
          <span
            key={index}
            className={loading ? "fp-skeleton-rect min-w-0 flex-1" : "min-w-0 flex-1 bg-hyper-secondary/80"}
            style={{ height: `${loading ? value : Math.max(4, (value / maxReq) * 100)}%` }}
          />
        ))}
      </div>
      <div className="flex h-[18px] shrink-0 items-end gap-px">
        {(loading ? chartSkeleton : err).map((value, index) => (
          <span
            key={index}
            className={loading ? "fp-skeleton-rect min-w-0 flex-1" : "min-w-0 flex-1 bg-hyper-danger"}
            style={{ height: `${loading ? Math.max(20, value / 4) : value === 0 ? 8 : Math.max(20, (value / maxErr) * 100)}%` }}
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

function padBars(values: number[]): number[] {
  const next = values.slice(-24);
  while (next.length < 24) next.unshift(0);
  return next;
}

function compactCount(value: number): string {
  if (value >= 1_000_000) return `${trimDecimal(value / 1_000_000)}M`;
  if (value >= 10_000) return `${Math.round(value / 1000)}K`;
  if (value >= 1000) return `${trimDecimal(value / 1000)}K`;
  return value.toLocaleString();
}

function trimDecimal(value: number): string {
  return value.toFixed(value >= 10 ? 0 : 1).replace(/\.0$/, "");
}

function configError(error: unknown): string {
  const code = error instanceof Error ? error.message : "write_failed";
  if (code === "reconnect") return "Reconnect Cloudflare to change this Worker.";
  if (code === "conflict") return "A binding with that name already exists.";
  if (code === "invalid_input") return "Check the fields and try again.";
  return "Could not save that change.";
}

function runtimeSetting(date: string | null | undefined, node: boolean | null | undefined): string {
  const bits: string[] = [];
  if (date) bits.push(date);
  if (node != null) bits.push(node ? "Node on" : "Node off");
  return bits.join(" · ") || "—";
}

function rateLimitSetting(limits: { name: string; limit: number | null; period: number | null }[] | undefined): { value: string; on?: boolean } {
  const rows = limits ?? [];
  if (rows.length === 0) return { value: "Off", on: false };
  if (rows.length > 1) return { value: `${rows.length} bindings`, on: true };
  const item = rows[0];
  const quota =
    item.limit != null && item.period != null ? `${item.limit} / ${item.period}s` : item.limit != null ? String(item.limit) : null;
  const name = item.name.trim();
  if (name && quota) return { value: `${name} · ${quota}`, on: true };
  return { value: name || quota || "On", on: true };
}

function SettingRow({
  label,
  value,
  on,
  toggle,
  toggleBusy,
  onToggle,
  onEdit,
  trailing,
}: {
  label: string;
  value?: string;
  on?: boolean;
  toggle?: boolean;
  toggleBusy?: boolean;
  onToggle?: (next: boolean) => void;
  onEdit?: () => void;
  trailing?: ReactNode;
}) {
  return (
    <li className="flex min-h-[27px] items-center justify-between gap-3">
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="truncate text-[12px] text-hyper-subtle">{label}</span>
      </span>
      <span className="flex shrink-0 items-center gap-1.5">
        {onToggle ? (
          <button
            type="button"
            role="switch"
            aria-checked={toggle === true}
            aria-label={label}
            disabled={toggleBusy}
            className="defaults-switch"
            onClick={() => onToggle(!(toggle === true))}
          />
        ) : onEdit ? (
          <button type="button" className="flex items-center gap-1.5 text-[11px] font-medium text-hyper-ink" onClick={onEdit}>
            {on != null ? <StatusDot className={on ? "bg-hyper-success" : "bg-hyper-muted"} /> : null}
            {value}
          </button>
        ) : (
          <span className="flex items-center gap-1.5 text-[11px] font-medium text-hyper-ink">
            {on != null ? <StatusDot className={on ? "bg-hyper-success" : "bg-hyper-muted"} /> : null}
            {value}
          </span>
        )}
        {trailing}
      </span>
    </li>
  );
}

type WorkerHit = { label: string; copy: string; workersDev: boolean; enabled: boolean };

function workerHits(worker: Worker | undefined, routes: Route[], openUrl: string): WorkerHit[] {
  const script = worker?.script ?? "";
  const rows = routes.filter((route) => !script || route.target === script || route.target === worker?.name);
  const hits: WorkerHit[] = [];
  const seen = new Set<string>();
  function add(label: string, copy: string, workersDev: boolean, enabled: boolean) {
    const key = label.toLowerCase();
    if (!label || seen.has(key)) return;
    seen.add(key);
    hits.push({ label, copy, workersDev, enabled });
  }
  for (const route of rows) {
    const workersDev = route.type === "workers.dev" || route.address.toLowerCase().includes("workers.dev");
    add(route.address, route.address.startsWith("http") ? route.address : `https://${route.address.replace(/\/\*$/, "")}`, workersDev, route.enabled);
  }
  if (hits.length === 0 && openUrl) {
    try {
      const host = new URL(openUrl).host;
      add(host, openUrl, host.includes("workers.dev"), true);
    } catch {
      add(openUrl, openUrl, openUrl.includes("workers.dev"), true);
    }
  }
  return hits.slice(0, 6);
}

function workerTriggers(worker: Worker | undefined, urlCount: number): { kind: string; value: string; detail: string; icon: ReactNode }[] {
  const handlers = worker?.handlers;
  if (handlers && handlers.length > 0) {
    return handlers.filter((handler) => handler !== "scheduled").map((handler) => handlerTrigger(handler, worker, urlCount));
  }
  const rows: { kind: string; value: string; detail: string; icon: ReactNode }[] = [
    { kind: "HTTP", value: "fetch", detail: urlCount === 1 ? "1 URL" : `${urlCount} URLs`, icon: <GlobeIcon size={13} /> },
  ];
  const queues = queueNames(worker);
  if (queues.length > 0) {
    rows.push({ kind: "Queue", value: "queue", detail: queues.join(", "), icon: <QueueIcon size={13} /> });
  }
  return rows;
}

function handlerTrigger(handler: string, worker: Worker | undefined, urlCount: number): { kind: string; value: string; detail: string; icon: ReactNode } {
  if (handler === "fetch") {
    return { kind: "HTTP", value: "fetch", detail: urlCount === 1 ? "1 URL" : `${urlCount} URLs`, icon: <GlobeIcon size={13} /> };
  }
  if (handler === "scheduled") {
    const count = worker?.crons?.length ?? 0;
    return { kind: "Cron", value: "scheduled", detail: count === 1 ? "1 schedule" : count > 1 ? `${count} schedules` : "", icon: <ClockIcon size={13} /> };
  }
  if (handler === "queue") {
    return { kind: "Queue", value: "queue", detail: queueNames(worker).join(", "), icon: <QueueIcon size={13} /> };
  }
  if (handler === "email") {
    return { kind: "Email", value: "email", detail: "", icon: <EnvelopeSimpleIcon size={13} /> };
  }
  if (handler === "tail") {
    return { kind: "Tail", value: "tail", detail: "", icon: <BroadcastIcon size={13} /> };
  }
  if (handler === "connect") {
    return { kind: "TCP", value: "connect", detail: "", icon: <PlugsConnectedIcon size={13} /> };
  }
  return { kind: handler, value: handler, detail: "", icon: <LightningIcon size={13} /> };
}

function queueNames(worker: Worker | undefined): string[] {
  return (worker?.resources ?? [])
    .filter((resource) => resource.kind === "queue")
    .map((resource) => resource.variable || resource.name)
    .filter(Boolean)
    .slice(0, 3);
}

function MockOverview() {
  const days = ["Wed", "Thu", "Fri", "Sat", "Sun", "Mon", "Today"];
  const reads = [48, 55, 62, 70, 60, 53, 46, 50, 60, 74, 84, 89, 82, 72, 62, 58, 67, 79, 88, 94, 100, 92, 84, 78, 74, 82, 90, 86];
  const writes = [10, 11, 12, 13, 12, 11, 10, 11, 12, 14, 16, 16, 15, 14, 12, 12, 13, 15, 16, 18, 20, 18, 16, 15, 14, 16, 17, 16];
  const max = 120;
  return (
    <div className="grid h-full grid-cols-1 divide-y divide-hyper-line overflow-hidden lg:grid-cols-[16rem_minmax(0,1fr)_14rem_16rem] lg:divide-x lg:divide-y-0">
      <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
        <h3 className="shrink-0 text-[11px] font-semibold tracking-[0.08em] text-hyper-subtle uppercase">At a glance</h3>
        <div className="grid min-h-0 flex-1 grid-cols-2 grid-rows-2 divide-x divide-y divide-hyper-line outline outline-1 -outline-offset-1 outline-hyper-line">
          <Stat label="Objects" value="48,210" delta="+1.2K" />
          <Stat label="Stored" value="18.4 GB" hint="of 50 GB" />
          <Stat label="Reads · 24h" value="312K" delta="+6%" />
          <Stat label="Writes · 24h" value="9.8K" delta="−3%" />
        </div>
      </div>
      <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
        <div className="flex shrink-0 items-center justify-between gap-2">
          <h3 className="text-[11px] font-semibold tracking-[0.08em] text-hyper-subtle uppercase">Requests · last 7 days</h3>
          <span className="text-[12px] font-medium text-hyper-primary">Open metrics →</span>
        </div>
        <div className="flex shrink-0 gap-3.5 text-[11px] text-hyper-subtle">
          <span className="flex items-center gap-1.5">
            <span className="size-2 bg-[#A64DFF]" />
            Reads
          </span>
          <span className="flex items-center gap-1.5">
            <span className="size-2 bg-[#3DF5FF]" />
            Writes
          </span>
        </div>
        <div className="flex min-h-0 flex-1 items-end gap-px">
          {reads.map((read, index) => (
            <span key={index} className="flex h-full min-w-0 flex-1 flex-col justify-end gap-px">
              <span className="w-full bg-[#3DF5FFB3]" style={{ height: `${((writes[index] ?? 0) / max) * 100}%` }} />
              <span className="w-full bg-[#A64DFF8C]" style={{ height: `${(read / max) * 100}%` }} />
            </span>
          ))}
        </div>
        <div className="flex shrink-0 justify-between text-[10px] text-hyper-muted">
          {days.map((day) => (
            <span key={day}>{day}</span>
          ))}
        </div>
      </div>
      <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
        <div className="flex shrink-0 items-center justify-between gap-2">
          <h3 className="text-[11px] font-semibold tracking-[0.08em] text-hyper-subtle uppercase">Used by · 3</h3>
          <span className="text-[12px] font-medium text-hyper-primary">Manage</span>
        </div>
        <ul className="flex min-h-0 flex-1 flex-col">
          <UsedBy name="Website" access="Read only" binding="env.FILES" />
          <UsedBy name="API" access="Read / write" binding="env.FILES" />
          <UsedBy name="Background jobs" access="Read / write" binding="env.FILES" />
        </ul>
        <div className="flex shrink-0 flex-col gap-1 text-[12px]">
          <span className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-hyper-subtle">
              <StatusDot className="bg-hyper-success" />
              Production
            </span>
            <span className="font-mono text-hyper-primary">acme-files</span>
          </span>
          <span className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-hyper-subtle">
              <StatusDot className="bg-hyper-warning" />
              Previews
            </span>
            <span className="font-mono text-hyper-primary">acme-files-preview</span>
          </span>
        </div>
      </div>
      <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
        <h3 className="shrink-0 text-[11px] font-semibold tracking-[0.08em] text-hyper-subtle uppercase">Options</h3>
        <ul className="flex min-h-0 flex-1 flex-col outline outline-1 -outline-offset-1 outline-hyper-line">
          <Option label="Public link" hint="files.acme.com" on />
          <Option label="Auto-delete temp uploads" hint="After 30 days" on />
          <Option label="Cheaper cold storage" hint="Move files unused for 90 days" />
          <Option label="Allow uploads from browser" hint="CORS for acme.com" on />
        </ul>
        <span className="shrink-0 text-[12px] font-medium text-hyper-primary">All bucket settings →</span>
      </div>
    </div>
  );
}

function Stat({ label, value, delta, hint }: { label: string; value: string; delta?: string; hint?: string }) {
  return (
    <div className="flex min-h-0 flex-col justify-center gap-1 bg-hyper-sidebar px-3 py-2">
      <span className="text-[11px] text-hyper-subtle">{label}</span>
      <span className="text-[20px] leading-none font-semibold text-hyper-ink">{value}</span>
      {delta ? <span className="text-[11px] text-hyper-subtle">{delta}</span> : null}
      {hint ? <span className="text-[11px] text-hyper-muted">{hint}</span> : null}
    </div>
  );
}

function UsedBy({ name, access, binding }: { name: string; access: string; binding: string }) {
  return (
    <li className="flex items-center gap-2.5 px-2 py-[7px]">
      <span className="flex size-7 shrink-0 items-center justify-center bg-kumo-brand/15 text-kumo-brand">
        <CodeIcon size={14} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-[13px] leading-none font-medium text-hyper-ink">{name}</span>
        <span className="pt-1 text-[11px] leading-none text-hyper-subtle">{access}</span>
      </span>
      <span className="shrink-0 bg-hyper-tint px-1.5 py-0.5 font-mono text-[10px] text-hyper-ink">{binding}</span>
    </li>
  );
}

function Option({ label, hint, on = false }: { label: string; hint: string; on?: boolean }) {
  return (
    <li className="flex min-h-0 flex-1 items-center justify-between gap-3 px-3 py-[7px]">
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate text-[13px] leading-none font-medium text-hyper-ink">{label}</span>
        <span className="truncate text-[11px] leading-none text-hyper-subtle">{hint}</span>
      </span>
      <span
        className={`relative h-[18px] w-[30px] shrink-0 rounded-full ${on ? "bg-hyper-primary" : "bg-hyper-tint outline outline-1 -outline-offset-1 outline-hyper-ring"}`}
        aria-hidden
      >
        <span className={`absolute top-[3px] size-3 rounded-full bg-hyper-ink ${on ? "right-[3px]" : "left-[3px]"}`} />
      </span>
    </li>
  );
}
