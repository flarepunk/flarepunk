import type { ActivityFeed, StreamBatch, StreamDocument, StreamListener, StreamStatus } from "./activity-stream.ts";
import { nextExpiry, reducePresence, type PresenceCall, type PresenceFrame } from "./presence.ts";
import type { ActivityEvent } from "./types.ts";

export const OPEN_TIMEOUT_MS = 5_000;
/** Socket retry delays while polling: 1, 2, 5 min, then every 10 min. */
export const SOCKET_RETRY_MS = [60_000, 120_000, 300_000, 600_000];

/** True only when `linked` turns true: that is when a socket that failed with 401 can now succeed. */
export function shouldKick(previous: boolean | undefined, next: boolean | undefined): boolean {
  return next === true && previous !== true;
}

export type SocketHandlers = {
  open(): void;
  message(data: unknown): void;
  /** Also called for a failed connect. */
  close(code: number): void;
};

export type SocketHandle = { close(code?: number): void };

/** The polling transport the feed falls back to. `ActivityStream` satisfies it. */
export type Poller = ActivityFeed & { start(since?: number): void };

export type LiveFeedOptions = {
  poller: Poller;
  createSocket: (url: string, handlers: SocketHandlers) => SocketHandle;
  socketUrl: (since: number) => string;
  setTimeout: (callback: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  now: () => number;
  document: StreamDocument;
  /** Called on a 4401 close. Polling 401s are reported by the caller's own fetch. */
  onUnauthorized?: () => void;
};

type Frame = { type?: string; events?: ActivityEvent[]; latest_seq?: number };

/**
 * WebSocket transport for the activity feed. Emits the same batches as `ActivityStream` and falls back to it
 * from the current `since`. `seq` is the dedupe key across socket and poller handoffs.
 */
export class LiveFeed implements ActivityFeed {
  #options: LiveFeedOptions;
  #listeners = new Set<StreamListener>();
  #presenceListeners = new Set<(calls: PresenceCall[]) => void>();
  #calls: PresenceCall[] = [];
  #expiryTimer: unknown = null;
  #since = 0;
  #loaded = false;
  /** Set after a `reset` frame: the next socket's first batch replaces the feed. */
  #resetting = false;
  #running = false;
  #unauthorized = false;
  #socket: SocketHandle | null = null;
  #socketOpen = false;
  #openTimer: unknown = null;
  #polling = false;
  #retryTimer: unknown = null;
  #retryDue = false;
  #retryIndex = 0;
  #onVisibility = () => this.#visibilityChanged();

  constructor(options: LiveFeedOptions) {
    this.#options = options;
    options.poller.subscribe((batch) => this.#fromPoller(batch));
  }

  get since(): number {
    return this.#since;
  }

  get status(): StreamStatus {
    if (this.#unauthorized || (this.#polling && this.#options.poller.status === "stopped-unauthorized")) return "stopped-unauthorized";
    return this.#running ? "running" : "stopped";
  }

  subscribe(listener: StreamListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  subscribePresence(listener: (calls: PresenceCall[]) => void): () => void {
    this.#presenceListeners.add(listener);
    return () => {
      this.#presenceListeners.delete(listener);
    };
  }

  get presence(): PresenceCall[] {
    return this.#calls;
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#unauthorized = false;
    this.#since = 0;
    this.#lastEmitted = 0;
    this.#loaded = false;
    this.#resetting = false;
    this.#retryIndex = 0;
    this.#options.document.addEventListener("visibilitychange", this.#onVisibility);
    this.#openSocket();
  }

  /** One attempt after a 401 or 4401. Does nothing unless the status is `stopped-unauthorized`. */
  retry(): void {
    if (this.status !== "stopped-unauthorized") return;
    if (this.#unauthorized) {
      this.#unauthorized = false;
      this.#running = true;
      this.#retryIndex = 0;
      this.#options.document.addEventListener("visibilitychange", this.#onVisibility);
      this.#openSocket();
      return;
    }
    this.#options.poller.retry();
    this.#scheduleRetry();
  }

  /**
   * Open the socket now because the session just became usable. After a 401 or 4401 this is `retry()`. While running
   * with no socket (polling fallback or waiting on the retry timer) it resets the backoff and opens at once; the
   * poller keeps running until the socket opens. With an open or connecting socket, or when stopped, it does nothing.
   */
  kick(): void {
    if (this.status === "stopped-unauthorized") {
      this.retry();
      return;
    }
    if (!this.#running || this.#socket) return;
    this.#retryIndex = 0;
    this.#openSocket();
  }

  stop(): void {
    this.#running = false;
    this.#halt();
  }

  #halt(): void {
    this.#options.document.removeEventListener("visibilitychange", this.#onVisibility);
    this.#closeSocket();
    this.#options.poller.stop();
    this.#polling = false;
    this.#retryDue = false;
    if (this.#retryTimer !== null) this.#options.clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
    this.#setPresence([]);
  }

  #closeSocket(): void {
    const socket = this.#socket;
    this.#socket = null;
    this.#socketOpen = false;
    if (this.#openTimer !== null) this.#options.clearTimeout(this.#openTimer);
    this.#openTimer = null;
    socket?.close(1000);
  }

  #openSocket(): void {
    if (this.#socket) return;
    const url = this.#options.socketUrl(this.#since);
    const handle: { socket: SocketHandle | null } = { socket: null };
    const mine = () => handle.socket !== null && this.#socket === handle.socket;
    const socket = this.#options.createSocket(url, {
      open: () => {
        if (mine()) this.#opened();
      },
      message: (data) => {
        if (mine() && this.#socketOpen) this.#message(data);
      },
      close: (code) => {
        if (mine()) this.#closed(code);
      },
    });
    handle.socket = socket;
    this.#socket = socket;
    this.#openTimer = this.#options.setTimeout(() => {
      this.#openTimer = null;
      if (this.#socket === socket && !this.#socketOpen) {
        this.#closeSocket();
        this.#failed();
      }
    }, OPEN_TIMEOUT_MS);
  }

  #opened(): void {
    if (this.#openTimer !== null) this.#options.clearTimeout(this.#openTimer);
    this.#openTimer = null;
    this.#socketOpen = true;
    this.#retryIndex = 0;
    this.#retryDue = false;
    if (this.#retryTimer !== null) this.#options.clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
    if (this.#polling) {
      this.#options.poller.stop();
      this.#polling = false;
    }
  }

  #closed(code: number): void {
    this.#closeSocket();
    this.#setPresence([]);
    if (!this.#running) return;
    if (code === 4401) {
      this.#unauthorized = true;
      this.#running = false;
      this.#halt();
      this.#options.onUnauthorized?.();
      return;
    }
    this.#failed();
  }

  /** The socket did not open in time or closed: poll from the current `since`, and try the socket again later. */
  #failed(): void {
    if (!this.#running) return;
    if (!this.#polling) {
      this.#polling = true;
      this.#options.poller.start(this.#since);
    }
    this.#scheduleRetry();
  }

  #scheduleRetry(): void {
    if (this.#retryTimer !== null) this.#options.clearTimeout(this.#retryTimer);
    const delay = SOCKET_RETRY_MS[Math.min(this.#retryIndex, SOCKET_RETRY_MS.length - 1)]!;
    this.#retryIndex += 1;
    this.#retryTimer = this.#options.setTimeout(() => {
      this.#retryTimer = null;
      this.#retryDue = true;
      this.#tryRetry();
    }, delay);
  }

  #tryRetry(): void {
    if (!this.#retryDue || !this.#running || !this.#polling || this.#socket) return;
    if (this.#options.poller.status === "stopped-unauthorized") return;
    if (this.#options.document.visibilityState === "hidden") return;
    this.#retryDue = false;
    this.#openSocket();
  }

  #visibilityChanged(): void {
    this.#tryRetry();
  }

  #emit(batch: StreamBatch): void {
    this.#loaded = true;
    for (const listener of [...this.#listeners]) listener(batch);
  }

  #hidden(): boolean {
    return this.#options.document.visibilityState === "hidden";
  }

  #fromPoller(batch: StreamBatch): void {
    if (!this.#polling) return;
    const polled = this.#options.poller.since;
    if (batch.kind === "initial" || batch.kind === "reset" || batch.invalidateAll) {
      this.#since = polled;
      this.#lastEmitted = polled;
      this.#emit(batch);
      return;
    }
    const events = batch.events.filter((event) => event.seq > this.#lastEmitted);
    this.#since = Math.max(this.#since, polled);
    this.#lastEmitted = Math.max(this.#lastEmitted, this.#since);
    if (events.length === 0) return;
    this.#emit({ ...batch, events });
  }

  /** Highest seq already emitted; the dedupe cursor across socket and poller. */
  #lastEmitted = 0;

  #message(data: unknown): void {
    let frame: Frame & { calls?: PresenceCall[] };
    try {
      frame = JSON.parse(String(data));
    } catch {
      return;
    }
    switch (frame.type) {
      case "events":
        if (Array.isArray(frame.events)) this.#socketEvents(frame.events);
        return;
      case "gap":
        if (typeof frame.latest_seq === "number") {
          this.#since = frame.latest_seq;
          this.#lastEmitted = frame.latest_seq;
          this.#emit({ kind: "catchup", events: [], hidden: this.#hidden(), invalidateAll: true });
        }
        return;
      case "reset":
        this.#since = 0;
        this.#lastEmitted = 0;
        this.#resetting = true;
        this.#closeSocket();
        this.#openSocket();
        return;
      case "presence":
        this.#applyPresence(frame as PresenceFrame);
        // The server sends `presence` last on accept, so an empty org still completes its first load here.
        if (!this.#loaded || this.#resetting) this.#firstBatch([]);
        return;
      case "tool.start":
      case "tool.done":
        this.#applyPresence(frame as PresenceFrame);
        return;
    }
  }

  #firstBatch(events: ActivityEvent[]): void {
    const reset = this.#resetting;
    this.#resetting = false;
    this.#emit({ kind: reset ? "reset" : "initial", events, hidden: this.#hidden(), invalidateAll: reset });
  }

  #socketEvents(incoming: ActivityEvent[]): void {
    if (!this.#loaded || this.#resetting) {
      const last = incoming[incoming.length - 1];
      if (last) {
        this.#since = last.seq;
        this.#lastEmitted = last.seq;
      }
      this.#firstBatch(incoming);
      return;
    }
    const events = incoming.filter((event) => event.seq > this.#lastEmitted);
    if (events.length === 0) return;
    const last = events[events.length - 1]!.seq;
    this.#since = Math.max(this.#since, last);
    this.#lastEmitted = last;
    this.#emit({ kind: "live", events, hidden: this.#hidden(), invalidateAll: false });
  }

  #applyPresence(frame: PresenceFrame): void {
    this.#setPresence(reducePresence(this.#calls, frame, this.#options.now()));
  }

  #setPresence(next: PresenceCall[]): void {
    if (this.#expiryTimer !== null) this.#options.clearTimeout(this.#expiryTimer);
    this.#expiryTimer = null;
    const changed = next.length !== this.#calls.length || next.some((call, index) => call !== this.#calls[index]);
    this.#calls = next;
    const now = this.#options.now();
    const expiry = nextExpiry(next, now);
    if (expiry !== null) {
      this.#expiryTimer = this.#options.setTimeout(() => {
        this.#expiryTimer = null;
        this.#setPresence(reducePresence(this.#calls, { type: "presence", calls: this.#calls }, this.#options.now()));
      }, Math.max(0, expiry - now));
    }
    if (changed) for (const listener of [...this.#presenceListeners]) listener(next);
  }
}
