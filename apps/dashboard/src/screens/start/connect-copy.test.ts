import { approveCopy, buildCopy, connectingCopy, discoverCopy } from "./connect-copy.ts";

function assertEqual<T>(actual: T, expected: T, message: string) {
  if (actual !== expected) throw new Error(`${message}: expected ${String(expected)}, got ${String(actual)}`);
}

function copy(phase: "idle" | "oauth" | "discover" | "build", approved = false, error = "") {
  return connectingCopy({ phase, approved, error });
}

assertEqual(copy("oauth"), approveCopy, "pending approval points at Cloudflare");
assertEqual(copy("idle"), approveCopy, "idle before approval points at Cloudflare");

assertEqual(copy("discover", true), discoverCopy, "connected account stops asking for approval");
assertEqual(copy("build", true), buildCopy, "build phase stops asking for approval");
assertEqual(copy("oauth", true), discoverCopy, "approved status wins over a stale oauth phase");

assertEqual(copy("oauth", false, "Cloudflare login failed."), "Cloudflare login failed.", "errors replace the copy");

for (const phase of ["discover", "build"] as const) {
  if (copy(phase, true).includes("Approve access")) {
    throw new Error(`${phase} still asks for approval after the grant landed`);
  }
}
