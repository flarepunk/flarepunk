import type { ActivityEvent, ActivityPage } from "./types.ts";

export type StreamBatchKind = "initial" | "live" | "catchup" | "reset";

/** What a subscriber receives. `invalidateAll` means the batch cannot be folded from events (gap jump or reset). */
export type StreamBatch = {
  kind: StreamBatchKind;
  events: ActivityEvent[];
  /** True when the tab was hidden at the moment the batch arrived. */
  hidden: boolean;
  invalidateAll: boolean;
};

export type StreamStatus = "stopped" | "running" | "stopped-unauthorized";

export type StreamDocument = {
  visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
};

export type StreamOptions = {
  /** Throws an error with `status === 401` when the session is gone; any other error backs off. */
  fetchPage: (since: number, signal: AbortSignal) => Promise<ActivityPage>;
  /** Fixed cadence while visible, with no idle slow-down. Defaults to the adaptive visible/idle rule. */
  visibleMs?: number;
  setTimeout: (callback: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  now: () => number;
  random: () => number;
  document: StreamDocument;
};

export type StreamListener = (batch: StreamBatch) => void;

/** The interface the live context drives: the poller, and anything else that emits the same batches. */
export type ActivityFeed = {
  start(): void;
  stop(): void;
  /** One request after a 401. Does nothing unless the status is `stopped-unauthorized`. */
  retry(): void;
  /** The session just became usable: `retry()` when stopped, otherwise nothing (polling is already running). */
  kick(): void;
  subscribe(listener: StreamListener): () => void;
  readonly since: number;
  readonly status: StreamStatus;
};

/** True only when `linked` turns true: that is when a feed stopped by a 401 can now succeed. */
export function shouldKick(previous: boolean | undefined, next: boolean | undefined): boolean {
  return next === true && previous !== true;
}

export const VISIBLE_MS = 10_000;
export const IDLE_MS = 30_000;
export const HIDDEN_MS = 60_000;
export const IDLE_AFTER_MS = 5 * 60_000;
export const BACKOFF_MS = [10_000, 20_000, 40_000, 120_000];
export const MAX_PAGES = 5;
export const JITTER = 0.2;

export class ActivityStream implements ActivityFeed {
  #options: StreamOptions;
  #listeners = new Set<StreamListener>();
  #since = 0;
  #loaded = false;
  #status: StreamStatus = "stopped";
  #timer: unknown = null;
  #controller: AbortController | null = null;
  #failures = 0;
  #lastEventAt = 0;
  #run = 0;
  #onVisibility = () => this.#visibilityChanged();

  constructor(options: StreamOptions) {
    this.#options = options;
  }

  get since(): number {
    return this.#since;
  }

  get status(): StreamStatus {
    return this.#status;
  }

  subscribe(listener: StreamListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Starts polling. `since` resumes from a cursor the caller already holds; without it the feed starts from 0 as an initial load. */
  start(since?: number): void {
    if (this.#status === "running") return;
    this.#status = "running";
    this.#run += 1;
    this.#since = since ?? 0;
    this.#loaded = since !== undefined && since > 0;
    this.#failures = 0;
    this.#lastEventAt = this.#options.now();
    this.#options.document.addEventListener("visibilitychange", this.#onVisibility);
    void this.#poll();
  }

  retry(): void {
    if (this.#status !== "stopped-unauthorized") return;
    this.#status = "running";
    this.#run += 1;
    this.#options.document.addEventListener("visibilitychange", this.#onVisibility);
    void this.#poll();
  }

  kick(): void {
    this.retry();
  }

  stop(): void {
    if (this.#status === "running") this.#status = "stopped";
    this.#halt();
  }

  #halt(): void {
    this.#run += 1;
    this.#options.document.removeEventListener("visibilitychange", this.#onVisibility);
    this.#clearTimer();
    this.#controller?.abort();
    this.#controller = null;
  }

  #clearTimer(): void {
    if (this.#timer !== null) this.#options.clearTimeout(this.#timer);
    this.#timer = null;
  }

  #hidden(): boolean {
    return this.#options.document.visibilityState === "hidden";
  }

  #visibilityChanged(): void {
    if (this.#status !== "running") return;
    if (this.#hidden()) {
      if (this.#controller === null) this.#schedule();
      return;
    }
    if (this.#controller === null) {
      this.#clearTimer();
      void this.#poll();
    }
  }

  #delay(): number {
    const base =
      this.#failures > 0
        ? BACKOFF_MS[Math.min(this.#failures, BACKOFF_MS.length) - 1]!
        : this.#hidden()
          ? HIDDEN_MS
          : (this.#options.visibleMs ?? (this.#options.now() - this.#lastEventAt >= IDLE_AFTER_MS ? IDLE_MS : VISIBLE_MS));
    return base * (1 + (this.#options.random() * 2 - 1) * JITTER);
  }

  #schedule(): void {
    this.#clearTimer();
    if (this.#status !== "running") return;
    this.#timer = this.#options.setTimeout(() => {
      this.#timer = null;
      void this.#poll();
    }, this.#delay());
  }

  async #poll(): Promise<void> {
    if (this.#controller !== null || this.#status !== "running") return;
    const run = this.#run;
    const controller = new AbortController();
    this.#controller = controller;
    try {
      const batch = await this.#collect(controller.signal);
      if (run !== this.#run) return;
      this.#failures = 0;
      this.#controller = null;
      if (batch) this.#emit(batch);
    } catch (error) {
      if (run !== this.#run) return;
      this.#controller = null;
      if ((error as { status?: number } | null)?.status === 401) {
        this.#status = "stopped-unauthorized";
        this.#halt();
        return;
      }
      this.#failures += 1;
    }
    if (run === this.#run) this.#schedule();
  }

  async #collect(signal: AbortSignal): Promise<StreamBatch | null> {
    const hidden = this.#hidden();
    let page = await this.#options.fetchPage(this.#since, signal);
    if (this.#loaded && this.#since > page.latest_seq) {
      page = await this.#options.fetchPage(0, signal);
      this.#since = page.next_since;
      return { kind: "reset", events: page.events, hidden, invalidateAll: true };
    }
    if (!this.#loaded) {
      this.#loaded = true;
      this.#since = page.next_since;
      return { kind: "initial", events: page.events, hidden, invalidateAll: false };
    }
    const events = [...page.events];
    let pages = 1;
    let paged = false;
    while (page.has_more) {
      paged = true;
      if (pages >= MAX_PAGES) {
        this.#since = page.latest_seq;
        this.#lastEventAt = this.#options.now();
        return { kind: "catchup", events, hidden, invalidateAll: true };
      }
      page = await this.#options.fetchPage(page.next_since, signal);
      events.push(...page.events);
      pages += 1;
    }
    this.#since = page.next_since;
    if (events.length === 0) return null;
    this.#lastEventAt = this.#options.now();
    return { kind: paged ? "catchup" : "live", events, hidden, invalidateAll: false };
  }

  #emit(batch: StreamBatch): void {
    for (const listener of [...this.#listeners]) listener(batch);
  }
}
