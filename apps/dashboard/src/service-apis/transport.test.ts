import assert from "node:assert/strict";
import { test } from "node:test";
import { runtimeSession, setRuntimeSession } from "../runtime-session.ts";
import { applyHealth, resetUpdateState, updateState } from "../update-state.ts";
import { cloudFetch, connectFetch, hasRuntime, RECONNECT_EVENT, runtimeFetch, runtimeRequest } from "./transport.ts";

const CLOUD = "https://cloud.example";
const BACKEND = "https://flarepunk-runtime.example.workers.dev";
const LIVE_BEARER = () => new Date(Date.now() + 3_600_000).toISOString();

function memoryStore(): Storage {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  } as unknown as Storage;
}

/** A backend URL in localStorage, a live bearer in memory and a window that records the reconnect event. */
function runtimeHarness(): { events: string[] } {
  resetUpdateState();
  (globalThis as unknown as { localStorage: Storage }).localStorage = memoryStore();
  (globalThis as unknown as { sessionStorage: Storage }).sessionStorage = memoryStore();
  localStorage.setItem("fp-runtime-url", BACKEND);
  setRuntimeSession({ token: "bearer-1", expiresAt: LIVE_BEARER() });
  const events: string[] = [];
  (globalThis as unknown as { window: unknown }).window = {
    dispatchEvent: (event: Event) => {
      events.push(event.type);
      return true;
    },
  };
  return { events };
}

/** No backend URL stored: the browser has never finished a first connect. */
function noRuntimeHarness(): { events: string[] } {
  resetUpdateState();
  (globalThis as unknown as { localStorage: Storage }).localStorage = memoryStore();
  (globalThis as unknown as { sessionStorage: Storage }).sessionStorage = memoryStore();
  setRuntimeSession(null);
  const events: string[] = [];
  (globalThis as unknown as { window: unknown }).window = {
    dispatchEvent: (event: Event) => {
      events.push(event.type);
      return true;
    },
  };
  return { events };
}

function recordFetch(response: () => Response): { calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    return response();
  }) as typeof fetch;
  return { calls };
}

test("a connect path keeps its query string and reaches the runtime", async () => {
  runtimeHarness();
  const { calls } = recordFetch(() => Response.json({ ok: true }));

  await connectFetch("/connect/activity?since=12&limit=100");
  await connectFetch("/connect/repo/branches/feature%2Flogin/preview");

  assert.deepEqual(
    calls.map((call) => call.url),
    [
      `${BACKEND}/connect/activity?since=12&limit=100`,
      `${BACKEND}/connect/repo/branches/feature%2Flogin/preview`,
    ],
  );
});

test("anything that is not a connect path is refused before it leaves the browser", async () => {
  runtimeHarness();
  const { calls } = recordFetch(() => Response.json({ ok: true }));

  await assert.rejects(() => connectFetch("/provision/v1/apply"), /connect_path_invalid/);
  // A cloud route can never be reached through the connect seam, even if a stale caller still builds one.
  await assert.rejects(() => connectFetch("/cloud/v1/entitlements"), /connect_path_invalid/);
  await assert.rejects(() => connectFetch("https://elsewhere.example/connect/status"), /connect_path_invalid/);
  assert.deepEqual(calls, []);
});

test("with no backend stored a connect call fails without a request", async () => {
  noRuntimeHarness();
  const { calls } = recordFetch(() => Response.json({ ok: true }));

  await assert.rejects(() => connectFetch("/connect/status"), /no_runtime/);
  await assert.rejects(() => runtimeFetch("/connect/preview"), /no_runtime/);

  assert.deepEqual(calls, []);
  assert.equal(hasRuntime(), false);
});

test("the runtime call carries the in-memory bearer and no credentials", async () => {
  runtimeHarness();
  const { calls } = recordFetch(() => Response.json({ status: "connected" }));

  await connectFetch("/connect/status?x=1");

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, `${BACKEND}/connect/status?x=1`);
  assert.equal(calls[0]!.init.credentials, "omit");
  assert.equal(new Headers(calls[0]!.init.headers).get("authorization"), "Bearer bearer-1");
  // The bearer never reaches the URL.
  assert.equal(calls[0]!.url.includes("bearer-1"), false);
  assert.equal(hasRuntime(), true);
});

test("runtimeFetch is the runtime-only half media loads use", async () => {
  runtimeHarness();
  const { calls } = recordFetch(() => new Response(new Blob([new Uint8Array([1])])));

  await runtimeFetch("/connect/preview?preview=feature-login");

  assert.equal(calls[0]!.url, `${BACKEND}/connect/preview?preview=feature-login`);
  assert.equal(new Headers(calls[0]!.init.headers).get("authorization"), "Bearer bearer-1");
});

test("the caller's init survives the runtime call", async () => {
  runtimeHarness();
  const { calls } = recordFetch(() => Response.json({ ok: true }));

  await connectFetch("/connect/worker", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scriptName: "acme-web" }),
  });

  assert.equal(calls[0]!.init.method, "POST");
  assert.equal(new Headers(calls[0]!.init.headers).get("content-type"), "application/json");
  assert.equal(calls[0]!.init.body, JSON.stringify({ scriptName: "acme-web" }));
});

test("a 401 reconnect_required clears the session, fires fp:reconnect and keeps the backend URL", async () => {
  const { events } = runtimeHarness();
  recordFetch(() => Response.json({ error: "reconnect_required" }, { status: 401 }));

  const response = await connectFetch("/connect/workers");

  assert.equal(response.status, 401);
  // The body is still readable by the caller after the check.
  assert.deepEqual(await response.json(), { error: "reconnect_required" });
  assert.deepEqual(events, [RECONNECT_EVENT]);
  assert.equal(runtimeSession(), null);
  assert.equal(localStorage.getItem("fp-runtime-url"), BACKEND);
  assert.equal(hasRuntime(), true);
});

test("a 401 unauthorized also asks for a new sign-in", async () => {
  const { events } = runtimeHarness();
  recordFetch(() => Response.json({ error: "unauthorized" }, { status: 401 }));

  await connectFetch("/connect/status");

  assert.deepEqual(events, [RECONNECT_EVENT]);
  assert.equal(runtimeSession(), null);
});

test("other failures leave the session alone", async () => {
  const { events } = runtimeHarness();
  recordFetch(() => Response.json({ error: "scan_failed" }, { status: 500 }));

  await connectFetch("/connect/architecture");

  assert.deepEqual(events, []);
  assert.equal(runtimeSession()?.token, "bearer-1");
});

test("a fresh tab with no session is not a reconnect event", async () => {
  const { events } = runtimeHarness();
  setRuntimeSession(null);
  const { calls } = recordFetch(() => Response.json({ status: "connected" }));

  await assert.rejects(() => connectFetch("/connect/status"), /reconnect_required/);

  assert.deepEqual(calls, []);
  assert.deepEqual(events, []);
  // The backend URL is still the user's; only the memory-only bearer is gone.
  assert.equal(hasRuntime(), true);
});

test("a renewal the runtime rejects fires fp:reconnect", async () => {
  const { events } = runtimeHarness();
  setRuntimeSession({ token: "expired", expiresAt: new Date(Date.now() - 1_000).toISOString() });
  recordFetch(() => Response.json({ error: "reconnect_required" }, { status: 401 }));

  await assert.rejects(() => connectFetch("/connect/status"), /reconnect_required/);

  assert.deepEqual(events, [RECONNECT_EVENT]);
  assert.equal(runtimeSession(), null);
});

test("the operator endpoint stays on the cloud and sends neither credentials nor a bearer", async () => {
  runtimeHarness();
  const { calls } = recordFetch(() => Response.json({ ok: true }));

  await cloudFetch(CLOUD, "/cloud/v1/feedback", { method: "POST" });

  assert.equal(calls[0]!.url, `${CLOUD}/cloud/v1/feedback`);
  assert.equal(calls[0]!.init.credentials, "omit");
  assert.equal(new Headers(calls[0]!.init.headers).get("authorization"), null);
});

test("a write is refused locally while an update is pending, and reads keep working", async () => {
  runtimeHarness();
  applyHealth({ version: "0.1.0", schema: 2 });
  const { calls } = recordFetch(() => Response.json({ ok: true }));

  await assert.rejects(
    () => connectFetch("/connect/worker", { method: "POST", body: "{}" }),
    /update_required/,
  );
  assert.deepEqual(calls, [], "the write never leaves the browser");

  const response = await connectFetch("/connect/workers");
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
});

test("the update itself is not blocked by the write block", async () => {
  runtimeHarness();
  applyHealth({ version: "0.1.0", schema: 2 });
  const { calls } = recordFetch(() => Response.json({ updated: true, version: "0.2.0" }));

  const response = await runtimeRequest("/update", { method: "POST" });

  assert.equal(response.status, 200);
  assert.equal(calls[0]!.url, `${BACKEND}/update`);
  assert.equal(new Headers(calls[0]!.init.headers).get("authorization"), "Bearer bearer-1");
});

test("a 409 contract_upgrade_required flips the dashboard into the breaking state", async () => {
  runtimeHarness();
  applyHealth({ version: "0.1.0", schema: 1 });
  recordFetch(() => Response.json({ error: "contract_upgrade_required" }, { status: 409 }));

  const response = await connectFetch("/connect/workers");

  assert.equal(response.status, 409);
  // The body is still readable by the caller after the check.
  assert.deepEqual(await response.json(), { error: "contract_upgrade_required" });
  assert.deepEqual(updateState().breaking, { version: "0.1.0", reason: "runtime_newer" });
});

test("a 409 schema_ahead flips the dashboard into the breaking state", async () => {
  runtimeHarness();
  recordFetch(() => Response.json({ error: "schema_ahead" }, { status: 409 }));

  await connectFetch("/connect/workers");

  assert.equal(updateState().breaking?.reason, "schema_ahead");
});

test("a 409 migration_failed asks for support instead of an update", async () => {
  runtimeHarness();
  recordFetch(() => Response.json({ error: "migration_failed" }, { status: 409 }));

  await connectFetch("/connect/worker", { method: "POST", body: "{}" });

  assert.deepEqual(updateState().migrationFailed, { code: "migration_failed" });
  assert.equal(updateState().breaking, null);
});
