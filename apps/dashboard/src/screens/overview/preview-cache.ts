// In-memory cache of preview reads for the session. Switching back to a preview seen recently renders it
// at once; the overview still revalidates in the background. Keyed by script so Workers never mix.

export const PREVIEW_FRESH_MS = 60_000;
export const PREVIEW_KEEP_MS = 10 * 60_000;

type Entry<T> = { at: number; value: T };

export function createPreviewCache<T>(now: () => number = Date.now) {
  const rows = new Map<string, Entry<T>>();
  const key = (script: string, name: string) => `${script}\0${name}`;

  return {
    // Returns the cached value and whether it is still fresh enough to skip a refetch.
    get(script: string, name: string): { value: T; fresh: boolean } | null {
      const hit = rows.get(key(script, name));
      if (!hit) return null;
      const age = now() - hit.at;
      if (age > PREVIEW_KEEP_MS) {
        rows.delete(key(script, name));
        return null;
      }
      return { value: hit.value, fresh: age < PREVIEW_FRESH_MS };
    },
    set(script: string, name: string, value: T): void {
      rows.set(key(script, name), { at: now(), value });
    },
    // Merge into an existing entry without resetting its age (e.g. late status after detail).
    patch(script: string, name: string, update: (value: T) => T): void {
      const hit = rows.get(key(script, name));
      if (hit) rows.set(key(script, name), { at: hit.at, value: update(hit.value) });
    },
    drop(script: string, name: string): void {
      rows.delete(key(script, name));
    },
  };
}
