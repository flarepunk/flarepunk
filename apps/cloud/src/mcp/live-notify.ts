import type { Env } from "../env.ts";

/** The slice of `ExecutionContext` the tools need; tests pass a fake that collects the promises. */
export type Waiter = { waitUntil(promise: Promise<unknown>): void };

export type ToolStartInput = { call_id: string; tool: string; actor_label: string | null; project_id: string; at: string };

function logFailure(error: unknown): void {
  console.error("live_notify_failed", error instanceof Error ? error.name : "Error");
}

/** Runs `rpc` against the org's ProjectLive DO. Never throws, never retries; a failure logs the error name only. */
async function callLive(env: Env, orgId: string, rpc: (stub: any) => Promise<unknown>): Promise<boolean> {
  try {
    if (!env.PROJECT_LIVE) throw new TypeError("missing_binding");
    await rpc(env.PROJECT_LIVE.get(env.PROJECT_LIVE.idFromName(orgId)));
    return true;
  } catch (error) {
    logFailure(error);
    return false;
  }
}

/** Fire-and-forget `toolStart` in `waitUntil`. The returned promise never rejects; a later notify for the same call waits on it so `tool.done` cannot overtake `tool.start`. */
export function startLive(waiter: Waiter | undefined, env: Env, orgId: string, input: ToolStartInput): Promise<void> {
  if (!waiter) return Promise.resolve();
  const done = callLive(env, orgId, (stub) => stub.toolStart(input)).then(() => undefined);
  waiter.waitUntil(done);
  return done;
}

/** Payload-free poke: the DO reads the committed rows itself. Runs in `waitUntil`, so the tool result never waits on it. */
export function notifyLive(waiter: Waiter | undefined, env: Env, orgId: string, input: { seq: number; call_id?: string }, after?: Promise<void>): void {
  if (!waiter) return;
  const run = async () => {
    await after;
    if (await callLive(env, orgId, (stub) => stub.notify(input))) console.log("live_notified", input.seq);
  };
  waiter.waitUntil(run());
}
