/**
 * The stateless first-connect provisioner (apps/cloud/src/provisioner). Every call is a POST with a JSON body: the
 * sealed continuation and the PKCE code never travel in a URL, a log line or storage.
 */

export type ProvisionAccount = { id: string; name: string };
export type ResourceKind = "d1" | "kv" | "runtime" | "mcp";
export type ResourceState = "missing" | "ours" | "adoptable" | "conflict";
export type ProvisionResource = {
  kind: ResourceKind;
  name: string;
  id?: string;
  state: ResourceState;
  reason?: string;
};
export type ProvisionRelease = { version: string; runtimeSha256: string; mcpSha256: string };
export type ProvisionPlan = {
  accountId: string;
  runtimeUrl: string;
  release: ProvisionRelease;
  resources: ProvisionResource[];
  installed: boolean;
};
export type ProvisionExchange = { continuation: string; accounts: ProvisionAccount[] };

export type ApplyStep = "storage" | "backend" | "database" | "agents";
export type ApplyProgress = { step: ApplyStep; state: "active" | "done" | "error"; detail?: string; code?: string };
export type ApplyDone =
  | { done: true; runtimeUrl: string; token?: string; expiresAt?: string; installationId?: string }
  | { done: false; error: string };
export type ApplyEvent = ApplyProgress | ApplyDone;

/** What a backend URL looks like to a reader of the plan: `D1 database flarepunk-data`. */
export function resourceLabel(resource: Pick<ProvisionResource, "kind" | "name">): string {
  const noun: Record<ResourceKind, string> = {
    d1: "D1 database",
    kv: "KV namespace",
    runtime: "Worker",
    mcp: "Worker",
  };
  return `${noun[resource.kind]} ${resource.name}`;
}

export function provisionExchange(
  origin: string,
  body: { code: string; codeVerifier: string; redirectUri: string },
  signal?: AbortSignal,
): Promise<ProvisionExchange> {
  return postJson<ProvisionExchange>(origin, "/provision/v1/exchange", body, signal);
}

export function provisionPlan(
  origin: string,
  body: { continuation: string; accountId: string },
  signal?: AbortSignal,
): Promise<ProvisionPlan> {
  return postJson<ProvisionPlan>(origin, "/provision/v1/plan", body, signal);
}

export function provisionLookup(
  origin: string,
  body: { continuation: string; accountId: string },
  signal?: AbortSignal,
): Promise<{ runtimeUrl: string | null }> {
  return postJson<{ runtimeUrl: string | null }>(origin, "/provision/v1/lookup", body, signal);
}

/** Streams `/provision/v1/apply` (`application/x-ndjson`) and returns the final event. */
export async function provisionApply(
  origin: string,
  body: { continuation: string; accountId: string; adopt: string[] },
  onEvent: (event: ApplyEvent) => void,
  signal?: AbortSignal,
): Promise<ApplyDone> {
  const response = await fetch(`${base(origin)}/provision/v1/apply`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) throw new Error(await failureCode(response));
  const finals: ApplyDone[] = [];
  await readNdjson<ApplyEvent>(response.body, (event) => {
    if ("done" in event) finals.push(event);
    onEvent(event);
  });
  const last = finals[finals.length - 1];
  if (!last) throw new Error("stream_incomplete");
  return last;
}

/** Reads newline-delimited JSON, one event per line, across arbitrary chunk boundaries. */
export async function readNdjson<T>(stream: ReadableStream<Uint8Array> | null, onEvent: (event: T) => void): Promise<void> {
  if (!stream) return;
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let end = buffer.indexOf("\n");
    while (end !== -1) {
      emit(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      end = buffer.indexOf("\n");
    }
  }
  buffer += decoder.decode();
  emit(buffer);

  function emit(line: string): void {
    const trimmed = line.trim();
    if (trimmed) onEvent(JSON.parse(trimmed) as T);
  }
}

async function postJson<T>(origin: string, path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`${base(origin)}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) throw new Error(await failureCode(response));
  return (await response.json()) as T;
}

async function failureCode(response: Response): Promise<string> {
  const data = (await response.json().catch(() => ({}))) as { error?: string };
  return data.error || `provision_${response.status}`;
}

function base(origin: string): string {
  return origin.trim().replace(/\/+$/, "");
}
