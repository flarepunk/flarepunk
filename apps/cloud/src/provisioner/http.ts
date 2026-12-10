// The four `/provision/v1/*` routes. Stateless: every route either returns a sealed continuation, reads Cloudflare, or
// streams apply progress. Nothing is written to this Worker's storage, and no response or log line carries a token.
import type { Env } from "../env.ts";
import { applyProvision } from "./apply.ts";
import { randomToken } from "./crypto.ts";
import { inspect, lookupRuntime } from "./map.ts";
import { exchangeCode } from "./oauth.ts";
import { httpReleaseSource } from "./release.ts";
import { openContinuation, sealContinuation } from "./seal.ts";
import { ProvisionError, type Continuation, type FetchLike, type ProvisionConfig, type ReleaseSource } from "./types.ts";

export const PROVISION_PREFIX = "/provision/v1/";

/** Injected by tests: no network, no real clock, no random ids. */
export type ProvisionDeps = {
  fetchImpl?: FetchLike;
  releases?: ReleaseSource;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  newInstallationId?: () => string;
  newNonce?: () => string;
};

/** Both operator values are required. Without them the routes answer 503 rather than falling back to a weaker mode. */
export function provisionConfig(env: Env): ProvisionConfig | null {
  if (!env.OAUTH_PUBLIC_CLIENT_ID || !env.PROVISIONER_SEAL_KEY) return null;
  return {
    clientId: env.OAUTH_PUBLIC_CLIENT_ID,
    sealKey: env.PROVISIONER_SEAL_KEY,
    releasesOrigin: (env.RELEASES_ORIGIN || "https://releases.flarepunk.com").replace(/\/$/, ""),
    dashboardOrigin: (env.RUNTIME_DASHBOARD_ORIGIN || env.DASHBOARD_ORIGIN || "https://app.flarepunk.com").replace(/\/$/, ""),
  };
}

export async function handleProvision(
  request: Request,
  pathname: string,
  env: Env,
  body: Record<string, unknown>,
  deps: ProvisionDeps = {},
): Promise<Response> {
  const config = provisionConfig(env);
  if (!config) return json({ error: "provisioner_not_configured" }, 503);
  const fetchImpl = deps.fetchImpl ?? ((input: string, init?: RequestInit) => fetch(input, init));
  const releases = deps.releases ?? httpReleaseSource(fetchImpl, config.releasesOrigin);
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  try {
    if (request.method !== "POST") return json({ error: "not_found" }, 404);
    if (pathname === `${PROVISION_PREFIX}exchange`) {
      const code = text(body.code);
      const codeVerifier = text(body.codeVerifier);
      const redirectUri = text(body.redirectUri);
      if (!code || !codeVerifier || !redirectUri) throw new ProvisionError("invalid_input", 400);
      const outcome = await exchangeCode(fetchImpl, config.clientId, { code, codeVerifier, redirectUri }, now);
      if (!outcome.ok) return json({ error: outcome.error }, 400);
      // The browser keeps this in memory only; it cannot read inside it.
      return json({ continuation: await sealContinuation(config.sealKey, outcome.continuation), accounts: outcome.accounts });
    }
    if (pathname === `${PROVISION_PREFIX}plan`) {
      const continuation = await continuationOf(config, body, now);
      const inspected = await inspect({ fetchImpl, releases, continuation, accountId: accountIdOf(body) });
      return json(inspected.plan);
    }
    if (pathname === `${PROVISION_PREFIX}apply`) {
      const continuation = await continuationOf(config, body, now);
      const stream = applyProvision({
        fetchImpl,
        releases,
        config,
        continuation,
        accountId: accountIdOf(body),
        adopt: Array.isArray(body.adopt) ? body.adopt.filter((name): name is string => typeof name === "string") : [],
        sleep,
        now,
        newInstallationId: deps.newInstallationId ?? (() => crypto.randomUUID()),
        newNonce: deps.newNonce ?? (() => randomToken()),
      });
      return new Response(stream, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
    }
    if (pathname === `${PROVISION_PREFIX}lookup`) {
      const continuation = await continuationOf(config, body, now);
      return json(await lookupRuntime({ fetchImpl, continuation, accountId: accountIdOf(body) }));
    }
    return json({ error: "not_found" }, 404);
  } catch (error) {
    if (error instanceof ProvisionError) return json({ error: error.code }, error.status);
    const code = error instanceof Error && error.message.startsWith("release_") ? error.message : "request_failed";
    console.error("provision_request_failed", code);
    return json({ error: code }, code === "request_failed" ? 500 : 502);
  }
}

async function continuationOf(config: ProvisionConfig, body: Record<string, unknown>, now: () => number): Promise<Continuation> {
  const sealed = text(body.continuation);
  const continuation = sealed ? await openContinuation(config.sealKey, sealed, now()) : null;
  if (!continuation) throw new ProvisionError("continuation_invalid", 400);
  return continuation;
}

function accountIdOf(body: Record<string, unknown>): string {
  const accountId = text(body.accountId);
  if (!accountId) throw new ProvisionError("invalid_input", 400);
  return accountId;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { "cache-control": "no-store" } });
}
