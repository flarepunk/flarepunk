import { useKumoToastManager } from "@cloudflare/kumo/components/toast";
import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { connectActivity, connectCloudProjects, connectLiveUrl } from "../connect-api.ts";
import { useNavigate } from "../shell/link.tsx";
import { ActivityStream, type StreamBatch } from "./activity-stream.ts";
import { motionClasses, touchesWorker, type MotionClasses } from "./glow.ts";
import { closeGlow, dropFaded, glowForToasts, nextGlowDrop, type GlowEntry } from "./glow-lifecycle.ts";
import { LiveFeed, shouldKick, type SocketHandlers } from "./live-socket.ts";
import { chipState, nextDisplay, nextDisplayChange, type ChipState, type DisplayCall } from "./presence-display.ts";
import type { PresenceCall } from "./presence.ts";
import { createCloudProjectsStore, type CloudProjectsState } from "./cloud-projects.ts";
import { ALL_STORE_KEYS, createInvalidator, createRequestIdFilter, foldBatch } from "./dispatch.ts";
import { bindRetryTriggers } from "./retry-triggers.ts";
import { streamKey } from "./stream-key.ts";
import { isOAuthMessage } from "../screens/start/oauth-done.tsx";
import { planReturn, planToasts, toastAddOrder, TOAST_MS, updateToast, type Toast } from "./toast-policy.ts";
import type { ActivityEvent, StoreKey } from "./types.ts";

export const FEED_CAP = 200;

export type LiveState = {
  /** Newest first, at most FEED_CAP. */
  events: ActivityEvent[];
  /** The stream got a 401: the Cloudflare session is gone. */
  unauthorized: boolean;
  /** True once the first page has arrived. */
  loaded: boolean;
  projects: CloudProjectsState;
  selectedScript: string | null;
  /** From `/connect/status`: the session has a Cloudflare connection for agent activity. Undefined until known. */
  linked: boolean | undefined;
  /** From `/connect/status`: the agent's Cloudflare sign-in needs renewing. */
  agentReconnect: boolean;
  /** Write tool calls in flight right now (the presence chip). Empty when none or when polling. */
  presence: PresenceCall[];
  /** In-flight and just-ended calls the chip shows: the live calls plus those lingering for 4 s. */
  presenceDisplay: DisplayCall[];
  /** The presence chip's phase. `leaving` is the last 300 ms before it hides. */
  chip: ChipState;
  /** A displayed call targets a Project whose primary_script is the selected Worker: outline the Worker column. */
  workerTouched: boolean;
  /** One entry per open toast that has glow targets. Read it with `glowPhase`. */
  glow: GlowEntry[];
  /** Static classes under prefers-reduced-motion, animated otherwise. */
  motion: MotionClasses;
};

const empty: LiveState = {
  events: [],
  unauthorized: false,
  loaded: false,
  projects: { projects: [], loaded: false, error: null },
  selectedScript: null,
  linked: undefined,
  agentReconnect: false,
  presence: [],
  presenceDisplay: [],
  chip: "hidden",
  workerTouched: false,
  glow: [],
  motion: motionClasses(false),
};

const LiveContext = createContext<LiveState>(empty);

export function useLive(): LiveState {
  return useContext(LiveContext);
}

/** Merges a batch into the newest-first feed. Replaces it on initial and reset. */
function mergeFeed(current: ActivityEvent[], batch: StreamBatch): ActivityEvent[] {
  const incoming = [...batch.events].reverse();
  if (batch.kind === "initial" || batch.kind === "reset") return incoming.slice(0, FEED_CAP);
  const seen = new Set(incoming.map((event) => event.seq));
  return [...incoming, ...current.filter((event) => !seen.has(event.seq))].slice(0, FEED_CAP);
}

/**
 * Owns the single ActivityStream for this tab. Must sit inside ToastProvider and NavigateProvider.
 * `onPreviewList` and `onGraph` refetch the stores that live in other components.
 */
export function LiveProvider({
  enabled,
  cloudOrigin,
  orgId,
  selectedScript,
  selectedPreviewOnly,
  linked,
  agentReconnect,
  onPreviewList,
  onGraph,
  children,
}: {
  enabled: boolean;
  cloudOrigin: string;
  /** The session's active org. A change reconnects the stream and reloads the feed and Projects. */
  orgId: string | null;
  selectedScript: string | null;
  /** The loaded graph of the selected Worker reads its bindings from the newest preview. */
  selectedPreviewOnly: boolean;
  linked: boolean | undefined;
  agentReconnect: boolean;
  onPreviewList: () => void;
  onGraph: (script: string) => void;
  children: ReactNode;
}) {
  const toasts = useKumoToastManager();
  const go = useNavigate();
  const [events, setEvents] = useState<ActivityEvent[]>([]);
  const [unauthorized, setUnauthorized] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [presence, setPresence] = useState<PresenceCall[]>([]);
  const [glow, setGlow] = useState<GlowEntry[]>([]);
  const [display, setDisplay] = useState<{ calls: DisplayCall[]; now: number }>({ calls: [], now: 0 });
  const [reducedMotion, setReducedMotion] = useState(false);
  const store = useMemo(() => createCloudProjectsStore((signal) => connectCloudProjects(cloudOrigin, signal)), [cloudOrigin, orgId]);
  const projects = useSyncExternalStore(store.subscribe, store.get);

  const key = streamKey(enabled, cloudOrigin, orgId);
  const feedRef = useRef<LiveFeed | null>(null);
  const previousLinked = useRef<boolean | undefined>(undefined);
  const presenceRef = useRef<PresenceCall[]>([]);
  presenceRef.current = presence;

  const latest = useRef({ selectedScript, selectedPreviewOnly, onPreviewList, onGraph, toasts, go });
  latest.current = { selectedScript, selectedPreviewOnly, onPreviewList, onGraph, toasts, go };

  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReducedMotion(query.matches);
    const onChange = () => setReducedMotion(query.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    setEvents([]);
    setPresence([]);
    setGlow([]);
    setDisplay({ calls: [], now: 0 });
    setLoaded(false);
    setUnauthorized(false);
    if (key === null) return;

    const poller = new ActivityStream({
      fetchPage: async (since, signal) => {
        try {
          return await connectActivity(cloudOrigin, { since, limit: 100 }, signal);
        } catch (error) {
          if ((error as { status?: number } | null)?.status === 401) setUnauthorized(true);
          throw error;
        }
      },
      setTimeout: (callback, ms) => window.setTimeout(callback, ms),
      clearTimeout: (handle) => window.clearTimeout(handle as number),
      now: () => Date.now(),
      random: () => Math.random(),
      document,
    });
    const stream = new LiveFeed({
      poller,
      socketUrl: (since) => connectLiveUrl(cloudOrigin, since),
      createSocket: (url, handlers: SocketHandlers) => {
        const socket = new WebSocket(url);
        socket.addEventListener("open", () => handlers.open());
        socket.addEventListener("message", (event) => handlers.message(event.data));
        socket.addEventListener("close", (event) => handlers.close(event.code));
        return { close: (code) => socket.close(code) };
      },
      setTimeout: (callback, ms) => window.setTimeout(callback, ms),
      clearTimeout: (handle) => window.clearTimeout(handle as number),
      now: () => Date.now(),
      document,
      onUnauthorized: () => setUnauthorized(true),
    });
    feedRef.current = stream;
    const filter = createRequestIdFilter();
    const invalidator = createInvalidator({
      setTimeout: (callback, ms) => window.setTimeout(callback, ms),
      clearTimeout: (handle) => window.clearTimeout(handle as number),
      run(keys: Set<StoreKey>) {
        if (keys.has("cloudProjects")) void store.refresh();
        const script = latest.current.selectedScript;
        if (keys.has("previewList")) latest.current.onPreviewList();
        if (keys.has("graph") && script) latest.current.onGraph(script);
      },
    });

    let shown: Toast[] = [];
    let awayCount = 0;
    const known = new Set<string>();

    /** `events` are the batch's events when it may glow; empty for hidden, non-live and return-from-away changes. */
    function showToasts(visible: Toast[], events: readonly ActivityEvent[]) {
      const manager = latest.current.toasts;
      const ids = new Set(visible.map((toast) => toast.id));
      const closedIds: string[] = [];
      for (const id of [...known]) {
        if (!ids.has(id)) {
          known.delete(id);
          closedIds.push(id);
          manager.close(id);
        }
      }
      const changed = visible.filter((toast) => !shown.includes(toast));
      if (changed.length > 0 || closedIds.length > 0) {
        const projectsNow = store.get().projects;
        setGlow((current) => glowForToasts(current, { shown: changed, closedIds, events, projects: projectsNow, now: Date.now() }));
      }
      for (const toast of toastAddOrder(visible)) {
        const options = { title: toast.text, variant: toast.variant === "error" ? ("error" as const) : ("default" as const) };
        if (known.has(toast.id)) {
          updateToast(manager, shown.find((item) => item.id === toast.id), toast);
          continue;
        }
        known.add(toast.id);
        manager.add({
          ...options,
          id: toast.id,
          timeout: TOAST_MS,
          actions: [{ children: "View activity", variant: "secondary", onClick: () => latest.current.go("/activity") }],
          onClose: () => {
            known.delete(toast.id);
            shown = shown.filter((item) => item.id !== toast.id);
            setGlow((current) => closeGlow(current, toast.id, Date.now()));
          },
        });
      }
      shown = visible;
    }

    const unsubscribePresence = stream.subscribePresence(setPresence);
    const unsubscribe = stream.subscribe((batch) => {
      setEvents((current) => mergeFeed(current, batch));
      setLoaded(true);
      setUnauthorized(false);
      if (batch.kind === "initial") void store.refresh();
      else {
        const keys = batch.invalidateAll ? new Set(ALL_STORE_KEYS) : foldBatch(batch.events, { selectedScript: latest.current.selectedScript, selectedPreviewOnly: latest.current.selectedPreviewOnly }, filter);
        invalidator.request(keys);
      }
      const plan = planToasts({ kind: batch.kind, events: batch.events, hidden: batch.hidden, awayCount, recent: shown, now: Date.now() });
      awayCount = plan.awayCount;
      showToasts(plan.visible, batch.kind === "live" && !batch.hidden ? batch.events : []);
    });

    function onVisible() {
      if (document.visibilityState !== "visible") return;
      const plan = planReturn({ awayCount, recent: shown, now: Date.now() });
      awayCount = plan.awayCount;
      if (plan.visible.length !== shown.length || plan.visible.some((toast, index) => toast !== shown[index])) showToasts(plan.visible, []);
    }
    document.addEventListener("visibilitychange", onVisible);

    const unbindRetry = bindRetryTriggers({
      feed: stream,
      document,
      window,
      now: () => Date.now(),
      isOAuthSuccess: (event) => event.origin === window.location.origin && isOAuthMessage(event.data) && !event.data.error,
    });

    stream.start();
    return () => {
      unbindRetry();
      document.removeEventListener("visibilitychange", onVisible);
      unsubscribe();
      unsubscribePresence();
      feedRef.current = null;
      stream.stop();
      invalidator.cancel();
      for (const id of known) latest.current.toasts.close(id);
      known.clear();
    };
  }, [key, cloudOrigin, store]);

  useEffect(() => {
    if (shouldKick(previousLinked.current, linked)) feedRef.current?.kick();
    previousLinked.current = linked;
  }, [linked]);

  useEffect(() => {
    setDisplay((current) => ({ calls: nextDisplay(current.calls, presence, Date.now()), now: Date.now() }));
  }, [presence]);

  useEffect(() => {
    const due = nextDisplayChange(display.calls, display.now);
    if (due === null) return;
    const timer = window.setTimeout(() => {
      const at = Date.now();
      setDisplay((current) => ({ calls: nextDisplay(current.calls, presenceRef.current, at), now: at }));
    }, Math.max(0, due - Date.now()));
    return () => window.clearTimeout(timer);
  }, [display]);

  useEffect(() => {
    const due = nextGlowDrop(glow);
    if (due === null) return;
    const timer = window.setTimeout(() => setGlow((current) => dropFaded(current, Date.now())), Math.max(0, due - Date.now()));
    return () => window.clearTimeout(timer);
  }, [glow]);

  const chip = useMemo(() => chipState(display.calls, display.now), [display]);
  const workerTouched = useMemo(() => touchesWorker(display.calls, projects.projects, selectedScript), [display.calls, projects.projects, selectedScript]);
  const motion = useMemo(() => motionClasses(reducedMotion), [reducedMotion]);
  const value = useMemo<LiveState>(
    () => ({ events, unauthorized, loaded, projects, selectedScript, linked, agentReconnect, presence, presenceDisplay: display.calls, chip, workerTouched, glow, motion }),
    [events, unauthorized, loaded, projects, selectedScript, linked, agentReconnect, presence, display, chip, workerTouched, glow, motion],
  );
  return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>;
}
