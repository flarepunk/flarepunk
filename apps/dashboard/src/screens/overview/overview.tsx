import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Text } from "@cloudflare/kumo/components/text";
import { Tooltip } from "@cloudflare/kumo/components/tooltip";
import {
  ArrowRightIcon,
  ArrowSquareOutIcon,
  ArrowsInLineVerticalIcon,
  ArrowsOutLineVerticalIcon,
  CaretDownIcon,
  CaretUpIcon,
  CheckIcon,
  CircleNotchIcon,
  CloudIcon,
  CodeIcon,
  DotsThreeIcon,
  GitBranchIcon,
  GithubLogoIcon,
  InfoIcon,
  LightningIcon,
  LinkSimpleIcon,
  PlusIcon,
  StackIcon,
  TrashIcon,
  XIcon,
} from "@phosphor-icons/react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { friendlyName } from "../../shell/project-switch.tsx";
import { ModalAlert } from "./worker-config-modals.tsx";
import { useLive } from "../../live/live-context.tsx";
import { AgentReconnectBanner } from "../../live/agent-reconnect-banner.tsx";
import { glowClass } from "../../live/glow.ts";
import { glowPhase } from "../../live/glow-lifecycle.ts";
import { PresenceChip } from "../../live/presence-chip.tsx";
import { applyPreviewGraph, connectBuildCurrent, connectEnvironments, connectFreeTier, connectLogin, connectPreview, connectPreviewStatus, connectPreviews, connectRepoBranches, connectRepoPreview, connectSourceRepo, previewRoutes, productionRoutes, type ArchitectureLive, type BuildCurrent, type EnvironmentList, type FreeTier, type FreeTierCheck, type PreviewDetail, type PreviewList, type PreviewStatus, type WorkerPreview } from "../../connect-api.ts";
import { createPreviewCache } from "./preview-cache.ts";
import { type Branch, type RepoLink } from "../code/model.ts";
import { type Health, type OverviewModel, type Resource, type Route, type Worker, type ZoneRules } from "./model.ts";
// Uses .fp-skeleton from global styles for loading placeholders.
import { BrowserFrame, Fact, KindIcon, kindOf, Panel, PreviewMock, Skeleton, Spark, WorkerMark } from "./parts.tsx";
import { DeploymentsControl } from "./deployments.tsx";
import { AddServiceModal } from "./add-service.tsx";
import { DeleteModal, type DeleteContext } from "./delete-modal.tsx";
import { applyCreatedService, type CreatedService } from "./add-service-catalog.ts";
import { Inspector, InspectorProvider, useInspectorSelection, type HostPaneContext, type WorkerPaneContext } from "./inspector.tsx";
import type { ServicePaneProps } from "./service-panes/shared.tsx";
import {
  fallbackView,
  resourceKey,
  sameSelection,
  searchWithSelection,
  selectionExists,
  selectionFromSearch,
  viewForSelection,
  type CanvasSelection,
} from "./selection.ts";
import { branchStatus, productionStatus } from "./status.ts";
import { EdgeSecuritySection, EdgeSecuritySkeleton } from "./edge-security.tsx";

const healthTone: Record<Health, string> = {
  ok: "bg-kumo-success",
  stale: "bg-[#F97316]",
  error: "bg-kumo-danger",
  unknown: "bg-kumo-fill",
};

const healthTip: Record<Health, string> = {
  ok: "status: healthy",
  stale: "status: older errors",
  error: "status: recent errors",
  unknown: "status: unknown",
};

export function Overview({
  resolved,
  map,
  mapLoading,
  mapNotice,
  live,
  liveLoading,
  liveNotice,
  previewHref,
  cloudOrigin,
  accountId = "",
  previewListTick = 0,
  search = "",
  onSearch,
  onConnect,
  onRefresh,
  onSwitchEnvironment,
  projectName = "",
  attachedWorkers = [],
  onRemoveProject,
  onEnvironmentRemoved,
  orphaned = false,
}: {
  resolved: boolean;
  map: OverviewModel | null;
  mapLoading: boolean;
  mapNotice: string;
  live: ArchitectureLive | null;
  liveLoading: boolean;
  liveNotice: string;
  previewHref: string;
  cloudOrigin: string;
  /** Connected Cloudflare account, shown as the ID for account-level services. */
  accountId?: string;
  /** Bumped by app.tsx when an MCP event changed this Worker's previews. */
  previewListTick?: number;
  search?: string;
  onSearch?: (search: string) => void;
  onConnect: () => void;
  onRefresh: () => void;
  onSwitchEnvironment: (scriptName: string) => void;
  projectName?: string;
  attachedWorkers?: string[];
  onRemoveProject?: () => Promise<void>;
  onEnvironmentRemoved?: (target: { preview: string; script: string; production: string }) => Promise<void> | void;
  /** Cloudflare is connected and a project is selected, but it has no primary Worker. */
  orphaned?: boolean;
}) {
  if (!resolved) {
    return (
      <div className="p-8">
      <Panel className="flex flex-col gap-3 p-7">
        <Badge variant="secondary">Read only</Badge>
        <Text variant="heading" size="lg" as="h1">
          Checking connection…
        </Text>
        <Text variant="secondary">Reading the Cloudflare connection status.</Text>
      </Panel>
      </div>
    );
  }

  if (!map && !mapLoading && orphaned) {
    return <OrphanedProject projectName={projectName} onChoose={onConnect} onRemoveProject={onRemoveProject} />;
  }

  if (!map && !mapLoading) {
    return (
      <div className="p-8">
      <Panel className="flex flex-col gap-3 p-7">
        <Badge variant="secondary">Read only</Badge>
        <Text variant="heading" size="lg" as="h1">
          No Worker connected
        </Text>
        <Text variant="secondary">
          {mapNotice || "Connect Cloudflare and choose a Worker. This page stays empty until that config loads."}
        </Text>
        <div>
          <button type="button" className="fp-btn fp-btn-primary" onClick={onConnect}>
            <CloudIcon size={14} weight="fill" aria-hidden />
            Connect Cloudflare
            <ArrowRightIcon size={14} aria-hidden />
          </button>
        </div>
      </Panel>
      </div>
    );
  }

  const [previewList, setPreviewList] = useState<PreviewList | null>(null);
  const [environmentList, setEnvironmentList] = useState<EnvironmentList | null>(null);
  const [previewSlug, setPreviewSlug] = useState("");
  const [previewTick, setPreviewTick] = useState(0);
  const [previewDetail, setPreviewDetail] = useState<PreviewDetail | null>(null);
  // Which preview previewDetail belongs to. While switching, the previous preview stays on screen (dimmed).
  const [detailFor, setDetailFor] = useState("");
  const [statusPending, setStatusPending] = useState(false);
  const previewCache = useRef(createPreviewCache<PreviewDetail>());
  const previewTickSeen = useRef(0);
  const [previewNotice, setPreviewNotice] = useState("");
  const [branchPicker, setBranchPicker] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [repo, setRepo] = useState<RepoLink | null | undefined>(undefined);
  const repoRev = useRef(0);
  const workers = mergeHealth(map?.workers ?? [], live?.health);
  const previewLoading = Boolean(previewSlug) && !previewDetail && !previewNotice;
  const previewSwitching = Boolean(previewSlug) && Boolean(previewDetail) && detailFor !== previewSlug;
  const viewingPreview = Boolean(previewSlug);
  // The cloud graph already excludes sibling environments and preview-tagged scripts by Cloudflare tags.
  const productionWorkers = workers;
  const branchWorkers =
    viewingPreview && previewDetail && map ? applyPreviewGraph(productionWorkers, map.name, previewDetail) : productionWorkers;
  const routes = map ? (viewingPreview ? previewRoutes(map, previewDetail, previewList) : productionRoutes(map.routes)) : [];

  useEffect(() => {
    setPreviewSlug("");
    setPreviewDetail(null);
    setPreviewNotice("");
  }, [map?.name]);

  useEffect(() => {
    if (!cloudOrigin || !map || previewListTick === 0) return;
    const controller = new AbortController();
    void connectPreviews(cloudOrigin, controller.signal)
      .then((next) => setPreviewList(next))
      .catch(() => {});
    return () => controller.abort();
  }, [previewListTick]);

  useEffect(() => {
    if (!cloudOrigin || !map) return;
    const controller = new AbortController();
    setPreviewList(null);
    void connectPreviews(cloudOrigin, controller.signal)
      .then((next) => setPreviewList(next))
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setPreviewList({ status: "unavailable", previews: [] });
        setPreviewNotice(error instanceof Error ? error.message : "");
      });
    return () => controller.abort();
  }, [cloudOrigin, map?.name]);

  useEffect(() => {
    if (!cloudOrigin || !map) return;
    const controller = new AbortController();
    setEnvironmentList(null);
    void connectEnvironments(cloudOrigin, controller.signal)
      .then((next) => setEnvironmentList(next))
      .catch(() => {
        if (controller.signal.aborted) return;
        setEnvironmentList({ status: "unavailable", environments: [] });
      });
    return () => controller.abort();
  }, [cloudOrigin, map?.name]);

  useEffect(() => {
    if (!map) return;
    if (!cloudOrigin) {
      setRepo(null);
      return;
    }
    const controller = new AbortController();
    setRepo(undefined);
    const rev = repoRev.current;
    void connectSourceRepo(cloudOrigin, controller.signal)
      .then((next) => {
        if (!controller.signal.aborted && repoRev.current === rev) setRepo(next);
      })
      .catch(() => {
        if (!controller.signal.aborted && repoRev.current === rev) setRepo(null);
      });
    return () => controller.abort();
  }, [cloudOrigin, map?.name]);

  // A Worker with no versions has no production view; open its newest preview instead.
  const previewOnly = map?.previewOnly === true;
  useEffect(() => {
    if (!previewOnly || previewSlug || previewList?.status !== "ok") return;
    const newest = newestPreview(previewList.previews);
    if (newest) setPreviewSlug(newest.name);
  }, [previewOnly, previewSlug, previewList]);

  useEffect(() => {
    const script = map?.name ?? "";
    if (!cloudOrigin || !previewSlug || !script) {
      setPreviewDetail(null);
      setDetailFor("");
      setStatusPending(false);
      return;
    }
    const slug = previewSlug;
    const cache = previewCache.current;
    const forced = previewTickSeen.current !== previewTick;
    previewTickSeen.current = previewTick;
    const hit = cache.get(script, slug);
    setPreviewNotice("");
    if (hit) {
      setPreviewDetail(hit.value);
      setDetailFor(slug);
    }
    if (hit?.fresh && !forced) {
      setStatusPending(false);
      return;
    }

    const controller = new AbortController();
    let detail: PreviewDetail | null = null;
    // Keep the last known status until the new probe lands, so a revalidate does not flash "unknown".
    let status: PreviewStatus | null = hit ? { siteStatus: hit.value.siteStatus, health: hit.value.health } : null;
    let statusDone = false;
    setStatusPending(!hit);
    const show = () => {
      if (!detail || controller.signal.aborted) return;
      const merged = status ? { ...detail, ...status } : detail;
      cache.set(script, slug, merged);
      setPreviewDetail(merged);
      setDetailFor(slug);
      if (statusDone) setStatusPending(false);
    };

    void connectPreview(cloudOrigin, slug, controller.signal)
      .then((next) => {
        detail = next;
        show();
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const code = error instanceof Error ? error.message : "preview_failed";
        if (code === "not_found") {
          cache.drop(script, slug);
          setPreviewDetail(null);
          setDetailFor("");
          setPreviewSlug("");
          setPreviewNotice(previewOnly ? "That preview is gone." : "That preview is gone. Showing production.");
          return;
        }
        // A cached copy is still useful; only surface the error when there is nothing to show.
        if (!hit) setPreviewNotice(code === "reconnect" ? "Reconnect Cloudflare to read previews." : "Could not load that preview.");
      });
    void connectPreviewStatus(cloudOrigin, slug, controller.signal)
      .then((next) => {
        if (next) status = next;
      })
      .catch(() => {})
      .finally(() => {
        if (controller.signal.aborted) return;
        statusDone = true;
        if (detail) show();
        else setStatusPending(false);
      });
    return () => controller.abort();
  }, [cloudOrigin, map?.name, previewSlug, previewTick]);

  const selection = selectionFromSearch(search);
  const view = selection ? (viewForSelection(selection, branchWorkers, routes) ?? fallbackView(selection)) : null;

  function select(next: CanvasSelection) {
    const resolved = sameSelection(selection, next) ? null : next;
    onSearch?.(searchWithSelection(search, resolved));
  }

  function clearSelection() {
    onSearch?.(searchWithSelection(search, null));
  }

  useEffect(() => {
    if (!map || mapLoading || previewLoading) return;
    if (!selection) return;
    if (selectionExists(selection, branchWorkers, routes)) return;
    onSearch?.(searchWithSelection(search, null));
  }, [map, mapLoading, previewLoading, selection, branchWorkers, routes, search, onSearch]);

  return (
    <InspectorProvider selection={selection} select={select}>
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain">
    <div className="flex flex-col gap-6 p-8">
      {map ? (
        <Header
          map={map}
          source={previewSlug ? previewDetail?.source : live?.source}
          repo={repo}
          liveNotice={liveNotice}
          liveLoading={liveLoading}
          cloudOrigin={cloudOrigin}
          previewHref={previewSlug ? `${previewHref}?preview=${encodeURIComponent(previewSlug)}` : previewHref}
          previewList={previewList}
          previewSlug={previewSlug}
          previewDetail={previewDetail}
          previewNotice={previewNotice}
          previewLoading={previewLoading}
          previewSwitching={previewSwitching}
          statusPending={statusPending}
          health={workers[0]?.health ?? "unknown"}
          siteStatus={live?.siteStatus}
          previewOnly={previewOnly}
          onProduction={() => {
            if (previewOnly) return;
            setPreviewSlug("");
            setPreviewNotice("");
          }}
          onLoadPreview={(name) => {
            setPreviewSlug(name);
            setPreviewNotice("");
          }}
          onNewFromBranch={() => setBranchPicker(true)}
          environmentList={environmentList}
          onSwitchEnvironment={(scriptName) => {
            setPreviewSlug("");
            setPreviewNotice("");
            if (scriptName !== map.name) onSwitchEnvironment(scriptName);
          }}
          onRepo={(next) => {
            repoRev.current += 1;
            setRepo(next);
          }}
          onRolledBack={onRefresh}
          onDelete={onRemoveProject ? () => setDeleting(true) : undefined}
        />
      ) : (
        <HeaderSkeleton />
      )}

      {map && map.metrics.length > 0 ? (
        <div className="grid gap-4 lg:grid-cols-3">
          {map.metrics.map((metric) => (
            <Panel key={metric.label} className="flex flex-col gap-3 p-4">
              <div className="flex items-center justify-between gap-3">
                <Text variant="secondary" size="sm">
                  {metric.label}
                </Text>
                <Text variant="secondary" size="xs">
                  {metric.range}
                </Text>
              </div>
              <div className="flex items-baseline gap-2">
                <Text variant="heading" size="lg" as="p">
                  {metric.value}
                </Text>
                <Text variant="success" size="xs">
                  {metric.delta}
                </Text>
              </div>
              <Spark bars={metric.bars} tone={metric.tone} spike={metric.spike} />
              <Text variant="secondary" size="xs">
                {metric.footnote}
              </Text>
            </Panel>
          ))}
        </div>
      ) : null}

      {previewLoading || !map ? (
        <PowersSkeleton />
      ) : (
        <div className={`transition-opacity ${previewSwitching ? "pointer-events-none opacity-60" : ""}`} aria-busy={previewSwitching || undefined}>
        <PowersSection
          workers={branchWorkers}
          primary={map.name}
          previewName={previewSlug}
          cloudOrigin={cloudOrigin}
          focus={viewingPreview && previewDetail ? map.name : undefined}
          onCreated={() => {
            setPreviewTick((tick) => tick + 1);
          }}
        />
        </div>
      )}
      {branchPicker && map && repo ? (
        <BranchPicker
          cloudOrigin={cloudOrigin}
          repo={repo}
          taken={previewList?.status === "ok" ? previewList.previews : []}
          onClose={() => setBranchPicker(false)}
          onStarted={(branch) => {
            setBranchPicker(false);
            setPreviewNotice(`Preview build started for ${branch}.`);
            void connectPreviews(cloudOrigin).then(setPreviewList).catch(() => {});
          }}
        />
      ) : null}
      {deleting && map && onRemoveProject ? (
        <DeleteModal
          cloudOrigin={cloudOrigin}
          context={deleteContext(map.name, projectName, previewSlug, environmentList, attachedWorkers)}
          onClose={() => setDeleting(false)}
          onRemoveProject={onRemoveProject}
          onEnvironmentRemoved={async ({ preview, script }) => {
            const production = environmentList?.status === "ok" ? (environmentList.environments.find((env) => env.isDefault)?.scriptName ?? map.name) : map.name;
            if (preview) {
              previewCache.current.drop(map.name, preview);
              setPreviewSlug("");
              setPreviewDetail(null);
              setPreviewNotice(previewOnly ? "" : `Removed the ${preview} preview.`);
              void connectPreviews(cloudOrigin).then(setPreviewList).catch(() => {});
            }
            await onEnvironmentRemoved?.({ preview, script, production });
            if (preview) onRefresh();
          }}
        />
      ) : null}

      {previewLoading || !map ? (
        <EdgeSecuritySkeleton preview={viewingPreview} />
      ) : (
        <div className={`transition-opacity ${previewSwitching ? "pointer-events-none opacity-60" : ""}`} aria-busy={previewSwitching || undefined}>
        <EdgeSecuritySection
          routes={routes}
          view={viewingPreview ? "preview" : "production"}
          cloudOrigin={cloudOrigin}
          preview={Boolean(previewSlug)}
          onRefresh={onRefresh}
        />
        </div>
      )}
    </div>
    </div>
    {selection && view ? (
      <Inspector
        view={view}
        onClose={clearSelection}
        workerPane={workerPaneContext(selection, branchWorkers, routes, map, {
          source: previewSlug ? previewDetail?.source : live?.source,
          repo: repo ?? null,
          openUrl: workerOpenUrl(previewSlug, previewDetail?.url, map),
          cloudOrigin,
          onRefresh,
        })}
        servicePane={servicePaneContext(selection, branchWorkers, routes, map, {
          cloudOrigin,
          accountId,
          onRefresh,
          preview: Boolean(previewSlug),
        })}
        hostPane={hostPaneContext(selection, routes, {
          cloudOrigin,
          onRefresh,
          preview: Boolean(previewSlug),
          rules: live?.rules,
          zeroTrust: live?.zeroTrust,
        })}
      />
    ) : null}
    </div>
    </InspectorProvider>
  );
}

function Header({
  map,
  source,
  repo,
  liveNotice,
  liveLoading,
  cloudOrigin,
  previewHref,
  previewList,
  previewSlug,
  previewDetail,
  previewNotice,
  previewLoading,
  previewSwitching = false,
  statusPending = false,
  health,
  siteStatus,
  previewOnly = false,
  onProduction,
  onLoadPreview,
  onNewFromBranch,
  environmentList,
  onSwitchEnvironment,
  onRepo,
  onRolledBack,
  onDelete,
}: {
  map: OverviewModel;
  source?: string | null;
  repo: RepoLink | null | undefined;
  liveNotice: string;
  liveLoading: boolean;
  cloudOrigin: string;
  previewHref: string;
  previewList: PreviewList | null;
  previewSlug: string;
  previewDetail: PreviewDetail | null;
  previewNotice: string;
  previewLoading: boolean;
  previewSwitching?: boolean;
  statusPending?: boolean;
  health: Health;
  siteStatus?: number | null;
  previewOnly?: boolean;
  onProduction: () => void;
  onLoadPreview: (name: string) => void;
  onNewFromBranch: () => void;
  environmentList: EnvironmentList | null;
  onSwitchEnvironment: (scriptName: string) => void;
  onRepo: (repo: RepoLink | null) => void;
  onRolledBack: () => void;
  onDelete?: () => void;
}) {
  const routes = map.urls.filter((url) => url.env === "Production");
  const site = routes.find((url) => url.enabled && url.href.startsWith("https://"));
  const branch = previewSlug ? previewDetail : null;
  const visit = branch?.url || (!previewSlug ? site?.href : "");
  const status = previewSlug
    ? previewSwitching || (statusPending && branch)
      ? { tone: "unknown" as const, label: "Checking preview" }
      : branchStatus(branch, previewNotice)
    : previewOnly
      ? { tone: "warn" as const, label: "No production deployment" }
      : productionStatus(map, siteStatus, liveLoading, health);
  const branchCount = previewList?.status === "ok" ? previewList.previews.length : null;
  // ok (including 0 items) and reconnect stay openable. unavailable is not an empty list.
  const previewsDisabled = !previewList || previewList.status === "unavailable";
  const build = useCurrentBuild(cloudOrigin, map.name);
  const freeTier = useFreeTier(cloudOrigin, map);

  const hosts = splitProductionHosts(routes);
  const lastDeployed = relativeFrom(branch?.deployedOn ?? map.facts.find((fact) => fact.label === "Last deployed")?.value ?? "");
  const liveVersion = map.facts.find((fact) => fact.label === "Live version");
  const address = branch?.url ? hostOf(branch.url) : site ? hostOf(site.href) : hosts.workers ? hostOf(hosts.workers.href) : "";

  return (
    <>
    <section className="fp-hero relative" aria-busy={previewSwitching || undefined}>
      {onDelete ? <HeroMenu onDelete={onDelete} /> : null}
      <div className="px-7 pt-7 empty:hidden">
        <AgentReconnectBanner />
      </div>
      <div className="grid items-end lg:grid-cols-[minmax(0,1fr)_auto]">
        <div className="flex min-w-0 flex-col gap-[22px] p-7">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <StatusEyebrow tone={status.tone} label={status.label} />
            {freeTier?.eligible ? <FreeTierPill freeTier={freeTier} /> : null}
            <PresenceChip />
          </div>
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-3.5">
              <h1 className="text-[32px] leading-none font-semibold tracking-[-0.6px] text-hyper-ink">{map.name}</h1>
              <ContextSwitch
                preview={Boolean(previewSlug)}
                previewName={previewSlug || undefined}
                count={branchCount}
                disabled={previewsDisabled}
                productionDisabled={previewOnly}
                onProduction={onProduction}
                previewList={previewList}
                selected={previewSlug}
                repo={repo ?? null}
                environmentList={environmentList}
                currentScriptName={map.name}
                onSwitchEnvironment={onSwitchEnvironment}
                onLoadPreview={onLoadPreview}
                onNewFromBranch={onNewFromBranch}
              />
            </div>
            <p className="text-[14px] leading-[21px] text-hyper-subtle">{map.description}</p>
            {previewLoading ? <Skeleton className="h-4 w-36" /> : null}
          </div>
          <div className={`flex flex-col gap-[22px] transition-opacity ${previewSwitching ? "pointer-events-none opacity-60" : ""}`}>
          {previewLoading ? (
            <div className="flex flex-col gap-2">
              <Skeleton className="h-4 w-64" />
              <Skeleton className="h-4 w-56" />
            </div>
          ) : branch ? (
            <div className="flex flex-col gap-2">
              <UrlRow label="Preview URL" caption="always latest" href={branch.url} />
              {branch.deploymentUrl ? <UrlRow label="Deployment URL" caption="this deploy only" href={branch.deploymentUrl} /> : null}
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              {hosts.custom || hosts.workers ? (
                <>
                  {hosts.custom ? <UrlRow label="Custom domain" href={hosts.custom.href} extra={hosts.extra} /> : null}
                  {hosts.workers ? <UrlRow label="workers.dev" href={hosts.workers.href} /> : null}
                  {!hosts.custom && !hosts.workers && site ? <UrlRow label="Site URL" href={site.href} extra={hosts.extra} /> : null}
                </>
              ) : routes.length > 0 ? (
                <UrlRow label="Site URL" />
              ) : null}
            </div>
          )}
          <div className="grid gap-4 border-t border-hyper-line pt-4 sm:grid-cols-3">
            {previewLoading ? (
              <>
                <Skeleton className="h-12 w-full" />
                <Skeleton className="h-12 w-full" />
                <Skeleton className="h-12 w-full" />
              </>
            ) : (
              <>
                {branch ? (
                  <Fact
                    label="Deployment"
                    value={branch.deploymentId ? branch.deploymentId.slice(0, 7) : "Unavailable"}
                    detail={branch.name}
                  />
                ) : (
                  <Fact label="Live version" value={liveVersion?.value ?? "Unavailable"} />
                )}
                <Fact
                  label="Last deployed"
                  value={lastDeployed?.relative ?? (branch?.deployedOn ? branch.deployedOn.slice(0, 16).replace("T", " ") : map.facts.find((fact) => fact.label === "Last deployed")?.value) ?? "Unavailable"}
                  detail={lastDeployed?.absolute}
                />
                <SourceGroup repo={repo} liveSource={previewSlug ? branch?.source : source} notice={previewSlug ? "" : liveNotice} deployExists={liveDeployExists(map)} previewing={Boolean(previewSlug)} />
              </>
            )}
          </div>
          {build?.status === "running" ? <BuildLine build={build} /> : null}
          {previewNotice ? (
            <div className="flex items-start gap-2 bg-hyper-sidebar px-3 py-2">
              <InfoIcon size={14} className="mt-0.5 shrink-0 text-hyper-warning" aria-hidden />
              <p className="text-[12px] text-hyper-ink">{previewNotice}</p>
            </div>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {previewLoading ? (
              <>
                <Skeleton className="h-8 w-28" />
                <Skeleton className="h-8 w-32" />
              </>
            ) : (
              <>
                {visit ? (
                  <HeroButton variant="primary" icon={<ArrowSquareOutIcon size={14} />} onClick={() => open(visit)}>
                    {branch ? "Visit preview" : "Visit site"}
                  </HeroButton>
                ) : null}
                <DeploymentsControl cloudOrigin={cloudOrigin} scriptName={map.name} previewSlug={previewSlug} onRolledBack={onRolledBack} />
              </>
            )}
          </div>
          </div>
        </div>
        <div className={`min-w-0 w-full p-7 pb-0 transition-opacity lg:w-fit lg:shrink-0 lg:p-[28px_28px_0_0] ${previewSwitching ? "opacity-60" : ""}`}>
          <BrowserFrame
            preview={previewHref && (previewSlug || site) ? previewHref : undefined}
            siteStatus={previewSlug ? branch?.siteStatus : siteStatus}
            address={address}
          />
        </div>
      </div>
    </section>
    </>
  );
}

function HeroMenu({ onDelete }: { onDelete: () => void }) {
  return (
    <div className="absolute top-2 right-2 z-10">
      <DropdownMenu>
        <DropdownMenu.Trigger
          render={
            <button
              type="button"
              aria-label="Project actions"
              className="flex size-7 cursor-pointer items-center justify-center text-hyper-subtle hover:bg-hyper-tint hover:text-hyper-ink data-[popup-open]:bg-hyper-tint data-[popup-open]:text-hyper-ink"
            >
              <DotsThreeIcon size={16} weight="bold" />
            </button>
          }
        />
        <DropdownMenu.Content align="end" className="min-w-[200px]">
          <DropdownMenu.Item icon={TrashIcon} variant="danger" onClick={onDelete}>
            Delete…
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu>
    </div>
  );
}

export function deleteContext(
  scriptName: string,
  projectName: string,
  preview: string,
  environments: EnvironmentList | null,
  attached: string[],
): DeleteContext {
  const current = environments?.status === "ok" ? environments.environments.find((env) => env.scriptName === scriptName) : undefined;
  return {
    projectName: projectName || scriptName,
    scriptName,
    preview,
    environment: !preview && current && !current.isDefault ? current.environmentName : "",
    attached: attached.filter((name) => name !== scriptName),
  };
}

function newestPreview(rows: WorkerPreview[]): WorkerPreview | null {
  let best: WorkerPreview | null = null;
  for (const row of rows) {
    if (!best || Date.parse(row.updatedOn ?? "") > Date.parse(best.updatedOn ?? "") || (!best.updatedOn && row.updatedOn)) best = row;
  }
  return best;
}

function hostOf(href: string): string {
  try {
    return new URL(href).host;
  } catch {
    return href;
  }
}

function splitProductionHosts(urls: { label: string; href: string; env: string; enabled: boolean }[]) {
  const https = urls.filter((url) => url.enabled && url.href.startsWith("https://"));
  const workers = https.find((url) => hostOf(url.href).includes("workers.dev")) ?? null;
  const custom = https.filter((url) => !hostOf(url.href).includes("workers.dev"));
  return {
    custom: custom[0] ?? null,
    workers,
    extra: Math.max(0, custom.length - 1),
  };
}

function relativeFrom(value: string): { relative: string; absolute: string } | null {
  const raw = value.trim();
  if (!raw || raw === "Unavailable") return null;
  const ms = Date.parse(raw.includes("T") ? raw : raw.replace(" ", "T"));
  if (Number.isNaN(ms)) return null;
  const absolute = new Date(ms).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
  const sec = Math.max(0, Math.round((Date.now() - ms) / 1000));
  const relative =
    sec < 60 ? "just now" : sec < 3600 ? `${Math.round(sec / 60)} minutes ago` : sec < 86400 ? `${Math.round(sec / 3600)} hours ago` : `${Math.round(sec / 86400)} days ago`;
  return { relative, absolute };
}

function HeroButton({
  variant,
  icon,
  disabled,
  onClick,
  label,
  children,
}: {
  variant: "primary" | "secondary" | "ghost";
  icon?: ReactNode;
  disabled?: boolean;
  onClick?: () => void;
  label?: string;
  children?: ReactNode;
}) {
  const tone =
    variant === "primary"
      ? "bg-hyper-primary text-hyper-on-primary hover:bg-hyper-primary-hover"
      : variant === "secondary"
        ? "bg-hyper-tint text-hyper-ink outline outline-1 -outline-offset-1 outline-hyper-ring"
        : "text-hyper-subtle hover:bg-hyper-tint hover:text-hyper-soft";
  const iconOnly = children == null;
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      aria-label={iconOnly ? label : undefined}
      className={`inline-flex h-8 items-center text-[13px] font-medium disabled:cursor-default disabled:opacity-40 ${iconOnly ? "w-8 justify-center" : "gap-1.5 px-3"} ${tone}`}
    >
      {icon}
      {children}
    </button>
  );
}

function UrlRow({ label, caption, href, extra = 0 }: { label: string; caption?: string; href?: string | null; extra?: number }) {
  const host = href ? hostOf(href) : "Not assigned";
  const openable = Boolean(href?.startsWith("https://"));
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <div className="w-[11.5rem] shrink-0 text-[12px]">
        <span className="font-medium text-hyper-ink">{label}</span>
        {caption ? <span className="ml-1.5 text-hyper-subtle">{caption}</span> : null}
      </div>
      {openable ? (
        <button type="button" className="min-w-0 truncate font-mono text-[12px] text-hyper-ink hover:text-hyper-primary" onClick={() => open(href as string)}>
          {host}
        </button>
      ) : (
        <span className="min-w-0 truncate font-mono text-[12px] text-hyper-muted">{host}</span>
      )}
      {openable ? <ArrowSquareOutIcon size={12} className="shrink-0 text-hyper-subtle" aria-hidden /> : null}
      {extra > 0 ? (
        <a href="#overview-routes" className="shrink-0 bg-hyper-tint px-1.5 py-0.5 text-[11px] text-hyper-subtle no-underline">
          +{extra} more
        </a>
      ) : null}
    </div>
  );
}

// Re-checks when the detected graph changes (bindings added/removed), not on every model refresh.
function useFreeTier(cloudOrigin: string, map: OverviewModel): FreeTier | null {
  const [result, setResult] = useState<FreeTier | null>(null);
  const graph = map.workers
    .map((worker) => `${worker.script}:${worker.resources.map((resource) => `${resource.kind}=${resource.detail}`).sort().join(",")}`)
    .sort()
    .join("|");
  useEffect(() => {
    setResult(null);
    if (!cloudOrigin) return;
    const controller = new AbortController();
    void connectFreeTier(cloudOrigin, controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) setResult(next);
      })
      .catch(() => {
        if (!controller.signal.aborted) setResult(null);
      });
    return () => controller.abort();
  }, [cloudOrigin, map.name, graph]);
  return result;
}

function FreeTierPill({ freeTier }: { freeTier: FreeTier }) {
  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium text-hyper-subtle">
      Free Tier Eligible
      <Tooltip
        content={
          <span className="flex max-w-72 flex-col gap-1.5 text-left">
            <span>Every detected Worker and service in this project is within Workers Free limits. An estimate, not the account plan — limits are account-wide.</span>
            {freeTier.checks.length ? (
              <span className="flex flex-col gap-0.5 tabular-nums">
                {freeTier.checks.map((check) => (
                  <span key={check.id} className="flex justify-between gap-3">
                    <span>{check.label}</span>
                    <span>{freeTierUsage(check)}</span>
                  </span>
                ))}
              </span>
            ) : null}
            {freeTier.unmeasured.length ? <span>Usage not readable: {freeTier.unmeasured.join(", ")}.</span> : null}
          </span>
        }
        render={<span className="inline-flex" />}
      >
        <InfoIcon size={11} weight="fill" className="text-hyper-muted" aria-label="About this estimate" />
      </Tooltip>
    </span>
  );
}

function freeTierUsage(check: FreeTierCheck): string {
  const window = check.window === "day" ? " / day" : check.window === "month" ? " / mo" : "";
  return `${freeTierAmount(check.used, check.unit)} of ${freeTierAmount(check.limit, check.unit)}${window}`;
}

function freeTierAmount(value: number, unit: FreeTierCheck["unit"]): string {
  if (unit === "bytes") {
    if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(value >= 10 * 1024 ** 3 ? 0 : 1)} GB`;
    if (value >= 1024 ** 2) return `${Math.round(value / 1024 ** 2)} MB`;
    return value > 0 ? `${Math.max(1, Math.round(value / 1024))} KB` : "0";
  }
  if (unit === "ms") return value >= 60_000 ? `${Math.round(value / 60_000)} min` : `${Math.round(value / 1000)} s`;
  const compact = value >= 1_000_000 ? `${+(value / 1_000_000).toFixed(1)}M` : value >= 1_000 ? `${+(value / 1_000).toFixed(1)}K` : `${Math.round(value)}`;
  return unit === "gb-s" ? `${compact} GB-s` : compact;
}

const switchCyan = "bg-[#3DF5FF26] text-hyper-info";
const switchIdle = "text-hyper-subtle";
const switchLive = "bg-hyper-tint text-hyper-ink";
const dropdownSectionLabelClass =
  "flex items-center px-2 pt-2 pb-1 font-mono text-[10px] font-normal tracking-[0.8px] text-hyper-muted";
const environmentHint =
  "Wrangler environments for this Worker. Production is the default; other names are extra environments from your config. Each one is its own deployed script, with its own routes and bindings.";
const previewBranchHint =
  "Isolated preview deployments from a git branch. Use these to review changes without touching a stable environment.";

function DropdownSectionLabel({ text, hint }: { text: string; hint: string }) {
  return (
    <DropdownMenu.Label className={dropdownSectionLabelClass}>
      <Tooltip content={<span className="block max-w-64 text-left">{hint}</span>} className="cursor-help" render={<span />}>
        {text}
      </Tooltip>
    </DropdownMenu.Label>
  );
}

function ContextSwitch({
  preview,
  previewName,
  count,
  disabled,
  productionDisabled = false,
  onProduction,
  previewList,
  selected,
  repo,
  environmentList,
  currentScriptName,
  onSwitchEnvironment,
  onLoadPreview,
  onNewFromBranch,
}: {
  preview: boolean;
  previewName?: string;
  count: number | null;
  disabled: boolean;
  productionDisabled?: boolean;
  onProduction: () => void;
  previewList: PreviewList | null;
  selected: string;
  repo: RepoLink | null;
  environmentList: EnvironmentList | null;
  currentScriptName: string;
  onSwitchEnvironment: (scriptName: string) => void;
  onLoadPreview: (name: string) => void;
  onNewFromBranch: () => void;
}) {
  const envs = environmentList?.status === "ok" ? environmentList.environments : [];
  const current = envs.find((env) => env.scriptName === currentScriptName);
  const nonProd = Boolean(current && !current.isDefault);
  const envLabel = labelCase(current?.environmentName ?? "production");
  const envMenu = envs.length > 1 && !productionDisabled;
  const leftSelected = !preview;
  const leftClass = leftSelected ? (nonProd ? switchCyan : switchLive) : switchIdle;
  const previewsClass = preview ? switchCyan : switchIdle;
  const previewLabel = preview && previewName ? previewName : "Previews";

  const envButton = (
    <button
      type="button"
      className={`flex h-full items-center gap-1.5 px-2.5 text-[12px] font-medium disabled:cursor-default disabled:opacity-40 ${productionDisabled ? "" : "cursor-pointer"} ${leftClass}`}
      aria-label={envMenu ? "Environment" : envLabel}
      title={productionDisabled ? "This Worker has no production deployment yet. Deploy it to production to see it here." : environmentHint}
      disabled={productionDisabled}
      {...(envMenu ? {} : { onClick: onProduction })}
    >
      {envLabel}
      {envMenu ? <CaretDownIcon className={`size-3 shrink-0 ${leftSelected && nonProd ? "text-hyper-info" : "text-hyper-subtle"}`} aria-hidden /> : null}
    </button>
  );

  const previewsButton = (
    <button
      type="button"
      className={`flex h-full items-center gap-1.5 px-2.5 text-[12px] font-medium disabled:cursor-default disabled:opacity-40 ${previewsClass} ${disabled ? "" : "cursor-pointer"}`}
      disabled={disabled}
      aria-label="Previews"
      title={previewBranchHint}
    >
      {previewLabel}
      {count ? <span className={`text-[11px] font-medium ${preview ? "" : "text-hyper-muted"}`}>{count}</span> : null}
      {disabled ? null : <CaretDownIcon className={`size-3 shrink-0 ${preview ? "text-hyper-info" : "text-hyper-subtle"}`} aria-hidden />}
    </button>
  );

  return (
    <div className="inline-flex h-[30px] shrink-0 items-center gap-[2px] bg-hyper-base p-[3px] outline outline-1 -outline-offset-[0.5px] outline-hyper-line">
      {envMenu ? (
        <DropdownMenu>
          <DropdownMenu.Trigger className="flex h-full">{envButton}</DropdownMenu.Trigger>
          <DropdownMenu.Content align="start" side="bottom" sideOffset={6} className="z-50 w-72" aria-label="Environments">
            <DropdownMenu.Group>
              <DropdownSectionLabel text="Environment" hint={environmentHint} />
              {envs.map((env) => {
                const viewing = env.scriptName === currentScriptName && !preview;
                return (
                  <DropdownMenu.Item key={env.scriptName} icon={StackIcon} onClick={() => onSwitchEnvironment(env.scriptName)}>
                    <span className={`min-w-0 flex-1 truncate ${viewing ? "font-medium text-hyper-ink" : ""}`}>{labelCase(env.environmentName)}</span>
                    {viewing ? <CheckIcon size={14} className="ml-auto shrink-0 text-hyper-ink" /> : null}
                  </DropdownMenu.Item>
                );
              })}
            </DropdownMenu.Group>
          </DropdownMenu.Content>
        </DropdownMenu>
      ) : (
        envButton
      )}
      {disabled ? (
        previewsButton
      ) : (
        <DropdownMenu>
          <DropdownMenu.Trigger className="flex h-full">{previewsButton}</DropdownMenu.Trigger>
          <DropdownMenu.Content align="start" side="bottom" sideOffset={6} className="z-50 w-72" aria-label="Previews">
            <PreviewMenu list={previewList} selected={selected} repo={repo} onLoad={onLoadPreview} onNewFromBranch={onNewFromBranch} />
          </DropdownMenu.Content>
        </DropdownMenu>
      )}
    </div>
  );
}

const BUILD_POLL_MS = 12_000;

function useCurrentBuild(cloudOrigin: string, scriptName: string): BuildCurrent | null {
  const [build, setBuild] = useState<BuildCurrent | null>(null);

  useEffect(() => {
    if (!cloudOrigin) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;

    const tick = () => {
      void connectBuildCurrent(cloudOrigin, controller.signal)
        .then((next) => {
          if (stopped || controller.signal.aborted) return;
          setBuild(next);
          if (next.status === "running") timer = setTimeout(tick, BUILD_POLL_MS);
        })
        .catch(() => {
          if (stopped || controller.signal.aborted) return;
          setBuild({ status: "unavailable", source: null, branch: null, phase: null, updatedAt: null });
        });
    };
    tick();
    return () => {
      stopped = true;
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [cloudOrigin, scriptName]);

  return build;
}

function BuildLine({ build }: { build: BuildCurrent }) {
  const label = ["Building", build.branch, build.phase].filter(Boolean).join(" ");
  return (
    <span className="inline-flex min-w-0 items-center gap-2" role="status" aria-label={label}>
      <CircleNotchIcon className="fp-connect-spin size-3.5 shrink-0 text-kumo-brand" aria-hidden />
      <Text as="span" size="xs" variant="secondary">
        Building
      </Text>
      {build.branch ? <span className="truncate font-mono text-xs text-kumo-default">{build.branch}</span> : null}
      {build.phase ? (
        <Text as="span" size="xs" variant="secondary">
          {build.phase}
        </Text>
      ) : null}
    </span>
  );
}

function StatusEyebrow({ tone, label }: { tone: "ok" | "warn" | "bad" | "preview" | "unknown"; label: string }) {
  const checking = label === "Checking status" || label === "Checking preview";
  const color = {
    ok: "bg-hyper-success",
    warn: "bg-hyper-warning",
    bad: "bg-hyper-danger",
    preview: "bg-hyper-info",
    unknown: "bg-hyper-muted",
  }[tone];
  const text = {
    ok: "text-hyper-success",
    warn: "text-hyper-warning",
    bad: "text-hyper-danger",
    preview: "text-hyper-info",
    unknown: "text-hyper-subtle",
  }[tone];
  return (
    <span className="inline-flex items-center gap-2">
      <span className={`size-1.5 rounded-full ${color}`} aria-hidden />
      <span
        className={`text-[11px] font-medium tracking-wide ${checking ? "fp-status-checking" : `uppercase ${text}`}`}
        role={checking ? "status" : undefined}
      >
        {eyebrowLabel(label)}
      </span>
    </span>
  );
}

function eyebrowLabel(label: string): string {
  if (label === "Live in production") return "LIVE";
  if (label === "Sign-in required") return "SIGN-IN REQUIRED";
  if (label === "Serving, with a warning") return "WARNING";
  if (label === "Not serving") return "NOT SERVING";
  if (label === "Recent errors") return "RECENT ERRORS";
  if (label === "Older errors") return "OLDER ERRORS";
  if (label === "Status unknown") return "STATUS UNKNOWN";
  if (label === "Checking status") return "Checking Status...";
  if (label === "Checking preview") return "Checking Preview...";
  if (label === "Preview") return "PREVIEW";
  return label.toUpperCase();
}

function WorkerPreviewMark({ name, service = false }: { name: string; service?: boolean }) {
  return (
    <span className="inline-flex items-center gap-[5px]">
      {service ? <CornerDownRightIcon size={11} /> : <GitBranchIcon size={14} className="shrink-0 text-[#A78BFA]" aria-hidden />}
      {service ? <span className="text-[11px] font-medium leading-[11px] text-[#F5F5F5]">Worker Preview</span> : null}
      {service ? <span className="text-[11px] leading-[11px] text-[#525252]">·</span> : null}
      <span className={service ? "font-mono text-[11px] leading-[11px] text-[#5491F6]" : "font-mono text-sm font-medium leading-none text-[#F5F5F5]"}>{name}</span>
      {service ? null : (
        <Text as="span" size="xs" variant="secondary">
          Worker preview
        </Text>
      )}
    </span>
  );
}

function CornerDownRightIcon({ size = 11 }: { size?: number }) {
  return (
    <svg viewBox="0 0 14 14" width={size} height={size} className="shrink-0" aria-hidden>
      <path
        d="M2.19775 1.76367q-0.14014 0.04102-0.25976 0.15381-0.11963 0.11279-0.16065 0.25293-0.02734 0.09912-0.02734 2.24219 0 2.13965 0.02734 2.3789 0.08545 0.58789 0.37256 1.09375 0.28711 0.50244 0.77588 0.86475 0.56055 0.43408 1.31592 0.54688 0.11279 0.02734 0.646 0.02734l5.37304 0-1.0083 1.0083q-0.71094 0.72803-0.86816 0.88867-0.15381 0.16065-0.18115 0.23242-0.06836 0.2085 0.01367 0.42725 0.08545 0.21533 0.28027 0.31445 0.09912 0.04102 0.25293 0.04102l0.04102 0q0.11279 0.01367 0.19824-0.04102 0.10938-0.07178 0.40332-0.36572 0.22559-0.2085 0.99463-0.98096l0.23926-0.23584q0.9502-0.95361 1.25097-1.26123 0.3042-0.30762 0.33154-0.3623 0.04102-0.09912 0.04102-0.23926 0-0.14014-0.05469-0.23926-0.01367-0.05469-0.31787-0.35547-0.30078-0.30078-1.2373-1.24414-0.93652-0.94678-1.26123-1.25439-0.32129-0.30762-0.38623-0.3418-0.06152-0.0376-0.10254-0.04443-0.04102-0.00684-0.14014-0.00684-0.15381 0-0.25293 0.04102-0.19482 0.09912-0.28027 0.31787-0.08203 0.21533-0.01367 0.42383 0.02734 0.07178 0.18115 0.23242 0.15723 0.16064 0.86816 0.88867l1.0083 1.0083-2.81299 0q-2.81299 0-2.96679-0.02734-0.57422-0.07178-0.99463-0.44776-0.42041-0.37939-0.5332-0.93994-0.02734-0.10938-0.02735-0.44775l0-3.41455q-0.01367-0.4751-0.02734-0.646-0.01367-0.10938-0.05127-0.18457-0.03418-0.07861-0.11279-0.14697-0.0752-0.07178-0.15381-0.10596-0.0752-0.0376-0.18799-0.05127-0.10938-0.01367-0.19483 0z"
        fill="#525252"
      />
    </svg>
  );
}

function relationTitle(label: string): string {
  const key = label.trim().toLowerCase();
  if (key === "worker preview") return "Worker Preview";
  if (key === "preview") return "Preview";
  if (key === "production") return "Production";
  return labelCase(label);
}

function labelCase(value: string): string {
  const text = value.trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

function BranchPicker({
  cloudOrigin,
  repo,
  taken,
  onClose,
  onStarted,
}: {
  cloudOrigin: string;
  repo: RepoLink;
  taken: WorkerPreview[];
  onClose: () => void;
  onStarted: (branch: string) => void;
}) {
  const [rows, setRows] = useState<Branch[] | null>(null);
  const [status, setStatus] = useState<"ok" | "unavailable" | "reconnect" | "">("");
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const [picked, setPicked] = useState("");
  const [copyFromProduction, setCopyFromProduction] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void connectRepoBranches(cloudOrigin, controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return;
        setStatus(next.status);
        setRows(next.branches);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const code = error instanceof Error ? error.message : "";
        setStatus(code === "reconnect" ? "reconnect" : "unavailable");
      });
    return () => controller.abort();
  }, [cloudOrigin]);

  const used = new Set(taken.flatMap((row) => [row.name, row.slug, row.id].map((value) => value.toLowerCase())));
  const selectable = (rows ?? []).filter((row) => !row.production && !used.has(row.name.toLowerCase()));
  const productionOnly = status === "ok" && (rows ?? []).length > 0 && (rows ?? []).every((row) => row.production);

  async function start(name: string) {
    if (busy || !name) return;
    setBusy(name);
    setNotice("");
    try {
      await connectRepoPreview(cloudOrigin, name, { mode: "default", copyFromProduction: false });
      onStarted(name);
    } catch (error) {
      const code = error instanceof Error ? error.message : "request_failed";
      setNotice(code === "reconnect" ? "reconnect" : code === "builds_cannot_bind_d1_r2" ? "Workers Builds cannot bind custom D1 or R2 to this preview. No databases were created." : "Could not start a preview build for that branch.");
      setBusy("");
    }
  }

  return (
    <div className="fp-scrim flex items-start justify-center p-6" role="presentation" onClick={onClose}>
      <div className="fp-modal max-w-xl" role="dialog" aria-label="New preview from branch" onClick={(event) => event.stopPropagation()}>
          <div className="flex items-start justify-between gap-3 p-4">
            <div className="flex flex-col gap-1">
              <Text bold>New preview from branch</Text>
              <Text variant="secondary" size="xs">
                Git branches that are not already in the preview list. Production is not listed. Creating a preview mutates the customer Cloudflare account. Isolating D1 or R2 would too; that path is not run.
              </Text>
            </div>
            <Button size="sm" variant="secondary" onClick={onClose}>
              Close
            </Button>
          </div>
          <div className="flex flex-col gap-2 px-4 pb-4">
            {status === "reconnect" || notice === "reconnect" ? (
              <div className="flex flex-col gap-2">
                <Text variant="secondary" size="sm">
                  Reconnect Cloudflare to read branches and start a preview build.
                </Text>
                <Button variant="secondary" onClick={() => window.location.assign(connectLogin(cloudOrigin))}>
                  Reconnect Cloudflare
                </Button>
              </div>
            ) : notice ? (
              <Text variant="error">{notice}</Text>
            ) : null}
            {!rows && status !== "reconnect" && status !== "unavailable" ? <Skeleton className="h-8 w-full" /> : null}
            {status === "unavailable" ? (
              <Text variant="secondary" size="sm">
                Could not read git branches.
              </Text>
            ) : null}
            {productionOnly ? (
              <Text variant="secondary" size="sm">
                Only the production branch ({repo.productionBranch}) was returned. No other git branches to preview.
              </Text>
            ) : null}
            {status === "ok" && !productionOnly && selectable.length === 0 ? (
              <Text variant="secondary" size="sm">
                Every listed git branch already has a preview.
              </Text>
            ) : null}
            {picked ? (
              <div className="flex flex-col gap-3">
                <Text size="sm">
                  Branch <Text as="span" bold>{picked}</Text>
                </Text>
                <label className="flex items-start gap-2 border border-kumo-line px-3 py-2">
                  <input type="radio" name="preview-resources" checked readOnly />
                  <span className="flex flex-col gap-1">
                    <Text as="span" size="sm" bold>Default config</Text>
                    <Text as="span" variant="secondary" size="xs">
                      Reuses production D1 and R2 only if this branch's Wrangler previews block already binds those ids. Builds does not inherit production bindings.
                    </Text>
                  </span>
                </label>
                <label className="flex items-start gap-2 border border-kumo-line px-3 py-2 opacity-60">
                  <input type="radio" name="preview-resources" disabled />
                  <span className="flex flex-col gap-1">
                    <Text as="span" size="sm" bold>Isolated D1 and R2</Text>
                    <Text as="span" variant="secondary" size="xs">
                      Unavailable. Workers Builds cannot attach custom D1 or R2 to the preview. Only the Wrangler previews block can. No databases are created.
                    </Text>
                  </span>
                </label>
                <label className="flex items-start gap-2 px-1">
                  <input
                    type="checkbox"
                    checked={copyFromProduction}
                    disabled
                    onChange={(event) => setCopyFromProduction(event.target.checked)}
                  />
                  <Text as="span" size="xs" variant="secondary">
                    Copy production data (PII). Off by default. Not available until isolation can bind the new resources.
                  </Text>
                </label>
                <div className="flex justify-end gap-2">
                  <Button size="sm" variant="secondary" onClick={() => setPicked("")} disabled={Boolean(busy)}>
                    Back
                  </Button>
                  <Button size="sm" variant="primary" onClick={() => void start(picked)} disabled={Boolean(busy)}>
                    {busy ? "Starting…" : "Start preview"}
                  </Button>
                </div>
              </div>
            ) : null}
            {!picked
              ? selectable.map((row) => (
                  <button
                    key={row.name}
                    type="button"
                    disabled={Boolean(busy)}
                    onClick={() => {
                      setCopyFromProduction(false);
                      setPicked(row.name);
                      setNotice("");
                    }}
                    className="flex w-full items-center justify-between gap-3 border border-kumo-line px-3 py-2 text-left disabled:opacity-60"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <GitBranchIcon size={14} />
                      <Text as="span" size="sm">
                        {row.name}
                      </Text>
                    </span>
                    <Text as="span" variant="secondary" size="xs">
                      Choose config
                    </Text>
                  </button>
                ))
              : null}
          </div>
      </div>
    </div>
  );
}

function PreviewMenu({
  list,
  selected,
  repo,
  onLoad,
  onNewFromBranch,
}: {
  list: PreviewList | null;
  selected: string;
  repo: RepoLink | null;
  onLoad: (name: string) => void;
  onNewFromBranch: () => void;
}) {
  const rows = list?.status === "ok" ? list.previews : [];
  const { glow, motion } = useLive();
  const branchCopy =
    list?.status === "reconnect"
      ? "Reconnect Cloudflare to read branch previews."
      : list?.status === "unavailable" || !list
        ? "Could not load previews"
        : rows.length === 0
          ? "No previews for this Worker."
          : null;
  const branchBlock = rows.length > 0 || Boolean(branchCopy);

  return (
    <>
      <DropdownMenu.Group>
        <DropdownSectionLabel text="Preview/Branch" hint={previewBranchHint} />
        {rows.length > 0
          ? rows.map((row) => {
              const viewing = selected === row.name || selected === row.slug;
              return (
                <DropdownMenu.Item
                  key={row.id}
                  icon={GitBranchIcon}
                  className={glowClass(glowPhase(glow, { previewName: row.name }), motion)}
                  onClick={() => onLoad(row.name)}
                >
                  <span className={`min-w-0 flex-1 truncate ${viewing ? "font-medium text-hyper-ink" : ""}`}>{row.name}</span>
                  {viewing ? <CheckIcon size={14} className="ml-auto shrink-0 text-hyper-ink" /> : null}
                </DropdownMenu.Item>
              );
            })
          : branchCopy
            ? <div className="px-2 py-1.5 text-[13px] leading-[18px] text-hyper-subtle">{branchCopy}</div>
            : null}
      </DropdownMenu.Group>
      {repo ? (
        <>
          {branchBlock ? <DropdownMenu.Separator /> : null}
          <DropdownMenu.Item icon={PlusIcon} onClick={onNewFromBranch}>
            New preview from branch
          </DropdownMenu.Item>
        </>
      ) : null}
    </>
  );
}

function HeaderSkeleton() {
  return (
    <section className="fp-hero" aria-busy="true">
      <div className="grid items-end lg:grid-cols-[minmax(0,1fr)_auto]">
        <div className="flex min-w-0 flex-col gap-[22px] p-7">
          <Skeleton className="h-3 w-16" />
          <div className="flex flex-col gap-2">
            <Skeleton className="h-8 w-48" />
            <Skeleton className="h-4 w-3/4 max-w-md" />
          </div>
          <div className="flex flex-col gap-2">
            <Skeleton className="h-4 w-64" />
            <Skeleton className="h-4 w-52" />
          </div>
          <div className="grid gap-4 border-t border-hyper-line pt-4 sm:grid-cols-3">
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </div>
          <div className="flex flex-wrap gap-2">
            <Skeleton className="h-8 w-28" />
            <Skeleton className="h-8 w-32" />
            <Skeleton className="h-8 w-24" />
          </div>
        </div>
        <div className="min-w-0 w-full p-7 pb-0 lg:w-fit lg:shrink-0 lg:p-[28px_28px_0_0]">
          <PreviewMock />
        </div>
      </div>
    </section>
  );
}

export type SourceProvider = "github" | "artifacts" | "wrangler" | "none";

// Repo row wins. Otherwise parse the live annotation. Wrangler only if a deploy exists and no repo row — a null source alone is not a deploy.
export function providerFrom(repo: { provider: "github" | "artifacts" } | null, liveSource: string | null, deployExists: boolean): SourceProvider {
  if (repo?.provider === "github" || repo?.provider === "artifacts") return repo.provider;
  const parsed = liveProvider(liveSource);
  if (parsed) return parsed;
  if (deployExists) return "wrangler";
  return "none";
}

function liveProvider(liveSource: string | null): "github" | "artifacts" | null {
  const value = liveSource?.trim() ?? "";
  if (!value) return null;
  const lower = value.toLowerCase();
  if (lower.includes("github.com") || lower.startsWith("github:") || /^[\w.-]+\/[\w.-]+(?:\.git)?(?:@[\w./-]+)?$/.test(value)) return "github";
  if (lower.includes("artifacts")) return "artifacts";
  return null;
}

function liveDeployExists(map: OverviewModel): boolean {
  return map.facts.some((fact) => fact.label === "Live version" && fact.value !== "Unavailable");
}

function sourceLabel(provider: SourceProvider, repo: RepoLink | null, liveSource: string | null): string {
  if (provider === "none") return "Not connected";
  if (provider === "wrangler") return "Wrangler";
  if (repo?.repoFullName) return repo.repoFullName;
  return cleanedLiveLabel(liveSource) || (provider === "github" ? "GitHub" : "Artifacts");
}

function cleanedLiveLabel(liveSource: string | null): string {
  const value = liveSource?.trim() ?? "";
  if (!value) return "";
  const github = value.match(/github\.com[:/]([^/\s]+)\/([^/\s#?]+)/i);
  if (github) return `${github[1]}/${github[2].replace(/\.git$/i, "")}`;
  const repo = value.match(/^([\w.-]+\/[\w.-]+?)(?:\.git)?(?:@[^\s]+)?$/);
  return repo?.[1] ?? value;
}

function SourceMark({ provider }: { provider: SourceProvider }) {
  if (provider === "github") return <GithubLogoIcon size={16} aria-hidden />;
  if (provider === "artifacts") return <CloudIcon size={16} className="text-kumo-brand" aria-hidden />;
  if (provider === "wrangler") return <CodeIcon size={16} aria-hidden />;
  return null;
}

function SourceGroup({
  repo,
  liveSource,
  notice,
  deployExists,
  previewing,
}: {
  repo: RepoLink | null | undefined;
  liveSource?: string | null;
  notice: string;
  deployExists: boolean;
  previewing: boolean;
}) {
  if (notice && liveSource === undefined) {
    return (
      <div className="flex min-w-0 items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-1">
          <Text variant="secondary" size="xs">
            Source
          </Text>
          <Text variant="secondary" size="xs">
            {notice}
          </Text>
        </div>
      </div>
    );
  }
  // Both still in flight, or repo is known-empty while the annotation has not arrived. Unresolved source must not be passed as null.
  if (liveSource === undefined && !repo) {
    return (
      <div className="flex min-w-0 flex-col gap-1" aria-busy="true">
        <Text variant="secondary" size="xs">
          Source
        </Text>
        <Skeleton className="h-5 w-28" />
        <Skeleton className="h-4 w-16" />
      </div>
    );
  }
  const linked = repo ?? null;
  const provider = providerFrom(linked, liveSource ?? null, deployExists);
  const branch = previewing ? "" : repo?.productionBranch || "";
  const title =
    provider === "github" && branch ? `GitHub · ${branch}` : provider === "github" ? "GitHub" : sourceLabel(provider, linked, liveSource ?? null);
  const sub = linked?.repoFullName || (provider === "github" ? cleanedLiveLabel(liveSource ?? null) : "");
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-[12px] text-hyper-subtle">Source</span>
      <span className="min-w-0 truncate text-[15px] font-semibold text-hyper-ink">{title}</span>
      {sub ? <span className="truncate font-mono text-[12px] text-hyper-muted">{sub}</span> : null}
    </div>
  );
}

function PowersSection({
  workers: sourceWorkers,
  primary,
  previewName,
  cloudOrigin,
  focus,
  onCreated,
}: {
  workers: Worker[];
  primary: string;
  previewName: string;
  cloudOrigin: string;
  focus?: string;
  onCreated: () => void;
}) {
  const [createdServices, setCreatedServices] = useState<CreatedService[]>([]);
  const workers = createdServices.reduce((rows, created) => applyCreatedService(rows, created), sourceWorkers);
  const workerKey = `${focus ?? ""}\0${workers.map((worker) => worker.script).join("\0")}`;
  const [trackedKey, setTrackedKey] = useState(workerKey);
  const [openScripts, setOpenScripts] = useState<string[]>(() => initialOpen(workers, focus));
  const [shownScripts, setShownScripts] = useState<string[]>(() => initialShown(workers, focus));
  const [hovered, setHovered] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    setCreatedServices([]);
  }, [primary]);

  if (trackedKey !== workerKey) {
    setTrackedKey(workerKey);
    setOpenScripts(initialOpen(sourceWorkers, focus));
    setShownScripts(initialShown(sourceWorkers, focus));
  }

  const open = new Set(trackedKey === workerKey ? openScripts : initialOpen(workers, focus));
  const shown = new Set(trackedKey === workerKey ? shownScripts : initialShown(workers, focus));
  const allOpen = workers.length > 0 && workers.every((worker) => open.has(worker.script));
  const allClosed = workers.every((worker) => !open.has(worker.script));
  const allShown = workers.length > 0 && workers.every((worker) => shown.has(worker.script));
  const visible = workers.filter((worker) => shown.has(worker.script));
  const lit = linkedWorkers(workers, shown, hovered);
  const groups = workers.filter((worker) => worker.links.length > 0);
  const labels = shortLabels(workers.map((worker) => worker.name));

  return (
    <>
    <section className="flex flex-col gap-3.5 pt-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <Text variant="heading" as="h2">
            Services
          </Text>
        </div>
        <div className="flex shrink-0 gap-2">
          <button type="button" className="fp-btn fp-btn-primary fp-btn-sm" onClick={() => setAdding(true)}>
            <PlusIcon size={14} weight="bold" />
            Add service
          </button>
          <button type="button" className="fp-btn fp-btn-secondary fp-btn-sm fp-btn-icon" aria-label="Expand all" title="Expand all" aria-pressed={allOpen} onClick={() => setOpenScripts(workers.map((worker) => worker.script))}>
            <ArrowsOutLineVerticalIcon size={14} weight="bold" />
          </button>
          <button type="button" className="fp-btn fp-btn-secondary fp-btn-sm fp-btn-icon" aria-label="Collapse all" title="Collapse all" aria-pressed={allClosed} onClick={() => setOpenScripts([])}>
            <ArrowsInLineVerticalIcon size={14} weight="bold" />
          </button>
        </div>
      </div>
      <div className={workers.length > 3 ? "flex flex-col items-start gap-4 lg:flex-row" : ""}>
        {workers.length > 3 ? (
          <nav className="flex w-full shrink-0 flex-col lg:w-56" aria-label="Workers in view">
            {groups.length > 0 ? (
              <>
                <div className="flex flex-col gap-0.5" role="radiogroup" aria-label="Groups">
                  <p className="px-1 pb-1 text-xs text-kumo-subtle">Groups</p>
                  {groups.map((worker) => {
                    const group = bindingView(workers, worker.script);
                    const selected = sameScripts(group, shown);
                    return (
                      <button
                        key={`group-${worker.script}`}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        title={worker.name}
                        onClick={() => setShownScripts(group)}
                        className={`flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-xs ${
                          selected
                            ? "bg-kumo-fill font-medium text-kumo-default"
                            : "text-kumo-subtle hover:bg-kumo-fill hover:text-kumo-default"
                        }`}
                      >
                        <span className="min-w-0 flex-1 truncate">{labels.get(worker.name) ?? worker.name}</span>
                        <span className="shrink-0 tabular-nums" title={`${worker.links.length} bindings`}>
                          {worker.links.length === 1 ? "1 bind" : `${worker.links.length} binds`}
                        </span>
                      </button>
                    );
                  })}
                </div>
                <span className="my-3 h-px bg-kumo-line" aria-hidden />
              </>
            ) : null}
            <div className="flex flex-col gap-0.5">
              <div className="flex items-center justify-between gap-2 px-1 pb-1">
                <p className="text-xs text-kumo-subtle">Workers</p>
                <button
                  type="button"
                  className="cursor-pointer text-xs text-kumo-subtle hover:text-kumo-default disabled:cursor-default disabled:opacity-40"
                  disabled={allShown}
                  onClick={() => setShownScripts(workers.map((worker) => worker.script))}
                >
                  Show all
                </button>
              </div>
              {workers.map((worker) => {
                const on = shown.has(worker.script);
                return (
                  <button
                    key={`worker-${worker.script}`}
                    type="button"
                    aria-pressed={on}
                    title={worker.name}
                    onClick={() =>
                      setShownScripts((current) => {
                        const base = trackedKey === workerKey ? current : workers.map((item) => item.script);
                        return base.includes(worker.script) ? base.filter((script) => script !== worker.script) : [...base, worker.script];
                      })
                    }
                    className={`flex w-full cursor-pointer items-center gap-2 rounded-md px-1 py-1 text-left text-xs ${
                      on ? "text-kumo-default" : "text-kumo-subtle hover:text-kumo-default"
                    }`}
                  >
                    <span className={`size-3 shrink-0 rounded-[3px] border ${on ? "border-current bg-current" : "border-current"}`} aria-hidden />
                    <span className="min-w-0 truncate">{labels.get(worker.name) ?? worker.name}</span>
                  </button>
                );
              })}
            </div>
          </nav>
        ) : null}
        <div className="grid min-w-0 flex-1 items-start gap-4 xl:grid-cols-3">
          {visible.map((worker) => (
            <WorkerColumn
              key={worker.script}
              worker={worker}
              labels={labels}
              open={open.has(worker.script)}
              lit={lit.has(worker.script)}
              onHover={setHovered}
              onToggle={() =>
                setOpenScripts((current) => {
                  const base = trackedKey === workerKey ? current : defaultOpen(workers);
                  return base.includes(worker.script) ? base.filter((script) => script !== worker.script) : [...base, worker.script];
                })
              }
            />
          ))}
        </div>
      </div>
    </section>
    {adding ? (
      <AddServiceModal
        cloudOrigin={cloudOrigin}
        workers={workers}
        primary={primary}
        previewName={previewName}
        onClose={() => setAdding(false)}
        onCreated={(created) => {
          setCreatedServices((current) => [...current, created]);
          setOpenScripts((current) => [...new Set([...current, ...created.workers])]);
          setShownScripts((current) => [...new Set([...current, ...created.workers.filter((script) => sourceWorkers.some((worker) => worker.script === script))])]);
          onCreated();
        }}
      />
    ) : null}
    </>
  );
}

function PowersSkeleton() {
  return (
    <section className="flex flex-col gap-3.5 pt-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <Skeleton className="h-6 w-48" />
        </div>
        <div className="flex shrink-0 gap-2">
          <Skeleton className="h-8 w-8" />
          <Skeleton className="h-8 w-8" />
        </div>
      </div>
      <div className="grid min-w-0 items-start gap-4 xl:grid-cols-3">
        <WorkerColumnSkeleton />
        <WorkerColumnSkeleton />
        <WorkerColumnSkeleton />
      </div>
    </section>
  );
}

function WorkerColumnSkeleton() {
  return (
    <Panel className="relative">
      <div className="relative z-10">
        <header className="bg-kumo-recessed">
          <div className="flex w-full items-start gap-2.5 p-4 pb-0 text-left">
            <Skeleton className="size-8 shrink-0 rounded-md" />
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <Skeleton className="h-5 w-32" />
              <Skeleton className="h-3 w-24" />
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 px-4 pt-2.5 pb-4">
            <Skeleton className="h-6 w-28 rounded-full" />
            <Skeleton className="h-6 w-16 rounded-full" />
          </div>
        </header>
        <ul className="flex flex-col gap-2 p-3">
          <li className="rounded-lg border border-kumo-line bg-kumo-recessed p-3">
            <Skeleton className="h-4 w-20" />
            <ul className="mt-2 flex flex-col gap-1.5">
              <Skeleton className="h-3 w-full" />
              <Skeleton className="h-3 w-5/6" />
            </ul>
          </li>
          <li className="flex gap-3 rounded-lg border border-kumo-line bg-kumo-recessed p-3">
            <Skeleton className="size-8 shrink-0 rounded-md" />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <Skeleton className="h-4 w-24" />
              <Skeleton className="h-3 w-full" />
              <Skeleton className="h-3 w-4/5" />
            </div>
          </li>
        </ul>
      </div>
    </Panel>
  );
}

function sameScripts(scripts: string[], shown: Set<string>): boolean {
  return scripts.length === shown.size && scripts.every((script) => shown.has(script));
}

function shortLabels(names: string[]): Map<string, string> {
  const prefix = sharedNamePrefix(names);
  return new Map(names.map((name) => [name, prefix && name.startsWith(prefix) ? name.slice(prefix.length) : name]));
}

function sharedNamePrefix(names: string[]): string {
  if (names.length < 2) return "";
  const parts = names.map((name) => name.split("-"));
  const head = parts[0] ?? [];
  let shared = 0;
  while (shared < head.length - 1 && parts.every((part) => part[shared] === head[shared])) shared += 1;
  return shared === 0 ? "" : `${head.slice(0, shared).join("-")}-`;
}

function defaultOpen(workers: Worker[]): string[] {
  return workers.length <= 3 ? workers.map((worker) => worker.script) : [];
}

function initialOpen(workers: Worker[], focus?: string): string[] {
  if (focus && workers.some((worker) => worker.script === focus)) return [focus];
  return defaultOpen(workers);
}

function initialShown(workers: Worker[], focus?: string): string[] {
  if (focus && workers.some((worker) => worker.script === focus)) return bindingView(workers, focus);
  return workers.map((worker) => worker.script);
}

function linkedWorkers(workers: Worker[], shown: Set<string>, hovered: string | null): Set<string> {
  if (!hovered || !shown.has(hovered)) return new Set();
  const lit = new Set<string>([hovered]);
  const worker = workers.find((item) => item.script === hovered);
  for (const link of worker?.links ?? []) {
    if (shown.has(link)) lit.add(link);
  }
  for (const other of workers) {
    if (shown.has(other.script) && other.links.includes(hovered)) lit.add(other.script);
  }
  return lit;
}

function bindingView(workers: Worker[], script: string): string[] {
  const known = new Set(workers.map((worker) => worker.script));
  const worker = workers.find((item) => item.script === script);
  return [...new Set([script, ...(worker?.links ?? []).filter((link) => known.has(link))])];
}

function CardChip({
  children,
  count,
  tone,
}: {
  children: ReactNode;
  count?: number;
  tone: "important" | "minimal";
}) {
  if (tone === "important") {
    return (
      <span className="inline-flex h-6 items-center gap-[5px] rounded-full bg-hyper-primary/10 py-0 pr-2.5 pl-2 text-[12px] font-medium text-hyper-ink outline outline-1 -outline-offset-[0.5px] outline-hyper-primary/40">
        <CheckIcon size={12} className="text-hyper-primary" aria-hidden />
        {children}
      </span>
    );
  }
  return (
    <span className="inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium text-hyper-soft outline outline-1 -outline-offset-[0.5px] outline-hyper-line">
      {children}
      {count != null ? <span className="text-[11px] font-normal text-hyper-subtle">{count}</span> : null}
    </span>
  );
}

function WorkerColumn({
  worker,
  labels,
  open,
  lit,
  onHover,
  onToggle,
}: {
  worker: Worker;
  labels: Map<string, string>;
  open: boolean;
  lit: boolean;
  onHover: (script: string | null) => void;
  onToggle: () => void;
}) {
  const Caret = open ? CaretUpIcon : CaretDownIcon;
  const inspector = useInspectorSelection();
  const selected = inspector?.selection?.type === "worker" && inspector.selection.script === worker.script;
  const primary = worker.summary === "Primary Worker";
  const serviceCount = worker.resources.length;
  const hasMeta = primary || serviceCount > 0 || worker.links.length > 0 || Boolean(worker.branch);
  const { workerTouched, chip, motion } = useLive();
  const workerGlow = workerTouched ? glowClass(chip === "leaving" ? "out" : "in", motion) : "";
  return (
    <Panel className={`relative ${selected ? "outline outline-1 -outline-offset-1 outline-[#A64DFF]" : ""} ${workerGlow}`}>
      {lit ? <span className="pointer-events-none absolute inset-0 z-0 bg-[#F97316]/25" aria-hidden /> : null}
      <div className="relative z-10">
        <header className={`${open ? "border-b border-kumo-line " : ""}${lit ? "" : "bg-kumo-recessed"}`}>
          <div className={`flex w-full items-start gap-2.5 p-4 ${hasMeta ? "pb-0" : ""}`}>
            <button
              type="button"
              className="flex min-w-0 flex-1 cursor-pointer items-start gap-2.5 text-left"
              aria-pressed={selected}
              onClick={() => inspector?.select({ type: "worker", script: worker.script })}
            >
              <WorkerMark />
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="flex min-w-0 items-center gap-1.5">
                  <Text as="span" bold>
                    {worker.name}
                  </Text>
                  <span
                    className={`size-2 shrink-0 rounded-full ${healthTone[worker.health]}`}
                    title={healthTip[worker.health]}
                    aria-label={healthTip[worker.health]}
                    role="img"
                  />
                </span>
                <Text as="span" variant="secondary" size="xs">
                  {worker.script} · Worker
                </Text>
              </div>
            </button>
            <button
              type="button"
              className="flex size-7 shrink-0 items-center justify-center text-hyper-subtle hover:text-hyper-ink"
              aria-expanded={open}
              aria-label={open ? "Collapse" : "Expand"}
              onClick={onToggle}
            >
              <Caret size={14} aria-hidden />
            </button>
          </div>
          {hasMeta ? (
            <div className="flex flex-wrap items-center gap-1.5 px-4 pt-2.5 pb-4">
              {primary ? <CardChip tone="important">Primary Worker</CardChip> : null}
              {serviceCount > 0 ? (
                <CardChip tone="minimal" count={serviceCount}>
                  {serviceCount === 1 ? "Service" : "Services"}
                </CardChip>
              ) : null}
              {worker.links.length > 0 ? (
                <span
                  className="inline-flex h-[26px] shrink-0 items-center rounded-full bg-[#F97316] px-2.5 text-xs font-medium text-[#1C1917]"
                  title="Highlights this worker and the workers it binds to"
                  onMouseEnter={() => onHover(worker.script)}
                  onMouseLeave={() => onHover(null)}
                >
                  {worker.links.length} bindings
                </span>
              ) : null}
              {worker.branch ? <WorkerPreviewMark name={worker.branch} service /> : null}
            </div>
          ) : null}
        </header>
        {open ? (
          worker.resources.length === 0 && worker.bindings.length === 0 ? (
            <div className="p-4">
              <Text variant="secondary" size="sm">
                No connected resources
              </Text>
            </div>
          ) : (
            <ul className="flex flex-col gap-2 p-3">
              {worker.bindings.length > 0 ? <BindingsBlock bindings={worker.bindings} labels={labels} /> : null}
              {worker.resources.map((resource) => (
                <ResourceRow key={`${worker.script}-${resource.kind}-${resource.detail}`} resource={resource} />
              ))}
            </ul>
          )
        ) : null}
      </div>
    </Panel>
  );
}

function bindingLine(binding: Worker["bindings"][number]): string {
  const label = binding.note ? `${binding.variable} · ${binding.note}` : binding.variable;
  return binding.was ? `${label} · was ${binding.was}` : label;
}

function BindingsBlock({ bindings, labels }: { bindings: Worker["bindings"]; labels: Map<string, string> }) {
  const inspector = useInspectorSelection();
  return (
    <li className="rounded-lg border border-kumo-line bg-kumo-recessed p-3">
      <Text as="span" size="sm" bold>
        Bindings
      </Text>
      <ul className="mt-2 flex flex-col gap-1.5">
        {bindings.map((binding) => (
          <li key={`${binding.variable}-${binding.script}`} className="flex items-baseline justify-between gap-3" title={binding.script}>
            <button
              type="button"
              className="min-w-0 truncate text-left text-sm text-hyper-ink hover:text-hyper-primary"
              onClick={() => inspector?.select({ type: "worker", script: binding.script })}
            >
              {labels.get(binding.script) ?? binding.script}
            </button>
            <span className="shrink-0">
              <Text as="span" variant="secondary" size="xs">
                {bindingLine(binding)}
              </Text>
            </span>
          </li>
        ))}
      </ul>
    </li>
  );
}

function BindingLabel({ variable }: { variable: string }) {
  return (
    <span className="flex items-center gap-[5px]">
      <LinkSimpleIcon size={11} className="shrink-0 text-[#525252]" aria-hidden />
      <span className="font-mono text-[11px] leading-[11px] text-[#A1A1A1]">{variable}</span>
    </span>
  );
}

function RelationLine({ relation }: { relation: NonNullable<Resource["relation"]> }) {
  const branch = relation.branch?.trim();
  const target = relation.target?.trim();
  const trailing = branch || target;
  return (
    <div className="flex items-center gap-[5px] pt-1">
      <CornerDownRightIcon />
      <span className="text-[11px] font-medium leading-[11px] text-[#F5F5F5]">{relationTitle(relation.label)}</span>
      {trailing ? (
        <>
          <span className="text-[11px] leading-[11px] text-[#525252]">·</span>
          <span className="font-mono text-[11px] leading-[11px] text-[#5491F6]">{trailing}</span>
        </>
      ) : null}
    </div>
  );
}

/** Wraps a binding or relation line; plays one sweep over it when `sweep` is a class name. */
function EdgeLine({ sweep, children }: { sweep: string | null; children: ReactNode }) {
  if (!sweep) return <>{children}</>;
  return (
    <div className="relative">
      {children}
      <span className={`${sweep} pointer-events-none absolute inset-x-0 bottom-0 h-px`} aria-hidden />
    </div>
  );
}

function ResourceRow({ resource }: { resource: Resource }) {
  const meta = kindOf(resource.kind);
  const inspector = useInspectorSelection();
  const { glow, motion } = useLive();
  const phase = resource.resourceId ? glowPhase(glow, { resourceId: resource.resourceId }) : null;
  const sweep = phase === "in" && motion.sweep ? motion.sweep : null;
  const selected =
    inspector?.selection?.type === "resource" &&
    inspector.selection.kind === resource.kind &&
    inspector.selection.id === resourceKey(resource);
  return (
    <li>
      <button
        type="button"
        aria-pressed={selected}
        onClick={() => inspector?.select({ type: "resource", kind: resource.kind, id: resourceKey(resource) })}
        className={`flex w-full gap-3 rounded-lg border p-3 text-left ${
          selected ? "border-[#A64DFF] bg-[#A64DFF14]" : "border-kumo-line bg-kumo-recessed"
        } ${glowClass(phase, motion)}`}
      >
      <KindIcon kind={resource.kind} />
      <div className="min-w-0 flex flex-1 flex-col gap-0.5">
        <span className="flex flex-wrap items-center gap-2">
          <Text as="span" size="sm" bold>
            {resource.name}
          </Text>
          <span className="text-xs" style={{ color: meta.color }}>
            {meta.label}
          </span>
        </span>
        {resource.variable ? <EdgeLine sweep={sweep}><BindingLabel variable={resource.variable} /></EdgeLine> : (
          <>
            <Text variant="secondary" size="xs">
              {resource.summary}
            </Text>
            <Text variant="secondary" size="xs">
              {resource.detail}
            </Text>
          </>
        )}
        {resource.relation ? <EdgeLine sweep={resource.variable ? null : sweep}><RelationLine relation={resource.relation} /></EdgeLine> : resource.note ? (
          <Text variant="secondary" size="xs">
            {resource.note}
          </Text>
        ) : null}
      </div>
      </button>
    </li>
  );
}


function mergeHealth(workers: Worker[], health?: Record<string, { health: Health; healthDetail: string }>): Worker[] {
  if (!health) return workers;
  return workers.map((worker) => {
    const updated = health[worker.script];
    if (!updated) return worker;
    return { ...worker, health: updated.health ?? worker.health, healthDetail: updated.healthDetail ?? worker.healthDetail };
  });
}

function hostPaneContext(
  selection: CanvasSelection,
  routes: Route[],
  extra: {
    cloudOrigin: string;
    onRefresh?: () => void;
    preview: boolean;
    rules?: ZoneRules;
    zeroTrust?: ArchitectureLive["zeroTrust"];
  },
): HostPaneContext | null {
  if (selection.type !== "route") return null;
  const route = routes.find(
    (item) => item.address === selection.address && item.env === selection.env && item.type === selection.routeType,
  );
  if (!route) return null;
  return {
    route,
    routes,
    rules: extra.rules,
    zeroTrust: extra.zeroTrust,
    cloudOrigin: extra.cloudOrigin,
    preview: extra.preview,
    onRefresh: extra.onRefresh,
  };
}

function servicePaneContext(
  selection: CanvasSelection,
  workers: Worker[],
  routes: Route[],
  _map: OverviewModel | null,
  extra: { cloudOrigin: string; accountId?: string; onRefresh?: () => void; preview: boolean },
): ServicePaneProps | null {
  if (selection.type !== "resource") return null;
  const matches = (resource: Resource) => resource.kind === selection.kind && resourceKey(resource) === selection.id;
  const resource = workers.flatMap((worker) => worker.resources.filter(matches))[0];
  if (!resource) return null;
  const owning = workers.filter((worker) => worker.resources.some(matches));
  const view = viewForSelection(selection, workers, routes) ?? fallbackView(selection);
  return {
    view,
    resource,
    workers: owning,
    cloudOrigin: extra.cloudOrigin,
    accountId: extra.accountId,
    preview: extra.preview,
    productionTarget: resource.relation?.target ?? null,
    onRefresh: extra.onRefresh,
  };
}

function workerPaneContext(
  selection: CanvasSelection,
  workers: Worker[],
  routes: Route[],
  map: OverviewModel | null,
  extra: { source?: string | null; repo: RepoLink | null; openUrl: string; cloudOrigin: string; onRefresh?: () => void },
): WorkerPaneContext | null {
  if (selection.type !== "worker") return null;
  const worker = workers.find((item) => item.script === selection.script);
  if (!worker) return null;
  const own = routes.find((route) => route.enabled && (route.target === worker.script || route.address.toLowerCase().includes("workers.dev")));
  const ownUrl = own ? (own.address.startsWith("http") ? own.address : `https://${own.address.replace(/\/\*$/, "")}`) : "";
  return {
    worker,
    routes,
    facts: map?.facts ?? [],
    source: extra.source,
    repo: extra.repo,
    openUrl: map?.name === worker.script ? extra.openUrl || ownUrl : ownUrl || extra.openUrl,
    freeTierEligible: map?.freeTierEligible ?? false,
    isPrimary: map?.name === worker.script,
    cloudOrigin: extra.cloudOrigin,
    onRefresh: extra.onRefresh,
  };
}

function workerOpenUrl(previewSlug: string, previewUrl: string | null | undefined, map: OverviewModel | null): string {
  if (previewSlug && previewUrl) return previewUrl;
  const site = (map?.urls ?? []).find((url) => url.env === "Production" && url.enabled && url.href.startsWith("https://"));
  return site?.href ?? "";
}

function open(url: string) {
  window.open(url.startsWith("http") ? url : `https://${url}`, "_blank", "noopener");
}



/** The project exists in Flarepunk but has no primary Worker (e.g. it was deleted in Cloudflare). */
function OrphanedProject({
  projectName,
  onChoose,
  onRemoveProject,
}: {
  projectName: string;
  onChoose: () => void;
  onRemoveProject?: () => Promise<void>;
}) {
  const project = friendlyName(projectName) || "This project";
  const [confirming, setConfirming] = useState(false);
  return (
    <div className="p-8">
      <Panel className="flex flex-col gap-3 p-7">
        <div>
          <Badge variant="secondary">Orphaned</Badge>
        </div>
        <Text variant="heading" size="lg" as="h1">
          No primary Worker selected
        </Text>
        <Text variant="secondary">
          {project} isn’t linked to a primary Worker, so it’s orphaned. The Worker may have been removed from Cloudflare. Choose a new Worker, or delete the project from Flarepunk.
        </Text>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="fp-btn fp-btn-primary" onClick={onChoose}>
            <LightningIcon size={14} weight="fill" aria-hidden />
            Choose new Worker
            <ArrowRightIcon size={14} aria-hidden />
          </button>
          {onRemoveProject ? (
            <button type="button" className="fp-btn fp-btn-secondary !text-hyper-danger" onClick={() => setConfirming(true)}>
              <TrashIcon size={14} aria-hidden />
              Delete project
            </button>
          ) : null}
        </div>
      </Panel>
      {confirming && onRemoveProject ? (
        <RemoveProjectModal project={project} onRemove={onRemoveProject} onClose={() => setConfirming(false)} />
      ) : null}
    </div>
  );
}

function RemoveProjectModal({ project, onRemove, onClose }: { project: string; onRemove: () => Promise<void>; onClose: () => void }) {
  const titleId = useId();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      if (!busy) onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  async function remove() {
    setBusy(true);
    setFailed(false);
    try {
      await onRemove();
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }

  return (
    <div className="fp-scrim z-50 flex items-start justify-center overflow-y-auto p-3 sm:p-6" role="presentation">
      <div
        role="dialog"
        aria-modal="true"
        aria-busy={busy || undefined}
        aria-labelledby={titleId}
        className="fp-modal mt-16 flex w-full max-w-[448px] flex-col shadow-[0_24px_64px_#000000CC]"
      >
        <div className="flex items-start gap-3 px-5 pt-[18px]">
          <h2 id={titleId} className="min-w-0 flex-1 truncate text-[16px] font-semibold text-hyper-ink">
            Remove {project} from Flarepunk?
          </h2>
          <button type="button" className="flex size-7 shrink-0 items-center justify-center text-hyper-subtle hover:text-hyper-ink disabled:opacity-40" aria-label="Close" disabled={busy} onClick={onClose}>
            <XIcon size={16} />
          </button>
        </div>
        <div className="flex flex-col gap-4 px-5 pt-4 pb-5">
          <p className="text-[13px] leading-5 text-hyper-subtle">
            Removes the project and its Worker links from Flarepunk. Cloudflare resources stay in your account.
          </p>
          {failed ? <ModalAlert tone="danger" title="Couldn’t remove" body="Could not remove the project. Try again." /> : null}
        </div>
        <div className="flex items-center gap-2 border-t border-hyper-line bg-hyper-sidebar px-4 py-3 sm:px-5">
          <button type="button" className="fp-btn fp-btn-secondary ml-auto h-[34px] px-3 text-[13px] font-medium" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="fp-btn h-[34px] bg-hyper-danger px-3 text-[13px] font-medium text-hyper-on-primary"
            disabled={busy}
            aria-busy={busy || undefined}
            onClick={() => void remove()}
          >
            {busy ? <CircleNotchIcon size={14} className="fp-connect-spin" aria-hidden /> : null}
            Remove
          </button>
        </div>
      </div>
    </div>
  );
}
