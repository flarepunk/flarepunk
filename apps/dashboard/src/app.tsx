import { Text } from "@cloudflare/kumo/components/text";
import { ToastProvider } from "@cloudflare/kumo/components/toast";
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { entitledPacks } from "./api.ts";
import { loadConfig, type DashboardConfig } from "./config.ts";
import { cloudflareName, connectArchitecture, connectArchitectureLive, connectCloudProjects, connectCreateProject, connectDeleteProject, connectDisconnect, connectOrgs, connectSelect, connectSetActiveOrg, connectStatus, connectUpdateProject, connectWorkers, type ArchitectureLive, type ConnectStatus, type OrgSummary } from "./connect-api.ts";
import type { OverviewModel } from "./screens/overview/model.ts";
import { jumpItems, searchWithSelection, type CanvasSelection } from "./screens/overview/selection.ts";
import { enabledPacks } from "./packs/registry.ts";
import { cloudProjectOptions, emptyMemory, iconSrc, isWorkerMissing, memoryFromSession, rememberIcon, resumeTarget, workerFor, type ProjectMemory } from "./project-memory.ts";
import { LiveProvider } from "./live/live-context.tsx";
import { Activity } from "./screens/activity.tsx";
import { Ai } from "./screens/ai.tsx";
import { Code } from "./screens/code/code.tsx";
import { Connect, type ConnectMode } from "./screens/connect.tsx";
import { Start } from "./screens/start/start.tsx";
import { OAuthDone } from "./screens/start/oauth-done.tsx";
import { Invite } from "./screens/invite.tsx";
import { takeInviteToken } from "./screens/invite-token.ts";
import { Organization } from "./screens/organization.tsx";

import { Database } from "./screens/database.tsx";
import { Overview } from "./screens/overview/overview.tsx";
import { NewProject } from "./screens/new-project.tsx";
import { Placeholder } from "./screens/placeholder.tsx";
import { Settings } from "./screens/settings.tsx";
import { Storage } from "./screens/storage.tsx";
import { storageBucket } from "./shell/nav.ts";
import { NavigateProvider } from "./shell/link.tsx";
import type { ProjectOption } from "./shell/project-switch.tsx";
import { Shell } from "./shell/shell.tsx";
import { SupportModal } from "./shell/support-modal.tsx";
import { MissingWorkerModal } from "./shell/missing-worker-modal.tsx";
import type { FeedbackKind } from "./connect-api.ts";
import { applyAppearance, readMode, type ColorMode } from "./theme.ts";

// Blocked until the 6B members gate passes (2026-11-30); also un-hide the menu item in shell/user-menu.tsx.
const ORGANIZATION_ENABLED = false;

const HEALTH_CACHE_MS = 120_000;

/** The invite token from the first `/invite` URL. Memory only; the fragment is removed from the address bar. */
let capturedInvite: { token: string | null } | null = null;
function captureInviteToken(): string | null {
  if (capturedInvite) return capturedInvite.token;
  const token =
    window.location.pathname === "/invite"
      ? takeInviteToken(window.location, (url) => window.history.replaceState(null, "", url))
      : null;
  capturedInvite = { token };
  return token;
}

type ScriptCache = { map: OverviewModel; live: ArchitectureLive | null; liveNotice: string; at: number };

export function App() {
  const [path, setPath] = useState(window.location.pathname);
  const [search, setSearch] = useState(window.location.search);
  const [config, setConfig] = useState<DashboardConfig | null>(null);
  const [ready, setReady] = useState(false);
  const [mode, setMode] = useState<ColorMode>(readMode);
  const [projects, setProjects] = useState<ProjectOption[]>([]);
  const [projectId, setProjectId] = useState("");
  const [memory, setMemory] = useState<ProjectMemory>(emptyMemory);
  const [projectsReady, setProjectsReady] = useState(false);
  const [connection, setConnection] = useState<ConnectStatus | null>(null);
  const [connectionResolved, setConnectionResolved] = useState(false);
  const [mapModel, setMapModel] = useState<OverviewModel | null>(null);
  const [mapLoading, setMapLoading] = useState(false);
  const [mapNotice, setMapNotice] = useState("");
  const [live, setLive] = useState<ArchitectureLive | null>(null);
  const [liveLoading, setLiveLoading] = useState(false);
  const [liveNotice, setLiveNotice] = useState("");
  const [refreshCount, setRefreshCount] = useState(0);
  const [previewListTick, setPreviewListTick] = useState(0);
  const [feedback, setFeedback] = useState<FeedbackKind | null>(null);
  // Selected project whose primary Worker is gone from Cloudflare.
  const [missing, setMissing] = useState<{ projectId: string; worker: string } | null>(null);
  const [inviteToken, setInviteToken] = useState<string | null>(captureInviteToken);
  const [orgs, setOrgs] = useState<OrgSummary[]>([]);
  const [orgTick, setOrgTick] = useState(0);
  const loadedScript = useRef("");
  const switchGen = useRef(0);
  // Project picked in the switcher whose Worker select is still in flight; shown as current right away.
  const [switching, setSwitching] = useState<string | null>(null);
  const switchToken = useRef(0);
  // Worker the in-flight switch is heading to (undefined when not switching). Responses for any other Worker are not shown.
  const switchWorker = useRef<string | null | undefined>(undefined);
  const restored = useRef(false);
  // False until the saved project has been restored after connecting.
  const [restoreDone, setRestoreDone] = useState(false);
  const [firstRun, setFirstRun] = useState(() => {
    try {
      return sessionStorage.getItem("fp-first-run") === "1";
    } catch {
      return false;
    }
  });
  const [launching, setLaunching] = useState(false);
  const [pendingHome, setPendingHome] = useState(false);
  const pendingHomeFor = useRef("");
  const mapReadyFor = useRef("");
  const cacheRef = useRef(new Map<string, ScriptCache>());
  const memoryRef = useRef(memory);
  memoryRef.current = memory;
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;

  function waitForHome(script: string) {
    if (mapReadyFor.current === script || loadedScript.current === script) {
      pendingHomeFor.current = "";
      setPendingHome(false);
      return;
    }
    pendingHomeFor.current = script;
    setPendingHome(true);
  }

  function releaseHomeIfReady(script: string) {
    mapReadyFor.current = script;
    if (pendingHomeFor.current !== script) return;
    pendingHomeFor.current = "";
    setPendingHome(false);
  }

  function go(href: string) {
    const url = new URL(href, window.location.origin);
    if (url.pathname === window.location.pathname && url.search === window.location.search) return;
    const apply = () => {
      window.history.pushState(null, "", url.pathname + url.search);
      setPath(url.pathname);
      setSearch(url.search);
    };
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!reduce && typeof document.startViewTransition === "function") {
      document.startViewTransition(() => {
        flushSync(apply);
      });
      return;
    }
    apply();
  }

  function replaceSearch(next: string) {
    const url = `${window.location.pathname}${next}`;
    if (`${window.location.pathname}${window.location.search}` === url) return;
    window.history.replaceState(null, "", url);
    setSearch(next);
  }

  /** Loading or reloading a project closes any open inspector pane (drops `?sel=`). */
  function closeInspector() {
    const next = searchWithSelection(window.location.search, null);
    if (next === window.location.search) return;
    window.history.replaceState(null, "", `${window.location.pathname}${next}`);
    setSearch(next);
  }

  function persist(next: ProjectMemory) {
    setMemory(next);
    memoryRef.current = next;
  }

  function remember(id: string, script: string | null) {
    const workers = { ...memoryRef.current.workers };
    if (script) workers[id] = script;
    else delete workers[id];
    persist({ id, workers, icons: memoryRef.current.icons });
  }

  function onProjectIcon(id: string) {
    const script = id === projectId ? connection?.scriptName || memoryRef.current.workers[id] : memoryRef.current.icons[id];
    if (!script) return;
    const next = rememberIcon(memoryRef.current, id, script);
    if (next === memoryRef.current) return;
    persist(next);
  }

  async function selectWorkerFor(id: string, script: string | null) {
    if (!config) return;
    const gen = ++switchGen.current;
    await connectSelect(config.cloudOrigin, script);
    if (gen !== switchGen.current) return;
    if (id !== projectIdRef.current) closeInspector();
    setProjectId(id);
    setConnection((current) => ({
      status: "connected",
      scriptName: script,
      accountId: current?.accountId,
      accountName: current?.accountName,
      zoneName: current?.zoneName,
      email: current?.email,
      org: current?.org,
    }));
    remember(id, script);
  }

  /** Open the project with no Worker selected and ask for a replacement or removal. */
  async function openMissing(id: string, worker: string) {
    await selectWorkerFor(id, null).catch(() => {});
    setProjectId(id);
    setMissing({ projectId: id, worker });
    go("/");
  }

  useEffect(() => {
    applyAppearance("flarepunk", mode);
  }, [mode]);

  useEffect(() => {
    const onPop = () => {
      setPath(window.location.pathname);
      setSearch(window.location.search);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    void loadConfig().then(async (next) => {
      setConfig(next);
      await entitledPacks(next);
      setReady(enabledPacks(["core"]).includes("core"));
    });
  }, []);

  // Projects live in cloud, scoped to the session's active Organization; reload when the sign-in or org changes.
  useEffect(() => {
    if (!config || connection?.status !== "connected") {
      setProjects([]);
      // Not ready while signed out: on sign-in the restore effect runs in the same commit as the fetch below and would
      // otherwise see a stale `true` with an empty list, pick "first run" and never retry once the real list arrives.
      setProjectsReady(false);
      return;
    }
    const controller = new AbortController();
    setProjectsReady(false);
    void connectCloudProjects(config.cloudOrigin, controller.signal)
      .then((listed) => {
        if (controller.signal.aborted) return;
        const options = cloudProjectOptions(listed);
        setProjects(options);
        const restoredMemory = memoryFromSession(memoryRef.current, options, connection?.scriptName);
        if (restoredMemory !== memoryRef.current) persist(restoredMemory);
      })
      .catch(() => {
        if (!controller.signal.aborted) setProjects([]);
      })
      .finally(() => {
        if (!controller.signal.aborted) setProjectsReady(true);
      });
    return () => controller.abort();
  }, [config, connection?.status, connection?.org?.id, connectionResolved]);

  useEffect(() => {
    if (!config) return;
    let cancelled = false;
    void connectStatus(config.cloudOrigin)
      .then((next) => {
        if (!cancelled) setConnection(next);
      })
      .catch(() => {
        if (!cancelled) setConnection({ status: "disconnected" });
      })
      .finally(() => {
        if (!cancelled) setConnectionResolved(true);
      });
    return () => {
      cancelled = true;
    };
  }, [config]);

  const signedIn = connection?.status === "connected";
  useEffect(() => {
    if (!config || !signedIn) {
      setOrgs([]);
      return;
    }
    const controller = new AbortController();
    connectOrgs(config.cloudOrigin, controller.signal)
      .then(setOrgs)
      .catch(() => {
        if (!controller.signal.aborted) setOrgs([]);
      });
    return () => controller.abort();
  }, [config, signedIn, connection?.org?.id, orgTick]);

  useEffect(() => {
    if (connection?.status !== "connected") {
      restored.current = false;
      setRestoreDone(false);
      pendingHomeFor.current = "";
      setLaunching(false);
      setPendingHome(false);
      return;
    }
    if (restored.current || !projectsReady || !connectionResolved || launching || !config) return;
    restored.current = true;
    const cloudOrigin = config.cloudOrigin;
    const currentScript = connection.scriptName;
    void (async () => {
      try {
        await restore();
      } finally {
        setRestoreDone(true);
      }
    })();
    async function restore() {
      closeInspector();
      let available: string[] | null = null;
      try {
        available = (await connectWorkers(cloudOrigin)).map((row) => row.name);
      } catch {
        available = null;
      }
      const target = resumeTarget(projects, memoryRef.current, available);
      if (target.kind === "picker") {
        setLaunching(true);
        holdFirstRun(false);
        if (path !== "/") go("/");
        return;
      }
      if (target.kind === "missing") {
        holdFirstRun(false);
        await openMissing(target.projectId, target.scriptName);
        return;
      }
      if (target.kind === "assign") {
        holdFirstRun(false);
        setProjectId(target.projectId);
        await selectWorkerFor(target.projectId, null).catch(() => {});
        if (path !== "/") go("/");
        return;
      }
      if (currentScript === target.scriptName) {
        setProjectId(target.projectId);
        remember(target.projectId, target.scriptName);
        waitForHome(target.scriptName);
        holdFirstRun(false);
        return;
      }
      try {
        await selectWorkerFor(target.projectId, target.scriptName);
        waitForHome(target.scriptName);
        holdFirstRun(false);
        if (path !== "/") go("/");
      } catch (reason) {
        pendingHomeFor.current = "";
        setPendingHome(false);
        if (isWorkerMissing(reason)) {
          holdFirstRun(false);
          await openMissing(target.projectId, target.scriptName);
          return;
        }
        setLaunching(true);
        holdFirstRun(false);
        if (path !== "/") go("/");
      }
    }
  }, [projectsReady, connectionResolved, projects, memory, connection, config, path, launching]);

  useEffect(() => {
    if (!config || connection?.status !== "connected" || !connection.scriptName) {
      loadedScript.current = "";
      mapReadyFor.current = "";
      setMapModel(null);
      setMapLoading(false);
      setMapNotice("");
      setLive(null);
      setLiveLoading(false);
      setLiveNotice("");
      return;
    }
    const script = connection.scriptName;
    const cached = cacheRef.current.get(script);
    const switching = loadedScript.current !== script;
    let cancelled = false;
    const superseded = () => switchWorker.current !== undefined && switchWorker.current !== script;
    if (cached && switching) {
      loadedScript.current = script;
      setMapModel(cached.map);
      setLive(cached.live);
      setLiveNotice(cached.liveNotice);
      setMapNotice("");
      setMapLoading(false);
      setLiveLoading(Date.now() - cached.at > HEALTH_CACHE_MS);
      releaseHomeIfReady(script);
    } else if (switching) {
      loadedScript.current = "";
      mapReadyFor.current = "";
      setMapModel(null);
      setLive(null);
      setMapLoading(true);
      setLiveLoading(true);
    } else if (!cached || Date.now() - cached.at > HEALTH_CACHE_MS) {
      setLiveLoading(true);
      releaseHomeIfReady(script);
    } else {
      releaseHomeIfReady(script);
    }
    setMapNotice("");
    if (!cached) setLiveNotice("");

    const notices: Record<string, string> = {
      scan_failed: "Could not read that Worker. The grant may be missing workers-scripts.metadata_read.",
      not_connected: "Connect Cloudflare and choose a Worker.",
      worker_not_selected: "Choose a Worker on the Connect screen.",
    };

    void connectArchitecture(config.cloudOrigin)
      .then((next) => {
        if (cancelled) return;
        const prev = cacheRef.current.get(script);
        // A project switch is in flight: cache this result but keep the switch skeletons on screen.
        if (superseded()) {
          cacheRef.current.set(script, { map: next, live: prev?.live ?? null, liveNotice: prev?.liveNotice ?? "", at: Date.now() });
          return;
        }
        loadedScript.current = script;
        setMapModel(next);
        cacheRef.current.set(script, { map: next, live: prev?.live ?? null, liveNotice: prev?.liveNotice ?? "", at: Date.now() });
        releaseHomeIfReady(script);
      })
      .catch((reason: unknown) => {
        if (cancelled || superseded()) return;
        setMapModel(null);
        const code = reason instanceof Error ? reason.message : "scan_failed";
        setMapNotice(notices[code] ?? "Could not load the Worker config.");
        releaseHomeIfReady(script);
      })
      .finally(() => {
        if (!cancelled && !superseded()) setMapLoading(false);
      });

    void connectArchitectureLive(config.cloudOrigin)
      .then((next) => {
        if (cancelled) return;
        const prev = cacheRef.current.get(script);
        if (prev) cacheRef.current.set(script, { ...prev, live: next, liveNotice: "", at: Date.now() });
        if (superseded()) return;
        setLive(next);
      })
      .catch((reason: unknown) => {
        if (cancelled || superseded()) return;
        const code = reason instanceof Error ? reason.message : "live_failed";
        const notice = notices[code] ?? "Could not load live Worker details.";
        setLiveNotice(notice);
        const prev = cacheRef.current.get(script);
        if (prev) cacheRef.current.set(script, { ...prev, liveNotice: notice });
      })
      .finally(() => {
        if (!cancelled && !superseded()) setLiveLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [config, refreshCount, connection?.scriptName]);

  const scriptName = connection?.scriptName || "";
  const listedProjects = projects.length > 0 ? projects : scriptName ? [{ id: scriptName, name: scriptName, workers: [scriptName] }] : [];
  const shownProjects = listedProjects.map((item) => {
    const script =
      item.id === switching
        ? memory.icons[item.id] || workerFor(item, memory.workers)
        : item.id === projectId
          ? scriptName || memory.icons[item.id] || workerFor(item, memory.workers)
          : memory.icons[item.id] ?? null;
    return { ...item, icon: iconSrc(config?.connectOrigin, script) };
  });
  // Until the saved project is restored, don't show the newest project as if it were selected.
  const restoring = connection?.status === "connected" && projects.length > 0 && !projectId && !restoreDone;
  const shownId = switching ?? projectId;
  const project = restoring ? null : shownProjects.find((item) => item.id === shownId) ?? shownProjects[0] ?? null;
  const connectProject = projects.find((item) => item.id === projectId);
  const connectMode: ConnectMode =
    connection?.status !== "connected"
      ? "grant"
      : projects.length === 0
        ? "bootstrap"
        : connectProject && workerFor(connectProject, memory.workers) === null
          ? "assign"
          : "rebind";

  function upsertProject(option: ProjectOption) {
    setProjects((current) => {
      const without = current.filter((item) => item.id !== option.id);
      return [...without, option];
    });
  }

  /** First launch: reuse a Project that already has this Worker, else one named after it, else create it. */
  async function bootstrapFromWorker(name: string) {
    if (!config) throw new Error("not_connected");
    const existing = projects.find((item) => item.workers.includes(name)) ?? projects.find((item) => item.name === name);
    const project = existing
      ? await connectUpdateProject(config.cloudOrigin, { id: existing.id, primary_script: name })
      : await connectCreateProject(config.cloudOrigin, { name: await freeProjectName(name), primary_script: name });
    upsertProject({ id: project.id, name: project.name, workers: project.primary_script ? [project.primary_script] : [] });
    setProjectId(project.id);
    remember(project.id, name);
  }

  /** A hosted Project has one primary Worker; setting it replaces the previous one. */
  async function setPrimaryWorker(id: string, name: string | null) {
    if (!config) throw new Error("not_connected");
    const project = await connectUpdateProject(config.cloudOrigin, { id, primary_script: name });
    setProjects((current) => current.map((item) => (item.id === id ? { ...item, workers: project.primary_script ? [project.primary_script] : [] } : item)));
    remember(id, name);
  }

  async function ensureProject(name: string) {
    if (projectId && projects.some((item) => item.id === projectId)) {
      await setPrimaryWorker(projectId, name);
      return;
    }
    await bootstrapFromWorker(name);
  }

  /** Project names are unique per Organization; a Worker name already used as a Project name gets a numbered suffix. */
  async function freeProjectName(base: string): Promise<string> {
    const taken = new Set(projects.map((item) => item.name));
    if (!taken.has(base)) return base;
    for (let n = 2; n < 100; n++) {
      const candidate = `${base}-${n}`;
      if (!taken.has(candidate)) return candidate;
    }
    return `${base}-${Date.now().toString(36)}`;
  }

  async function createProjectFromWorker(name: string) {
    if (!config) throw new Error("not_connected");
    const project = await connectCreateProject(config.cloudOrigin, { name: await freeProjectName(name), primary_script: name });
    upsertProject({ id: project.id, name: project.name, workers: project.primary_script ? [project.primary_script] : [] });
    setProjectId(project.id);
    remember(project.id, name);
  }

  async function deleteCurrentProject() {
    if (!config || !projectId) throw new Error("not_found");
    const id = projectId;
    await connectDeleteProject(config.cloudOrigin, id);
    setMissing((current) => (current?.projectId === id ? null : current));
    const remaining = projects.filter((item) => item.id !== id);
    setProjects(remaining);
    const workers = { ...memoryRef.current.workers };
    const icons = { ...memoryRef.current.icons };
    delete workers[id];
    delete icons[id];
    if (remaining[0]) {
      persist({ id: remaining[0].id, workers, icons });
      const next = remaining[0];
      const worker = workerFor(next, workers);
      if (!worker) {
        setProjectId(next.id);
        await selectWorkerFor(next.id, null).catch(() => {});
        go("/");
        return;
      }
      try {
        await selectWorkerFor(next.id, worker);
      } catch (reason) {
        if (isWorkerMissing(reason)) {
          await openMissing(next.id, worker);
          return;
        }
      }
      go("/");
      return;
    }
    persist({ id: "", workers, icons });
    setProjectId("");
    setLaunching(true);
    go("/");
  }

  /** Swap a deleted primary Worker for one that exists, then drop the stale link. */
  async function replaceMissingWorker(id: string, stale: string, name: string) {
    await selectWorkerFor(id, name);
    await setPrimaryWorker(id, name);
    cacheRef.current.delete(stale);
    if (memoryRef.current.icons[id] === stale) {
      const icons = { ...memoryRef.current.icons };
      delete icons[id];
      persist({ ...memoryRef.current, icons });
    }
    setMissing(null);
    go("/");
  }

  /** MCP changed the selected Worker's graph: drop its cache and rescan past the cloud's 30 s cache. */
  function refetchGraph(script: string) {
    if (!config || loadedScript.current !== script) return;
    cacheRef.current.delete(script);
    void connectArchitecture(config.cloudOrigin, undefined, true)
      .then((next) => {
        if (loadedScript.current !== script) return;
        setMapModel(next);
        const prev = cacheRef.current.get(script);
        cacheRef.current.set(script, { map: next, live: prev?.live ?? null, liveNotice: prev?.liveNotice ?? "", at: Date.now() });
      })
      .catch(() => {});
  }

  /** The active org changed on the server: reload status (and with it the stream) and the org list. */
  async function refreshOrg() {
    if (!config) return;
    cacheRef.current.clear();
    try {
      setConnection(await connectStatus(config.cloudOrigin));
    } catch {
      /* the next status read corrects it */
    }
    setOrgTick((count) => count + 1);
  }

  async function switchOrg(orgId: string) {
    if (!config) return;
    try {
      await connectSetActiveOrg(config.cloudOrigin, orgId);
    } catch {
      /* the refresh below shows the org the server really has */
    }
    await refreshOrg();
  }

  function leaveInvite() {
    setInviteToken(null);
    capturedInvite = { token: null };
    go("/");
  }

  function clearCloudflare() {
    const script = connection?.scriptName;
    if (script) cacheRef.current.delete(script);
    setConnection({ status: "disconnected" });
    setMapModel(null);
    setMapLoading(false);
    setMapNotice("");
    setLive(null);
    setLiveLoading(false);
    setLiveNotice("");
  }

  async function logout() {
    if (!config) return;
    await connectDisconnect(config.cloudOrigin);
    cacheRef.current.clear();
    clearCloudflare();
    setLaunching(false);
    holdFirstRun(false);
    if (window.location.pathname !== "/" || window.location.search) {
      window.history.replaceState(null, "", "/");
    }
    setPath("/");
    setSearch("");
  }

  /** Show the target Worker's map now (cached) or skeletons, before the select round trip returns. */
  function previewSwitch(worker: string | null) {
    if (worker && worker === connection?.scriptName) return;
    const cached = worker ? cacheRef.current.get(worker) : undefined;
    setMapNotice("");
    if (worker && cached) {
      loadedScript.current = worker;
      setMapModel(cached.map);
      setLive(cached.live);
      setLiveNotice(cached.liveNotice);
      setMapLoading(false);
      setLiveLoading(Date.now() - cached.at > HEALTH_CACHE_MS);
      return;
    }
    loadedScript.current = "";
    mapReadyFor.current = "";
    setMapModel(null);
    setLive(null);
    setLiveNotice("");
    setMapLoading(true);
    setLiveLoading(Boolean(worker));
  }

  function onProject(id: string) {
    const next = shownProjects.find((item) => item.id === id);
    if (!next) return;
    const worker = workerFor(next, memory.workers);
    if (id === projectId && (!worker || connection?.scriptName === worker)) return;
    if (id !== projectId) closeInspector();
    const token = ++switchToken.current;
    switchWorker.current = worker;
    setSwitching(id);
    previewSwitch(worker);
    if (!worker) {
      setProjectId(id);
      remember(id, null);
      go("/");
    }
    void selectWorkerFor(id, worker)
      .catch((reason: unknown) => {
        if (token !== switchToken.current) return;
        if (worker && isWorkerMissing(reason)) {
          void openMissing(id, worker);
          return;
        }
        // Select failed: reload whatever Worker the session still has.
        switchWorker.current = undefined;
        loadedScript.current = "";
        setRefreshCount((count) => count + 1);
      })
      .finally(() => {
        if (token !== switchToken.current) return;
        switchWorker.current = undefined;
        setSwitching(null);
      });
  }

  useEffect(() => {
    if (path === "/database") go("/databases");
    if (path === "/agent") go("/ai");
  }, [path]);

  const inviting = inviteToken !== null || path === "/invite";
  const showStart = Boolean(config) && connectionResolved && (connection?.status !== "connected" || (!inviting && (firstRun || launching || pendingHome)));

  function holdFirstRun(next: boolean) {
    setFirstRun(next);
    try {
      if (next) sessionStorage.setItem("fp-first-run", "1");
      else sessionStorage.removeItem("fp-first-run");
    } catch {
      /* ignore */
    }
  }

  return (
    <ToastProvider>
    <NavigateProvider go={go}>
    <LiveProvider
      enabled={connection?.status === "connected" && Boolean(config?.cloudOrigin)}
      cloudOrigin={config?.cloudOrigin ?? ""}
      orgId={connection?.org?.id ?? null}
      selectedScript={connection?.scriptName || null}
      selectedPreviewOnly={mapModel?.previewOnly === true}
      linked={connection?.linked}
      agentReconnect={connection?.agent_reconnect === true}
      onPreviewList={() => setPreviewListTick((count) => count + 1)}
      onGraph={refetchGraph}
    >
      {path === "/oauth/done" ? (
        <OAuthDone />
      ) : !config || !connectionResolved ? (
        <div className="fp-start" />
      ) : showStart ? (
        <Start
          cloudOrigin={config.cloudOrigin}
          docsUrl={config.docsUrl}
          repoUrl={config.repoUrl}
          status={connection}
          hold={firstRun}
          launching={launching}
          resuming={pendingHome}
          ensureProject={ensureProject}
          onStatus={setConnection}
          onHold={holdFirstRun}
          onGranted={() => {}}
          onLogout={() => {
            void logout();
          }}
          onLaunched={(name) => {
            holdFirstRun(false);
            setLaunching(false);
            setConnection({
              status: "connected",
              scriptName: name,
              accountId: connection?.accountId,
              accountName: connection?.accountName,
              zoneName: connection?.zoneName,
              email: connection?.email,
              org: connection?.org,
            });
            waitForHome(name);
            go("/");
          }}
          onHome={() => {
            if (window.location.pathname === "/" && window.location.search === "") {
              if (path !== "/") setPath("/");
              if (search) setSearch("");
              return;
            }
            window.history.replaceState(null, "", "/");
            setPath("/");
            setSearch("");
          }}
        />
      ) : (
      <Shell
        path={path}
        repoUrl={config?.repoUrl}
        projects={shownProjects}
        project={project}
        projectLoading={restoring}
        projectSwitching={switching !== null || mapLoading}
        members={[]}
        userName={cloudflareName(connection)}
        services={jumpItems(mapModel?.workers ?? [], mapModel?.routes ?? [])}
        orgs={orgs}
        onOrg={(id) => void switchOrg(id)}
        onOrganization={() => go("/organization")}
        onProject={onProject}
        onIcon={onProjectIcon}
        onCreate={() => go("/new")}
        onSupport={() => setFeedback("support")}
        onFeedback={() => setFeedback("feature")}
        onLogout={() => {
          void logout();
        }}
        onJump={(selection: CanvasSelection) => {
          const next = searchWithSelection(path === "/" ? search : "", selection);
          if (path === "/") {
            replaceSearch(next);
            return;
          }
          go(`/${next}`);
        }}
      >
        {inviting && config ? (
          <Invite
            cloudOrigin={config.cloudOrigin}
            token={inviteToken}
            onCancel={leaveInvite}
            onJoined={() => {
              setInviteToken(null);
              capturedInvite = { token: null };
              void refreshOrg();
              go("/");
            }}
          />
        ) : path === "/" ? (
          <Overview
            resolved={connectionResolved}
            map={mapModel}
            mapLoading={mapLoading}
            mapNotice={mapNotice}
            live={live}
            liveLoading={liveLoading}
            liveNotice={liveNotice}
            previewHref={config ? `${config.connectOrigin.replace(/\/$/, "")}/connect/v1/preview` : ""}
            cloudOrigin={config?.cloudOrigin ?? ""}
            accountId={connection?.accountId ?? ""}
            previewListTick={previewListTick}
            search={search}
            onSearch={replaceSearch}
            onConnect={() => go("/connect")}
            onRefresh={() => setRefreshCount((count) => count + 1)}
            onSwitchEnvironment={(nextScript) => {
              const id = project?.id ?? projectId;
              if (!id) return;
              void selectWorkerFor(id, nextScript).catch(() => {});
            }}
            projectName={project?.name ?? ""}
            attachedWorkers={project?.workers ?? []}
            onRemoveProject={projectId ? deleteCurrentProject : undefined}
            orphaned={connection?.status === "connected" && Boolean(project) && !connection.scriptName}
            onEnvironmentRemoved={async ({ preview, script, production }) => {
              if (preview) return;
              const id = project?.id ?? projectId;
              cacheRef.current.delete(script);
              if (id && production && production !== script) {
                await setPrimaryWorker(id, production).catch(() => {});
                await selectWorkerFor(id, production).catch(() => {});
              } else if (id && project?.workers.includes(script)) {
                await setPrimaryWorker(id, null).catch(() => {});
              }
            }}
          />
        ) : !config || !ready ? null : path === "/connect" ? (
          <Connect
            cloudOrigin={config.cloudOrigin}
            projectName={connectMode === "bootstrap" ? "" : project?.name ?? ""}
            mode={connectMode}
            ensureProject={ensureProject}
            onWorkerCleared={() => {
              const script = connection?.scriptName;
              if (script) cacheRef.current.delete(script);
              if (projectId && script) void setPrimaryWorker(projectId, null).catch(() => {});
              setConnection((current) =>
                current ? { ...current, status: "connected", scriptName: null } : { status: "connected" },
              );
              setMapModel(null);
              setMapLoading(false);
              setMapNotice("");
              setLive(null);
              setLiveLoading(false);
              setLiveNotice("");
            }}
            onSelected={(name, selected) => {
              const id = projectId || project?.id || "";
              if (id) remember(id, name);
              setConnection({
                status: "connected",
                scriptName: name,
                accountId: connection?.accountId,
                accountName: connection?.accountName,
                zoneName: connection?.zoneName,
                email: connection?.email,
                org: connection?.org,
              });
              if (selected) {
                loadedScript.current = name;
                cacheRef.current.set(name, { map: selected.map, live: selected.live, liveNotice: selected.liveNotice, at: Date.now() });
                setMapModel(selected.map);
                setMapLoading(false);
                setMapNotice("");
                setLive(selected.live);
                setLiveLoading(false);
                setLiveNotice(selected.liveNotice);
              }
              go("/");
            }}
          />
        ) : ORGANIZATION_ENABLED && path === "/organization" ? (
          <Organization
            cloudOrigin={config.cloudOrigin}
            org={connection?.org ?? null}
            accountEmail={connection?.email ?? ""}
            onChanged={() => void refreshOrg()}
            onLeft={() => {
              void refreshOrg();
              go("/");
            }}
          />
        ) : path === "/activity" ? (
          <Activity cloudOrigin={config?.cloudOrigin ?? ""} />
        ) : path === "/new" ? (
          connection?.status === "connected" ? (
            <NewProject
              cloudOrigin={config.cloudOrigin}
              status={connection}
              takenWorkers={[...new Set(shownProjects.flatMap((item) => item.workers))]}
              ensureProject={createProjectFromWorker}
              onLaunched={(name) => {
                setConnection({
                  status: "connected",
                  scriptName: name,
                  accountId: connection.accountId,
                  accountName: connection.accountName,
                  zoneName: connection.zoneName,
                  email: connection.email,
                  org: connection.org,
                });
                go("/");
              }}
              onCancel={() => go("/")}
            />
          ) : (
            <Text variant="secondary">Connect Cloudflare before launching a project.</Text>
          )
        ) : path === "/settings" ? (
          <Settings
            cloudOrigin={config.cloudOrigin}
            project={projects.find((item) => item.id === projectId) ?? null}
            workerName={scriptName}
            onChangeWorker={() => go("/connect")}
            onRenamed={(name) => {
              setProjects((current) => current.map((item) => (item.id === projectId ? { ...item, name } : item)));
            }}
            onDeleted={deleteCurrentProject}
          />
        ) : (
          <Screen
            key={connection?.scriptName ?? "none"}
            path={path}
            search={search}
            go={go}
            cloudOrigin={config.cloudOrigin}
            connection={connection}
            connectionResolved={connectionResolved}
          />
        )}
      </Shell>
      )}
      {feedback && config ? (
        <SupportModal
          cloudOrigin={config.cloudOrigin}
          project={project?.name ?? connection?.scriptName ?? ""}
          initialKind={feedback}
          onClose={() => setFeedback(null)}
        />
      ) : null}
      {missing && config && missing.projectId === projectId && !showStart ? (
        <MissingWorkerModal
          key={`${missing.projectId}:${missing.worker}`}
          cloudOrigin={config.cloudOrigin}
          projectName={projects.find((item) => item.id === missing.projectId)?.name ?? ""}
          missingWorker={missing.worker}
          takenWorkers={[...new Set(projects.filter((item) => item.id !== missing.projectId).flatMap((item) => item.workers))]}
          onChoose={(name) => replaceMissingWorker(missing.projectId, missing.worker, name)}
          onRemove={deleteCurrentProject}
          onClose={() => setMissing(null)}
        />
      ) : null}
    </LiveProvider>
    </NavigateProvider>
    </ToastProvider>
  );
}

function Screen({
  path,
  search,
  go,
  cloudOrigin,
  connection,
  connectionResolved,
}: {
  path: string;
  search: string;
  go: (href: string) => void;
  cloudOrigin: string;
  connection: ConnectStatus | null;
  connectionResolved: boolean;
}) {
  if (path === "/ai") {
    return (
      <Ai
        cloudOrigin={cloudOrigin}
        resolved={connectionResolved}
        connected={connection?.status === "connected"}
        scriptName={connection?.scriptName || ""}
      />
    );
  }
  if (path === "/agent") return null;
  if (path === "/databases") return <Database cloudOrigin={cloudOrigin} />;
  if (path.startsWith("/databases/")) {
    const rest = path.slice("/databases/".length);
    const slash = rest.indexOf("/");
    if (slash === -1) return <LegacyDatabaseRedirect id={rest} go={go} />;
    const service = rest.slice(0, slash);
    const slug = decodeURIComponent(rest.slice(slash + 1));
    if ((service === "d1" || service === "kv" || service === "vectorize") && slug) {
      return <Database cloudOrigin={cloudOrigin} service={service} slug={slug} />;
    }
    return <Text>Not found.</Text>;
  }
  if (path === "/database") return null;
  if (path === "/storage") return <Storage cloudOrigin={cloudOrigin} />;
  if (path.startsWith("/storage/")) {
    const bucket = storageBucket(path);
    if (bucket) return <Storage cloudOrigin={cloudOrigin} bucket={bucket} search={search} />;
    return <Text>Not found.</Text>;
  }
  if (path === "/code") return <Code cloudOrigin={cloudOrigin} connection={connection} resolved={connectionResolved} />;
  if (path === "/queues" || path === "/logs") return <Placeholder path={path} />;

  return <Text>Not found.</Text>;
}

function LegacyDatabaseRedirect({ id, go }: { id: string; go: (href: string) => void }) {
  useEffect(() => {
    go(`/databases/d1/${encodeURIComponent(id)}`);
  }, [go, id]);
  return null;
}
