// Rate limits are rows in D1, not isolate memory: the 11th request inside a window is refused, the IP counter and the
// subject counter are separate, and a window that has passed starts over.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Env } from "../env.ts";
import worker from "../index.ts";
import { allow, RATE_LIMITS } from "../rate-limit.ts";
import { createFakeKv, createRuntimeD1, type FakeD1 } from "./fake-d1.ts";

const RUNTIME_URL = "https://flarepunk-runtime.example.workers.dev";

function setup(): { env: Env; sqlite: FakeD1["sqlite"] } {
  const { db, sqlite } = createRuntimeD1();
  return { env: { DB: db, CACHE: createFakeKv().kv } as Env, sqlite };
}

function request(ip: string): Request {
  return new Request(`${RUNTIME_URL}/oauth/register`, { headers: { "cf-connecting-ip": ip } });
}

test("the 11th request in a window is refused", async () => {
  const { env } = setup();
  for (let attempt = 1; attempt <= RATE_LIMITS.register.limit; attempt += 1) {
    assert.equal(await allow(env, "register", request("203.0.113.1")), true, `request ${attempt}`);
  }
  assert.equal(await allow(env, "register", request("203.0.113.1")), false, "the 11th request is over the limit");
  assert.equal(await allow(env, "register", request("203.0.113.2")), true, "another IP has its own window");
});

test("a passed window starts over", async () => {
  const { env, sqlite } = setup();
  for (let attempt = 0; attempt <= RATE_LIMITS.register.limit; attempt += 1) await allow(env, "register", request("203.0.113.1"));
  assert.equal(await allow(env, "register", request("203.0.113.1")), false);
  sqlite.prepare("UPDATE rate_limits SET reset_at = ?").run(Date.now() - 1);
  assert.equal(await allow(env, "register", request("203.0.113.1")), true);
  assert.equal(Number(sqlite.prepare("SELECT count FROM rate_limits").get()!.count), 1, "the counter restarted at 1");
});

test("the subject counter holds even when every request comes from a new IP", async () => {
  const { env } = setup();
  for (let attempt = 0; attempt < RATE_LIMITS.renew.limit; attempt += 1) {
    assert.equal(await allow(env, "renew", request(`198.51.100.${attempt}`), "cf:user-1"), true);
  }
  assert.equal(await allow(env, "renew", request("198.51.100.200"), "cf:user-1"), false, "the subject budget is spent");
  assert.equal(await allow(env, "renew", request("198.51.100.200"), "cf:user-2"), true, "another subject is unaffected");
});

test("the 11th dynamic registration answers 429 rate_limited", async () => {
  const { env } = setup();
  const body = JSON.stringify({ client_name: "Claude Code", redirect_uris: ["http://localhost:5173/callback"] });
  for (let attempt = 1; attempt <= RATE_LIMITS.register.limit; attempt += 1) {
    const response = await worker.fetch(
      new Request(`${RUNTIME_URL}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9" },
        body,
      }),
      env,
    );
    assert.equal(response.status, 200, `registration ${attempt}`);
  }
  const limited = await worker.fetch(
    new Request(`${RUNTIME_URL}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9" },
      body,
    }),
    env,
  );
  assert.equal(limited.status, 429);
  assert.deepEqual(await limited.json(), { error: "rate_limited" });
});
