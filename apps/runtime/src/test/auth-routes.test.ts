// Every route on the runtime is either public on purpose or answers 401 without a credential. This table is the audit:
// a new route that forgets its bearer check fails here.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Env } from "../env.ts";
import worker from "../index.ts";
import { createFakeKv, createRuntimeD1 } from "./fake-d1.ts";

const RUNTIME_URL = "https://flarepunk-runtime.example.workers.dev";
const ORIGIN = "https://app.example.com";

function setup(): Env {
  return {
    DB: createRuntimeD1().db,
    CACHE: createFakeKv().kv,
    DASHBOARD_ORIGINS: ORIGIN,
    OAUTH_CLIENT_ID: "client-1",
    INSTALL_CHALLENGE: "challenge",
    INSTALLATION_ID: "installation-1",
    CF_ACCOUNT_ID: "account-1",
  } as Env;
}

/** Every `/connect/*` route the dashboard calls. The tail socket is the exception: it authenticates with a ticket. */
const CONNECT_ROUTES: [string, "GET" | "POST"][] = [
  ["/connect/status", "GET"],
  ["/connect/ws-ticket", "POST"],
  ["/connect/workers", "GET"],
  ["/connect/worker", "POST"],
  ["/connect/worker/create", "POST"],
  ["/connect/worker/clear", "POST"],
  ["/connect/activity", "GET"],
  ["/connect/projects", "GET"],
  ["/connect/projects/create", "POST"],
  ["/connect/architecture", "GET"],
  ["/connect/architecture/live", "GET"],
  ["/connect/workers/metrics", "GET"],
  ["/connect/free-tier", "GET"],
  ["/connect/workers/config", "GET"],
  ["/connect/workers/logs", "GET"],
  ["/connect/icon", "GET"],
  ["/connect/preview", "GET"],
  ["/connect/defaults", "POST"],
  ["/connect/previews", "GET"],
  ["/connect/previews/read", "GET"],
  ["/connect/previews/status", "GET"],
  ["/connect/previews/resolve", "GET"],
  ["/connect/deployments", "GET"],
  ["/connect/deployments/rollback", "POST"],
  ["/connect/deployments/version-urls", "POST"],
  ["/connect/builds/current", "GET"],
  ["/connect/builds/latest", "GET"],
  ["/connect/environments", "GET"],
  ["/connect/databases/activity", "GET"],
  ["/connect/database", "POST"],
  ["/connect/database/update", "POST"],
  ["/connect/kv", "POST"],
  ["/connect/kv/update", "POST"],
  ["/connect/vectorize", "POST"],
  ["/connect/ai", "GET"],
  ["/connect/services", "POST"],
  ["/connect/services/check", "POST"],
  ["/connect/services/d1", "POST"],
  ["/connect/r2/buckets", "GET"],
  ["/connect/r2", "POST"],
  ["/connect/r2/bucket", "GET"],
  ["/connect/r2/object", "GET"],
  ["/connect/teardown/plan", "POST"],
  ["/connect/teardown", "POST"],
  ["/connect/repos", "GET"],
  ["/connect/repo", "GET"],
  ["/connect/repo/candidates", "GET"],
];

/** Routes that must refuse an unauthenticated caller. */
const PROTECTED: [string, "GET" | "POST", HeadersInit?][] = [
  ...CONNECT_ROUTES,
  // A browser cannot set headers on an upgrade, so this route takes a single-use ticket; without one it is a 401.
  ["/connect/workers/logs/live", "GET", { upgrade: "websocket" }],
  ["/install", "POST"],
  ["/auth/renew", "POST"],
  ["/bootstrap", "POST"],
  ["/mcp", "POST"],
  ["/v1/projects", "GET"],
  ["/oauth/authorize/approve", "POST"],
];

/** Routes that are public on purpose, with the answer an unauthenticated caller gets. */
const PUBLIC: [string, "GET" | "POST", number][] = [
  ["/health", "GET", 200],
  ["/.well-known/oauth-protected-resource", "GET", 200],
  ["/.well-known/oauth-authorization-server", "GET", 200],
  ["/oauth/register", "POST", 400],
  ["/oauth/authorize", "GET", 400],
  ["/oauth/token", "POST", 400],
  ["/auth/exchange", "POST", 400],
];

test("every protected route answers 401 without a bearer", async () => {
  const env = setup();
  for (const [path, method, headers] of PROTECTED) {
    const response = await worker.fetch(new Request(`${RUNTIME_URL}${path}`, { method, headers }), env);
    assert.equal(response.status, 401, `${method} ${path}`);
    assert.deepEqual(await response.json(), { error: "unauthorized" }, `${method} ${path}`);
  }
});

test("the public routes are exactly the ones that need no bearer", async () => {
  const env = setup();
  for (const [path, method, status] of PUBLIC) {
    const response = await worker.fetch(new Request(`${RUNTIME_URL}${path}`, { method }), env);
    assert.equal(response.status, status, `${method} ${path}`);
  }
});

test("preflight needs no bearer either", async () => {
  const env = setup();
  const response = await worker.fetch(
    new Request(`${RUNTIME_URL}/v1/projects`, { method: "OPTIONS", headers: { origin: ORIGIN } }),
    env,
  );
  assert.equal(response.status, 204);
});

test("an unknown /v1 path is a 404: the operation table is not a secret, the data behind it is", async () => {
  const env = setup();
  const response = await worker.fetch(new Request(`${RUNTIME_URL}/v1/nope`), env);
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "not_found" });
});
