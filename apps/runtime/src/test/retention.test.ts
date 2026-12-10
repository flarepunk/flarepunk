// Retention: the daily cron deletes only what nothing needs any more, keeps the newest activity row so `seq` never
// restarts, and runs even when the grant refresh fails.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Env } from "../env.ts";
import worker from "../index.ts";
import { ACTIVITY_DAYS, purgeExpired } from "../retention.ts";
import { createFakeKv, createRuntimeD1, type FakeD1 } from "./fake-d1.ts";

const NOW = Date.parse("2026-06-01T03:17:00.000Z");
const OLD = new Date(NOW - (ACTIVITY_DAYS + 1) * 24 * 60 * 60 * 1000).toISOString();
const RECENT = new Date(NOW - 24 * 60 * 60 * 1000).toISOString();
const PAST = new Date(NOW - 60_000).toISOString();
const FUTURE = new Date(NOW + 60 * 60 * 1000).toISOString();

function setup(): { env: Env; sqlite: FakeD1["sqlite"] } {
  const { db, sqlite } = createRuntimeD1();
  return { env: { DB: db, CACHE: createFakeKv().kv } as Env, sqlite };
}

function count(sqlite: FakeD1["sqlite"], table: string): number {
  return Number(sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()!.count);
}

function seedExpired(sqlite: FakeD1["sqlite"]): void {
  const insertCode = sqlite.prepare(
    "INSERT INTO oauth_codes (code_hash, client_id, subject, redirect_uri, code_challenge, expires_at) VALUES (?, 'client-1', 'cf:user-1', 'http://localhost:5173/cb', 'challenge', ?)",
  );
  insertCode.run("code-expired", PAST);
  insertCode.run("code-live", FUTURE);
  const insertAccess = sqlite.prepare(
    "INSERT INTO access_tokens (token_hash, subject, expires_at, created_at) VALUES (?, 'cf:user-1', ?, ?)",
  );
  insertAccess.run("access-expired", PAST, OLD);
  insertAccess.run("access-live", FUTURE, RECENT);
  const insertRefresh = sqlite.prepare(
    "INSERT INTO refresh_tokens (token_hash, client_id, subject, expires_at) VALUES (?, 'client-1', 'cf:user-1', ?)",
  );
  insertRefresh.run("refresh-expired", PAST);
  insertRefresh.run("refresh-live", FUTURE);
  const insertLimit = sqlite.prepare("INSERT INTO rate_limits (key, count, reset_at) VALUES (?, 1, ?)");
  insertLimit.run("ip:register:203.0.113.1", NOW - 1000);
  insertLimit.run("ip:register:203.0.113.2", NOW + 30_000);
}

test("purgeExpired drops expired OAuth rows, tickets and counters and keeps the live ones", async () => {
  const { env, sqlite } = setup();
  seedExpired(sqlite);
  sqlite.prepare("INSERT INTO settings (key, value) VALUES ('ws_ticket', ?)").run(`deadbeef:${PAST}`);
  sqlite.prepare("INSERT INTO settings (key, value) VALUES ('reconnect_required', '1')").run();

  await purgeExpired(env.DB, NOW);

  assert.deepEqual(
    sqlite
      .prepare("SELECT code_hash FROM oauth_codes")
      .all()
      .map((row) => String((row as { code_hash: string }).code_hash)),
    ["code-live"],
  );
  assert.deepEqual(
    sqlite
      .prepare("SELECT token_hash FROM access_tokens")
      .all()
      .map((row) => String((row as { token_hash: string }).token_hash)),
    ["access-live"],
  );
  assert.deepEqual(
    sqlite
      .prepare("SELECT token_hash FROM refresh_tokens")
      .all()
      .map((row) => String((row as { token_hash: string }).token_hash)),
    ["refresh-live"],
  );
  assert.deepEqual(
    sqlite
      .prepare("SELECT key FROM rate_limits")
      .all()
      .map((row) => String((row as { key: string }).key)),
    ["ip:register:203.0.113.2"],
  );
  assert.equal(count(sqlite, "settings"), 1, "the expired ticket went, the other setting stayed");
});

test("a live WebSocket ticket survives", async () => {
  const { env, sqlite } = setup();
  sqlite.prepare("INSERT INTO settings (key, value) VALUES ('ws_ticket', ?)").run(`deadbeef:${FUTURE}`);
  await purgeExpired(env.DB, NOW);
  assert.equal(count(sqlite, "settings"), 1);
});

test("activity older than the window goes, but the newest row is always kept", async () => {
  const { env, sqlite } = setup();
  const insert = sqlite.prepare(
    "INSERT INTO activity (id, seq, project_id, actor_kind, actor_account_id, actor_client_id, actor_label, event, tool, summary, payload, created_at) VALUES (?, ?, NULL, 'user', NULL, NULL, NULL, 'ui.project.create', NULL, 'summary', NULL, ?)",
  );
  insert.run("activity-1", 1, OLD);
  insert.run("activity-2", 2, OLD);
  insert.run("activity-3", 3, RECENT);
  await purgeExpired(env.DB, NOW);
  assert.deepEqual(
    sqlite
      .prepare("SELECT seq FROM activity ORDER BY seq")
      .all()
      .map((row) => Number((row as { seq: number }).seq)),
    [3],
  );

  // Every row is older than the window: the newest still stays, so `seq` never restarts under the dashboard's cursor.
  sqlite.prepare("UPDATE activity SET created_at = ?").run(OLD);
  await purgeExpired(env.DB, NOW);
  assert.deepEqual(
    sqlite
      .prepare("SELECT seq FROM activity ORDER BY seq")
      .all()
      .map((row) => Number((row as { seq: number }).seq)),
    [3],
  );
});

test("the daily cron runs retention even when the grant refresh fails", async () => {
  const { env, sqlite } = setup();
  // The cron runs on the real clock, so this test seeds against it: one code already expired, one still valid.
  const insert = sqlite.prepare(
    "INSERT INTO oauth_codes (code_hash, client_id, subject, redirect_uri, code_challenge, expires_at) VALUES (?, 'client-1', 'cf:user-1', 'http://localhost:5173/cb', 'challenge', ?)",
  );
  insert.run("code-expired", new Date(Date.now() - 60_000).toISOString());
  insert.run("code-live", new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString());
  // No grant row: cloudflareAccessToken throws reconnect_required and its own try/catch swallows it.
  await worker.scheduled({} as ScheduledController, env, {} as ExecutionContext);
  assert.deepEqual(
    sqlite
      .prepare("SELECT code_hash FROM oauth_codes")
      .all()
      .map((row) => String((row as { code_hash: string }).code_hash)),
    ["code-live"],
    "retention still ran",
  );
});
