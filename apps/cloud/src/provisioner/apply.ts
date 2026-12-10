// The write half: four NDJSON steps (storage → backend → database → agents) that create or reuse each resource, then
// hand the grant to the runtime's single-use /install and forget it. Nothing is persisted here; the only copy of the
// tokens after this request is the browser's memory and the runtime's own D1.
//
// Every step checks before it creates, so a rerun after a partial failure resumes instead of starting over. Any
// `conflict`, or an `adoptable` resource the user has not confirmed, stops before the first write.
import { cf, jsonBody } from "./cf.ts";
import { sha256Hex, utf8 } from "./crypto.ts";
import { CACHE_NAMESPACE, DATA_DATABASE, inspect, MCP_SCRIPT, RUNTIME_COMPATIBILITY_DATE, RUNTIME_SCRIPT } from "./map.ts";
import { ProvisionError, type ApplyResult, type Continuation, type FetchLike, type ProvisionConfig, type ProvisionEvent, type ProvisionStep, type Release, type ReleaseSource } from "./types.ts";

const CRON = "17 3 * * *";
/** workers.dev takes a moment to answer after the first upload; retries are bounded and injected as sleep in tests. */
const INSTALL_ATTEMPTS = 10;

type InstallBody = { token?: string; expiresAt?: string; subject?: string; migrations?: number };

export type ApplyOptions = {
  fetchImpl: FetchLike;
  releases: ReleaseSource;
  config: ProvisionConfig;
  continuation: Continuation;
  accountId: string;
  adopt: string[];
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  newInstallationId: () => string;
  newNonce: () => string;
};

export function applyProvision(options: ApplyOptions): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let finished = false;
      const emit = (event: ProvisionEvent | ApplyResult): void => {
        if ("done" in event) finished = true;
        controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      };
      try {
        await run(options, emit);
      } catch (error) {
        // A list the provisioner could not read completely is its own code (`resource_list_incomplete`), never a generic
        // failure: the caller has to know the account was not inspected rather than that the write half broke.
        const code =
          error instanceof ProvisionError
            ? error.code
            : error instanceof Error && error.message.startsWith("release_")
              ? error.message
              : "provision_failed";
        console.error("provision_apply_failed", code);
        if (!finished) emit({ done: false, error: code });
      } finally {
        controller.close();
      }
    },
  });
}

async function run(options: ApplyOptions, emit: (event: ProvisionEvent | ApplyResult) => void): Promise<void> {
  const inspected = await inspect({
    fetchImpl: options.fetchImpl,
    releases: options.releases,
    continuation: options.continuation,
    accountId: options.accountId,
  });
  const { runtimeUrl } = inspected.plan;

  const conflicts = inspected.plan.resources.filter((resource) => resource.state === "conflict");
  if (conflicts.length) {
    console.error("provision_apply_blocked", "conflict", conflicts.length);
    emit({ done: false, error: "conflict" });
    return;
  }
  const unconfirmed = inspected.plan.resources.filter((resource) => resource.state === "adoptable" && !options.adopt.includes(resource.name));
  if (unconfirmed.length) {
    console.error("provision_apply_blocked", "needs_confirmation", unconfirmed.length);
    emit({ done: false, error: "needs_confirmation" });
    return;
  }

  const accountId = options.accountId;
  const token = options.continuation.accessToken;
  const call = (path: string, init: RequestInit = {}) => cf(options.fetchImpl, token, path, init);
  const fail = (step: ProvisionStep, detail: string, status: number, code: string): void => {
    // Codes, step names and statuses only: never a URL, a body or a token.
    console.error("provision_step_failed", step, status, code);
    emit({ step, state: "error", detail, code });
    emit({ done: false, error: code });
  };
  const agents = async (installationId: string): Promise<{ ok: true } | { ok: false; status: number; code: string }> => {
    emit({ step: "agents", state: "active", detail: `Deploying ${MCP_SCRIPT}` });
    const result = await deployAgents({ options, call, accountId, token, installationId, release: inspected.release, existing: inspected.mcp });
    if (result.ok) emit({ step: "agents", state: "done", detail: `${MCP_SCRIPT} is deployed` });
    return result;
  };
  // Installed already: no upload, no grant handover, and only a Worker a previous run never reached is still created.
  const finishInstalled = async (installationId: string | null): Promise<void> => {
    if (installationId && inspected.mcp?.marker === installationId) {
      emit({ done: true, runtimeUrl });
      return;
    }
    // The MCP Worker is missing: a previous run stopped between the handover and the agents step.
    const finished = installationId ? await agents(installationId) : { ok: false as const, status: 0, code: "installation_id_missing" };
    if (!finished.ok) return fail("agents", `Deploying ${MCP_SCRIPT} failed.`, finished.status, finished.code);
    emit({ done: true, runtimeUrl });
  };

  // Returning user on a new browser: everything is already in place, so there is nothing to create and no grant to hand over.
  if (inspected.plan.installed) {
    emit({ step: "backend", state: "active", detail: "Checking your backend" });
    // TODO(phase 3): run the release update check here and report a newer version before the dashboard signs in.
    emit({ step: "backend", state: "done", detail: `${RUNTIME_SCRIPT} is already installed at ${runtimeUrl}` });
    await finishInstalled(inspected.installationId);
    return;
  }

  emit({ step: "storage", state: "active", detail: `Creating ${DATA_DATABASE} and ${CACHE_NAMESPACE}` });
  if (!inspected.subdomain.current) {
    const response = await call(`/accounts/${accountId}/workers/subdomain`, { method: "PUT", ...jsonBody({ subdomain: inspected.subdomain.next }) });
    if (!response.ok) return fail("storage", "Creating your workers.dev subdomain failed.", response.status, "subdomain_failed");
  }

  let databaseId = inspected.database?.id ?? null;
  if (!databaseId) {
    const response = await call(`/accounts/${accountId}/d1/database`, { method: "POST", ...jsonBody({ name: DATA_DATABASE }) });
    const body = (await response.json().catch(() => null)) as { result?: { uuid?: unknown } } | null;
    databaseId = typeof body?.result?.uuid === "string" && body.result.uuid ? body.result.uuid : null;
    if (!response.ok || !databaseId) return fail("storage", `Creating ${DATA_DATABASE} failed.`, response.status, "database_failed");
  }

  let cacheId = inspected.cache?.id ?? null;
  if (!cacheId) {
    const response = await call(`/accounts/${accountId}/storage/kv/namespaces`, { method: "POST", ...jsonBody({ title: CACHE_NAMESPACE }) });
    const body = (await response.json().catch(() => null)) as { result?: { id?: unknown } } | null;
    cacheId = typeof body?.result?.id === "string" && body.result.id ? body.result.id : null;
    if (!response.ok || !cacheId) return fail("storage", `Creating ${CACHE_NAMESPACE} failed.`, response.status, "cache_failed");
  }
  emit({ step: "storage", state: "done", detail: `${DATA_DATABASE} and ${CACHE_NAMESPACE} are ready` });

  const release = inspected.release;
  const installationId = inspected.installationId ?? options.newInstallationId();
  // The nonce stays in this request. Only sha256(nonce) is uploaded, as INSTALL_CHALLENGE, so /install can prove the
  // caller is the one that just deployed the script.
  const nonce = options.newNonce();
  const challenge = await sha256Hex(utf8(nonce));

  emit({
    step: "backend",
    state: "active",
    detail: `Deploying ${RUNTIME_SCRIPT} v${release.manifest.version} (sha256 ${release.manifest.runtime.sha256.slice(0, 12)}…)`,
  });
  // A backend that is not installed yet is always uploaded, even when its marker and version already match (a run that
  // stopped before /install): the deployed script only accepts the nonce whose hash it carries, so the challenge this run
  // is about to send has to be deployed with it. INSTALLATION_ID and the rest of the bindings stay what they were, and
  // keep_bindings carries the secrets /install wrote on a previous attempt.
  const metadata = runtimeMetadata(options, release.manifest.version, databaseId, cacheId, installationId, challenge);
  const uploaded = await uploadScript(options.fetchImpl, token, accountId, RUNTIME_SCRIPT, metadata, release.runtime);
  if (!uploaded.ok) return fail("backend", `Uploading ${RUNTIME_SCRIPT} failed.`, uploaded.status, "runtime_upload_failed");
  // The schedules endpoint takes the list as the whole body (a top-level array), not wrapped in a `schedules` field.
  const schedules = await call(`/accounts/${accountId}/workers/scripts/${RUNTIME_SCRIPT}/schedules`, {
    method: "PUT",
    ...jsonBody([{ cron: CRON }]),
  });
  if (!schedules.ok) return fail("backend", "Setting the daily cron trigger failed.", schedules.status, "cron_failed");
  const exposed = await call(`/accounts/${accountId}/workers/scripts/${RUNTIME_SCRIPT}/subdomain`, { method: "POST", ...jsonBody({ enabled: true }) });
  if (!exposed.ok) return fail("backend", `Enabling workers.dev for ${RUNTIME_SCRIPT} failed.`, exposed.status, "runtime_subdomain_failed");
  emit({ step: "backend", state: "done", detail: `${RUNTIME_SCRIPT} v${release.manifest.version} is deployed` });

  emit({ step: "database", state: "active", detail: "Applying migrations" });
  const install = await installRuntime(options, runtimeUrl, nonce);
  if (install.status === 410) {
    // The backend was installed already (a rerun, or a lost response): report it and do not hand the grant over again.
    emit({ step: "database", state: "done", detail: "This backend was already installed." });
    // Only the marker the inspection read names the installed backend; a run that had to mint one cannot label the
    // agents, so it ends here instead of deploying a Worker under an id nothing else carries.
    if (inspected.installationId) await finishInstalled(inspected.installationId);
    else emit({ done: true, runtimeUrl });
    return;
  }
  if (!install.body) {
    // 401 is the runtime refusing the nonce: the script answering is not the one this run deployed, which a retry cannot
    // fix, so it is reported as its own code instead of a generic install failure.
    const code = install.status === 401 ? "install_unauthorized" : "install_failed";
    return fail("database", "Installing the backend failed.", install.status, code);
  }
  emit({ step: "database", state: "done", detail: `Applied ${install.body.migrations ?? 0} migrations` });

  const deployed = await agents(installationId);
  if (!deployed.ok) return fail("agents", `Deploying ${MCP_SCRIPT} failed.`, deployed.status, deployed.code);

  emit({ done: true, runtimeUrl, token: install.body.token, expiresAt: install.body.expiresAt, installationId });
}

/** Upload the MCP Worker unless it already carries this installation's marker, then expose it on workers.dev. */
async function deployAgents(ctx: {
  options: ApplyOptions;
  call: (path: string, init?: RequestInit) => Promise<Response>;
  accountId: string;
  token: string;
  installationId: string;
  release: Release;
  existing: { marker: string | null } | null;
}): Promise<{ ok: true } | { ok: false; status: number; code: string }> {
  if (ctx.existing?.marker !== ctx.installationId) {
    const response = await uploadScript(ctx.options.fetchImpl, ctx.token, ctx.accountId, MCP_SCRIPT, mcpMetadata(ctx.installationId), ctx.release.mcp);
    if (!response.ok) return { ok: false, status: response.status, code: "mcp_upload_failed" };
  }
  const exposed = await ctx.call(`/accounts/${ctx.accountId}/workers/scripts/${MCP_SCRIPT}/subdomain`, { method: "POST", ...jsonBody({ enabled: true }) });
  if (!exposed.ok) return { ok: false, status: exposed.status, code: "mcp_subdomain_failed" };
  return { ok: true };
}

/** Bindings per artifacts/contracts.md. The runtime mints its own session and sealing secrets inside /install. */
function runtimeMetadata(
  options: ApplyOptions,
  version: string,
  databaseId: string,
  cacheId: string,
  installationId: string,
  challenge: string,
): unknown {
  return {
    main_module: "index.js",
    compatibility_date: RUNTIME_COMPATIBILITY_DATE,
    bindings: [
      { type: "d1", name: "DB", id: databaseId },
      { type: "kv_namespace", name: "CACHE", namespace_id: cacheId },
      { type: "browser", name: "BROWSER" },
      { type: "plain_text", name: "INSTALLATION_ID", text: installationId },
      { type: "plain_text", name: "CF_ACCOUNT_ID", text: options.accountId },
      // The migrator takes a D1 Time Travel bookmark before applying anything, and that call needs the database id.
      { type: "plain_text", name: "D1_DATABASE_ID", text: databaseId },
      { type: "plain_text", name: "OAUTH_CLIENT_ID", text: options.config.clientId },
      { type: "plain_text", name: "DASHBOARD_ORIGINS", text: options.config.dashboardOrigin },
      { type: "plain_text", name: "RELEASES_ORIGIN", text: options.config.releasesOrigin },
      { type: "plain_text", name: "RUNTIME_VERSION", text: version },
      { type: "plain_text", name: "INSTALL_CHALLENGE", text: challenge },
    ],
    tags: ["flarepunk"],
    keep_bindings: ["secret_text"],
  };
}

function mcpMetadata(installationId: string): unknown {
  return {
    main_module: "index.js",
    compatibility_date: RUNTIME_COMPATIBILITY_DATE,
    bindings: [
      { type: "service", name: "RUNTIME", service: RUNTIME_SCRIPT },
      { type: "plain_text", name: "INSTALLATION_ID", text: installationId },
    ],
    tags: ["flarepunk"],
    keep_bindings: ["secret_text"],
  };
}

async function uploadScript(
  fetchImpl: FetchLike,
  token: string,
  accountId: string,
  name: string,
  metadata: unknown,
  module: ArrayBuffer,
): Promise<Response> {
  const form = new FormData();
  form.set("metadata", JSON.stringify(metadata));
  form.set("index.js", new File([module], "index.js", { type: "application/javascript+module" }));
  return cf(fetchImpl, token, `/accounts/${accountId}/workers/scripts/${name}`, { method: "PUT", body: form, signal: AbortSignal.timeout(60000) });
}

async function installRuntime(options: ApplyOptions, runtimeUrl: string, nonce: string): Promise<{ status: number; body: InstallBody | null }> {
  const continuation: Continuation = options.continuation;
  const body = JSON.stringify({
    refreshToken: continuation.refreshToken,
    accessToken: continuation.accessToken,
    accessExpiresIn: Math.max(0, Math.floor((Date.parse(continuation.accessExpiresAt) - options.now()) / 1000)),
    cfUserId: continuation.cfUserId,
    accountId: options.accountId,
    scopes: continuation.scopes,
  });
  for (let attempt = 0; attempt < INSTALL_ATTEMPTS; attempt += 1) {
    const response = await options
      .fetchImpl(`${runtimeUrl}/install`, {
        method: "POST",
        headers: { authorization: `Bearer ${nonce}`, "content-type": "application/json" },
        body,
        signal: AbortSignal.timeout(15000),
      })
      .catch(() => null);
    if (response?.status === 410) return { status: 410, body: null };
    if (response?.ok) return { status: response.status, body: (await response.json().catch(() => null)) as InstallBody | null };
    // Any 4xx other than 404 is the runtime refusing the handover; retrying cannot fix it.
    if (response && response.status !== 404 && response.status < 500) return { status: response.status, body: null };
    await options.sleep(Math.min(250 * 2 ** attempt, 5000));
  }
  return { status: 0, body: null };
}
