// Shared shapes for the stateless first-connect provisioner. Everything here is either in memory for one request or
// sealed into the browser-held continuation; nothing is written to D1, KV, R2 or a Durable Object.
import type { ReleaseManifest } from "@flarepunk/core";

// The manifest and its signed envelope are the shared release contract (packages/core/src/release.ts): the provisioner
// verifies the same signature the runtime does, with the same keys.
export type { ReleaseManifest, SignedManifest } from "@flarepunk/core";

/** A failure that maps straight onto an HTTP status and a `{ error }` body. Codes never carry secrets. */
export class ProvisionError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export type Account = { id: string; name: string };

/** What the browser holds in memory between the interactive steps. Sealed with PROVISIONER_SEAL_KEY. */
export type Continuation = {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: string;
  cfUserId: string;
  scopes: string;
  /** Unix seconds; past it the browser must start over. */
  exp: number;
};

export type ResourceKind = "d1" | "kv" | "runtime" | "mcp";
export type ResourceState = "missing" | "ours" | "adoptable" | "conflict";

export type PlannedResource = {
  kind: ResourceKind;
  name: string;
  id?: string;
  state: ResourceState;
  reason?: string;
};

export type Plan = {
  accountId: string;
  runtimeUrl: string;
  release: { version: string; runtimeSha256: string; mcpSha256: string };
  resources: PlannedResource[];
  installed: boolean;
};

export type ProvisionStep = "storage" | "backend" | "database" | "agents";

/** One NDJSON line of the apply stream. */
export type ProvisionEvent = {
  step: ProvisionStep;
  state: "active" | "done" | "error";
  detail: string;
  code?: string;
};

/** The last NDJSON line: either the handover or the reason apply stopped. */
export type ApplyResult =
  | { done: true; runtimeUrl: string; token?: string; expiresAt?: string; installationId?: string }
  | { done: false; error: string };

export type Release = { manifest: ReleaseManifest; runtime: ArrayBuffer; mcp: ArrayBuffer };

export type ReleaseSource = { latest(): Promise<Release> };

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** The four operator values the provisioner needs. Missing client id or seal key means 503, never a fallback. */
export type ProvisionConfig = {
  clientId: string;
  sealKey: string;
  releasesOrigin: string;
  dashboardOrigin: string;
};
