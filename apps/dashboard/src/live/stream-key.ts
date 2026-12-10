/**
 * Identity of the activity stream: the user's runtime and the session's org. When it changes the stream reconnects and the
 * feed reloads — a different backend serves a different feed, even for the same org id. Null when the stream is off.
 */
export function streamKey(enabled: boolean, orgId: string | null | undefined, runtimeUrl: string): string | null {
  if (!enabled) return null;
  return `${runtimeUrl}\n${orgId ?? ""}`;
}
