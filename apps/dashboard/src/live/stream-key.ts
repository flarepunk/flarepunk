/** Identity of the activity stream. When it changes the socket reconnects and the feed reloads. Null when the stream is off. */
export function streamKey(enabled: boolean, cloudOrigin: string, orgId: string | null | undefined): string | null {
  if (!enabled || !cloudOrigin) return null;
  return `${cloudOrigin}\n${orgId ?? ""}`;
}
