/**
 * The last hero screenshot per connect path (`/connect/preview?script=…&preview=…`), kept for this page's lifetime so
 * returning to a project, or switching back to one, draws its frame at once while a fresh copy loads underneath.
 *
 * The blob URLs here are owned by this module, not by the media slot that fetched them: the slot hands each finished
 * load over with `remember`, and only eviction (`MAX` paths, oldest first), a replacement for the same path or
 * `forgetScreenshots` (sign-out) revokes one. Nothing is persisted; a reload starts empty.
 */
import type { MediaLoad } from "./authorized-media.ts";

const MAX = 8;

const frames = new Map<string, { url: string; release: () => void }>();

/** The remembered blob URL for `path`, or "" when there is none. */
export function rememberedScreenshot(path: string | null | undefined): string {
  if (!path) return "";
  return frames.get(path)?.url ?? "";
}

/**
 * Takes ownership of a finished load for `path`. Returns a no-op release for the caller, since the URL must outlive
 * the slot that fetched it. Failed loads (no URL) and non-images are not remembered and keep their own release.
 */
export function rememberScreenshot(path: string, load: MediaLoad): () => void {
  if (!load.url || (load.type !== "" && !load.type.startsWith("image/"))) return load.release;
  const previous = frames.get(path);
  if (previous?.url === load.url) return () => {};
  frames.delete(path);
  previous?.release();
  frames.set(path, { url: load.url, release: load.release });
  while (frames.size > MAX) {
    const [oldest, entry] = frames.entries().next().value as [string, { release: () => void }];
    frames.delete(oldest);
    entry.release();
  }
  return () => {};
}

/** Revokes every remembered frame: sign-out, or a test starting clean. */
export function forgetScreenshots(): void {
  for (const entry of frames.values()) entry.release();
  frames.clear();
}

/** Test hook: how many frames are held. */
export function rememberedCount(): number {
  return frames.size;
}
