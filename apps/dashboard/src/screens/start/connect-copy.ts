// Copy for the connecting screen. The Cloudflare access approval is only worth
// mentioning while it is actually still pending — once the grant lands, the
// screen is waiting on us, not on the user.

export type ConnectPhase = "idle" | "oauth" | "discover" | "build";

export const approveCopy =
  "Approve access in the Cloudflare tab. Keep this window open — we'll pick it up from there.";
export const blockedCopy = "The Cloudflare tab was blocked. Reopen it to approve access.";
export const discoverCopy = "Access approved. Finding your account and the projects already on it…";
export const buildCopy = "Access approved. Loading this project's environment details…";

export function connectingCopy({
  phase,
  approved,
  error,
  blocked,
}: {
  phase: ConnectPhase;
  approved: boolean;
  error: string;
  blocked: boolean;
}): string {
  if (error) return error;
  if (blocked) return blockedCopy;
  if (phase === "build") return buildCopy;
  if (phase === "discover" || approved) return discoverCopy;
  return approveCopy;
}
