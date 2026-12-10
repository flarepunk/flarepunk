// What this dashboard build needs from the runtime it talks to. `schema` is the highest runtime migration in
// packages/core/migrations/runtime (0002_device_keys.sql), so a runtime whose ledger is above or below it is talking a
// different contract. The runtime ships with the release, so the two are bumped together.
export const REQUIRES = { runtime: ">=0.1.0", schema: 2 } as const;

export type Version = { major: number; minor: number; patch: number };

/**
 * `X.Y.Z`, optionally prefixed with `v`. A prerelease or build suffix (`-rc.1`, `+abc`) is ignored: this dashboard
 * compares releases, not pre-releases, and an unreadable version is treated as unsatisfied rather than guessed at.
 */
export function parseVersion(value: string): Version | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(value.trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

/** Negative when `a` is older, 0 when equal, positive when newer. Two unreadable versions compare equal. */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return 0;
  return left.major - right.major || left.minor - right.minor || left.patch - right.patch;
}

/** Only the `>=X.Y.Z` form this dashboard declares. An unreadable version or range is never satisfied. */
export function satisfies(version: string, range: string): boolean {
  const trimmed = range.trim();
  if (!trimmed.startsWith(">=")) return false;
  const floor = parseVersion(trimmed.slice(2));
  if (!floor || !parseVersion(version)) return false;
  return compareVersions(version, trimmed.slice(2)) >= 0;
}
