import assert from "node:assert/strict";
import { test } from "node:test";
import type { Env } from "../env.ts";
import worker from "../index.ts";
import { createEmptyD1, createFakeKv, createRuntimeD1 } from "./fake-d1.ts";
import { MIGRATIONS } from "../migrations-data.ts";

const ORIGIN = "https://app.example.com";
const RUNTIME_URL = "https://flarepunk-runtime.example.workers.dev";

function envWith(db: D1Database): Env {
  return { DB: db, CACHE: createFakeKv().kv, DASHBOARD_ORIGINS: ORIGIN, RUNTIME_VERSION: "1.2.3" } as Env;
}

test("preflight echoes an exact-match dashboard origin without credentials", async () => {
  const env = envWith(createRuntimeD1().db);
  const response = await worker.fetch(
    new Request(`${RUNTIME_URL}/v1/projects`, { method: "OPTIONS", headers: { origin: ORIGIN } }),
    env,
  );
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), ORIGIN);
  assert.equal(response.headers.get("access-control-allow-credentials"), null);
  assert.equal(response.headers.get("access-control-allow-headers"), "authorization,content-type,x-flarepunk-contract");
});

test("an unlisted origin gets no CORS grant", async () => {
  const env = envWith(createRuntimeD1().db);
  const response = await worker.fetch(
    new Request(`${RUNTIME_URL}/v1/projects`, { method: "OPTIONS", headers: { origin: "https://evil.example.net" } }),
    env,
  );
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  assert.equal(response.headers.get("access-control-allow-credentials"), null);
});

test("health reports version, schema, installed and the update state without auth", async () => {
  const { db } = createRuntimeD1();
  const response = await worker.fetch(new Request(`${RUNTIME_URL}/health`), envWith(db));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-flarepunk-contract"), null);
  assert.deepEqual(await response.json(), {
    ok: true,
    version: "1.2.3",
    schema: MIGRATIONS.length,
    installed: false,
    // No RELEASES_ORIGIN and no update yet: the dashboard shows neither a banner nor a warning.
    update: null,
    update_failed: null,
    bookmark: null,
  });

  await db.prepare("INSERT INTO settings (key, value) VALUES ('installation_id', 'installation-1')").run();
  const installed = (await (await worker.fetch(new Request(`${RUNTIME_URL}/health`), envWith(db))).json()) as {
    installed: boolean;
  };
  assert.equal(installed.installed, true);
});

test("health migrates a database that has no schema yet", async () => {
  const { db } = createEmptyD1();
  const response = await worker.fetch(new Request(`${RUNTIME_URL}/health`), envWith(db));
  assert.equal(response.status, 200, "a fresh database is migrated, not an error");
  const body = (await response.json()) as { version: string; schema: number; installed: boolean };
  assert.equal(body.version, "1.2.3");
  assert.equal(body.schema, MIGRATIONS.length);
  assert.equal(body.installed, false);
});
