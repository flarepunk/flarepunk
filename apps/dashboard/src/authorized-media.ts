/**
 * Images and downloads the dashboard cannot load with a plain URL: a preview, a project icon or an R2 object lives behind
 * the runtime's bearer, and an `<img>` or a link cannot send one. So the bytes are fetched through `runtimeFetch` and
 * handed to the page as a blob URL. `createMediaSlot` keeps at most one blob URL alive per consumer and revokes it when
 * it is replaced.
 */
import { r2ObjectPath } from "./connect-api.ts";
import { rememberScreenshot } from "./screenshot-memory.ts";
import { runtimeFetch } from "./service-apis/transport.ts";

/** One dashboard image or object: the runtime connect path the bytes are served on. */
export type MediaRequest = { path: string };

/**
 * A project screenshot, or the production site when `slug` is empty. `script` is the Worker the page is showing: it
 * makes the path differ per project, so switching projects loads a new frame instead of keeping the old blob, and the
 * runtime answers 409 `worker_changed` when its selection has not caught up yet.
 */
export function previewMedia(slug: string | null | undefined, script?: string | null): MediaRequest {
  const params = new URLSearchParams();
  if (script) params.set("script", script);
  if (slug) params.set("preview", slug);
  const query = params.toString();
  return { path: `/connect/preview${query ? `?${query}` : ""}` };
}

/** How often, and how far apart, a load retries while the runtime's Worker selection catches up with a switch. */
export const WORKER_CHANGED_RETRIES = 4;
export const WORKER_CHANGED_DELAY_MS = 750;

/** The Worker's site icon, or undefined without a Worker. */
export function iconMedia(script: string | null | undefined): MediaRequest | undefined {
  if (!script) return undefined;
  return { path: `/connect/icon?script=${encodeURIComponent(script)}` };
}

/** One R2 object, for a preview (`download` false) or a save-to-disk (`download` true). */
export function r2ObjectMedia(bucket: string, key: string, download = false, jurisdiction = ""): MediaRequest {
  return { path: r2ObjectPath(bucket, key, download, jurisdiction) };
}

export type MediaState = {
  /** What an `<img>`, `<video>` or link can use. "" until loaded. */
  url: string;
  /** The response status when the load failed, else null. */
  status: number | null;
  /** The runtime's error code, e.g. `no_screenshot`; "" when it did not say. */
  error: string;
  /** The response content type, "" when the load failed. */
  type: string;
  loading: boolean;
};

/** A finished load plus the way to give its blob URL back. */
export type MediaLoad = MediaState & { release: () => void };

export const IDLE_MEDIA: MediaState = { url: "", status: null, error: "", type: "", loading: false };

/** Fetches `media` with the bearer and wraps the bytes in a blob URL that `release` revokes. */
export async function loadMedia(media: MediaRequest, signal?: AbortSignal): Promise<MediaLoad> {
  const response = await runtimeFetch(media.path, { signal });
  if (!response.ok) {
    const data = (await response.clone().json().catch(() => ({}))) as { error?: string };
    return {
      ...IDLE_MEDIA,
      status: response.status,
      error: typeof data.error === "string" ? data.error : "",
      release: () => {},
    };
  }
  const type = response.headers.get("content-type") ?? "";
  const url = URL.createObjectURL(await response.blob());
  return { url, status: null, error: "", type, loading: false, release: () => URL.revokeObjectURL(url) };
}

export type MediaSlot = {
  /** Loads `media` (null clears it), revoking whatever the slot showed before. */
  load(media: MediaRequest | null): void;
  /** Revokes the current blob URL. Called when the consumer unmounts. */
  dispose(): void;
};

/**
 * The state machine behind `useAuthorizedObjectUrl`: one load at a time, and the previous blob URL is revoked as soon
 * as a new one replaces it or the consumer goes away. Tests drive this directly; React only wires it to a component.
 * `timeoutMs` above zero gives up on a load that hangs, which a screenshot capture can. `remember` hands each finished
 * image to screenshot-memory.ts, which then owns its blob URL so the frame can be drawn again on the next visit.
 */
export function createMediaSlot(
  apply: (state: MediaState) => void,
  timeoutMs = 0,
  retryDelayMs = WORKER_CHANGED_DELAY_MS,
  remember = false,
): MediaSlot {
  let release: (() => void) | null = null;
  let controller: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let generation = 0;

  function drop(): void {
    controller?.abort();
    controller = null;
    if (timer) clearTimeout(timer);
    timer = null;
    release?.();
    release = null;
  }

  return {
    load(media) {
      drop();
      const current = ++generation;
      if (!media) {
        apply(IDLE_MEDIA);
        return;
      }
      const pending = new AbortController();
      controller = pending;
      apply({ ...IDLE_MEDIA, loading: true });
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (current !== generation) return;
          pending.abort();
          apply({ ...IDLE_MEDIA, status: 0 });
        }, timeoutMs);
      }
      const attempt = async (): Promise<MediaLoad> => {
        for (let tries = 0; ; tries += 1) {
          const load = await loadMedia(media, pending.signal);
          // A project switch the runtime has not applied yet: wait for it instead of drawing a 409.
          if (load.status !== 409 || load.error !== "worker_changed" || tries >= WORKER_CHANGED_RETRIES) return load;
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
          if (current !== generation) return load;
        }
      };
      void attempt()
        .then((load) => {
          // Superseded or disposed while the bytes were in flight: the newer load owns the state.
          if (current !== generation) {
            load.release();
            return;
          }
          if (timer) clearTimeout(timer);
          timer = null;
          release = remember ? rememberScreenshot(media.path, load) : load.release;
          apply(load);
        })
        .catch(() => {
          if (current === generation) apply({ ...IDLE_MEDIA, status: 0 });
        });
    },
    dispose() {
      generation += 1;
      drop();
    },
  };
}

/**
 * Saves `media` to disk: the bytes are fetched with the bearer and handed to a temporary `<a download>`, because the
 * browser cannot add the bearer to the link itself.
 */
export async function downloadMedia(media: MediaRequest, filename = ""): Promise<void> {
  const load = await loadMedia(media);
  if (!load.url) throw new Error(load.error || "download_failed");
  clickDownload(load.url, filename);
  // The click hands the blob URL to the download, which starts on the next task.
  setTimeout(load.release, 0);
}

function clickDownload(url: string, filename: string): void {
  const anchor = document.createElement("a");
  anchor.href = url;
  if (filename) anchor.download = filename;
  anchor.rel = "noreferrer";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
}
