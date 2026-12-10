import assert from "node:assert/strict";
import { test } from "node:test";
import { connectSendFeedback, connectSettingsBackup, connectWorkerLogsLiveUrl, reconnectCloudflare } from "./connect-api.ts";
import { setRuntimeSession } from "./runtime-session.ts";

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

function harness(): { calls: { url: string; init: RequestInit }[] } {
  (globalThis as unknown as { localStorage: Storage }).localStorage = memoryStore();
  (globalThis as unknown as { sessionStorage: Storage }).sessionStorage = memoryStore();
  localStorage.setItem("fp-runtime-url", BACKEND);
  setRuntimeSession({ token: "bearer-1", expiresAt: LIVE_BEARER() });
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    return Response.json({ ticket: "ticket-1" });
  }) as typeof fetch;
  (globalThis as unknown as { window: unknown }).window = { dispatchEvent: () => true, location: { assign: () => undefined } };
  return { calls };
}

test("the live log tail buys a ticket and puts only the ticket in the socket URL", async () => {
  const { calls } = harness();

  const url = await connectWorkerLogsLiveUrl("acme-web", { q: "error", errors: true });

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, `${BACKEND}/connect/ws-ticket`);
  assert.equal(calls[0]!.init.method, "POST");
  assert.equal(new Headers(calls[0]!.init.headers).get("authorization"), "Bearer bearer-1");
  assert.equal(calls[0]!.init.credentials, "omit");

  const socket = new URL(url);
  assert.equal(socket.protocol, "wss:");
  assert.equal(socket.host, "flarepunk-runtime.example.workers.dev");
  assert.equal(socket.pathname, "/connect/workers/logs/live");
  assert.equal(socket.searchParams.get("script"), "acme-web");
  assert.equal(socket.searchParams.get("q"), "error");
  assert.equal(socket.searchParams.get("errors"), "1");
  assert.equal(socket.searchParams.get("ticket"), "ticket-1");
  // The bearer stays out of the URL entirely.
  assert.equal(url.includes("bearer-1"), false);
});

test("without a stored backend there is no socket and no request", async () => {
  const { calls } = harness();
  localStorage.removeItem("fp-runtime-url");

  await assert.rejects(() => connectWorkerLogsLiveUrl("acme-web"), /no_runtime/);
  assert.deepEqual(calls, []);
});

test("a failed ticket rejects instead of opening an unauthenticated socket", async () => {
  harness();
  globalThis.fetch = (async () => Response.json({ error: "unauthorized" }, { status: 401 })) as typeof fetch;

  await assert.rejects(() => connectWorkerLogsLiveUrl("acme-web"), /unauthorized/);
});

test("reconnectCloudflare navigates the current tab to the dashboard sign-in", () => {
  const assigned: string[] = [];
  harness();
  (globalThis as unknown as { window: unknown }).window = { dispatchEvent: () => true, location: { assign: (href: string) => assigned.push(href) } };

  reconnectCloudflare();

  assert.deepEqual(assigned, ["/connect"]);
});

test("the settings backup point reads the runtime's bookmark", async () => {
  const { calls } = harness();
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    return Response.json({ bookmark: "000004e5-0000-0000-0000-000000000000", at: "2026-02-01T10:00:00Z", fromSchema: 3 });
  }) as typeof fetch;

  const backup = await connectSettingsBackup();

  assert.equal(calls[0]!.url, `${BACKEND}/connect/settings/backup`);
  assert.deepEqual(backup, { bookmark: "000004e5-0000-0000-0000-000000000000", at: "2026-02-01T10:00:00Z", fromSchema: 3 });
});

test("an installation that has not upgraded has no backup point", async () => {
  harness();
  globalThis.fetch = (async () => Response.json({})) as typeof fetch;
  assert.equal(await connectSettingsBackup(), null);
});

test("a failed backup read is an error, not an empty backup point", async () => {
  harness();
  globalThis.fetch = (async () => Response.json({ error: "unauthorized" }, { status: 401 })) as typeof fetch;
  await assert.rejects(() => connectSettingsBackup(), /unauthorized/);
});

test("feedback posts the message, the typed email and the page context to the operator endpoint", async () => {
  const { calls } = harness();
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    return Response.json({ ok: true });
  }) as typeof fetch;

  await connectSendFeedback(CLOUD, {
    kind: "bug",
    message: "the worker list is empty",
    email: "person@example.com",
    context: { page: "/?sel=worker", project: "acme", viewport: "1280x800" },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, `${CLOUD}/cloud/v1/feedback`);
  assert.equal(calls[0]!.init.method, "POST");
  // Operator data, no auth: the cloud keeps no session for this browser any more.
  assert.equal(calls[0]!.init.credentials, "omit");
  assert.equal(new Headers(calls[0]!.init.headers).get("authorization"), null);
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
    kind: "bug",
    message: "the worker list is empty",
    email: "person@example.com",
    context: { page: "/?sel=worker", project: "acme", viewport: "1280x800" },
  });
});

test("a rejected message surfaces the operator endpoint's code", async () => {
  harness();
  globalThis.fetch = (async () => Response.json({ error: "rate_limited" }, { status: 429 })) as typeof fetch;

  await assert.rejects(
    () => connectSendFeedback(CLOUD, { kind: "general", message: "hi", email: "person@example.com", context: { page: "/", project: "", viewport: "800x600" } }),
    /rate_limited/,
  );
});
