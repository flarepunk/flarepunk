// Remember this device: a browser keeps a non-extractable P-256 key pair and registers only the public half. These tests
// cover the whole exchange with a real generated key (WebCrypto verifies the signature the browser would produce), the
// ways it must fail, and the two things that end a device: revoke and an expired row.
import assert from "node:assert/strict";
import { test } from "node:test";
import { base64url, sha256 } from "../crypto.ts";
import { CHALLENGE_TTL_MS, DEVICE_TTL_MS, MAX_DEVICES } from "../device.ts";
import type { Env } from "../env.ts";
import worker from "../index.ts";
import { purgeExpired } from "../retention.ts";
import { createFakeKv, createRuntimeD1, type FakeD1 } from "./fake-d1.ts";

const RUNTIME_URL = "https://flarepunk-runtime.example.workers.dev";
const ORIGIN = "https://app.example.com";
const BEARER = "runtime-bearer-1";
const SUBJECT = "cf:user-1";

type Setup = { env: Env; sqlite: FakeD1["sqlite"] };

async function setup(options: { reconnectRequired?: boolean } = {}): Promise<Setup> {
  const { db, sqlite } = createRuntimeD1();
  sqlite.prepare("INSERT INTO members (subject, role, created_at) VALUES (?, 'owner', ?)").run(SUBJECT, new Date().toISOString());
  sqlite
    .prepare("INSERT INTO access_tokens (token_hash, subject, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .run(await sha256(BEARER), SUBJECT, new Date(Date.now() + 3_600_000).toISOString(), new Date().toISOString());
  if (options.reconnectRequired) sqlite.prepare("INSERT INTO settings (key, value) VALUES ('reconnect_required', '1')").run();
  return { env: { DB: db, CACHE: createFakeKv().kv, DASHBOARD_ORIGINS: ORIGIN } as Env, sqlite };
}

/** A real P-256 key pair: the private half signs, and only the public half is ever sent. */
async function keyPair(): Promise<{ privateKey: CryptoKey; publicJwk: JsonWebKey }> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return { privateKey: pair.privateKey, publicJwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y } };
}

/** What the dashboard's device-key.ts signs: the raw r||s form WebCrypto produces, base64url, over the device message. */
async function sign(privateKey: CryptoKey, challenge: string): Promise<string> {
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    new TextEncoder().encode(`flarepunk-device:${challenge}`),
  );
  return base64url(new Uint8Array(signature));
}

function post(path: string, body: unknown, bearer?: string | null): Request {
  const headers: Record<string, string> = { "content-type": "application/json", origin: ORIGIN };
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  return new Request(`${RUNTIME_URL}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
}

async function register(env: Env, publicJwk: JsonWebKey, bearer: string | null = BEARER): Promise<Response> {
  return worker.fetch(post("/auth/device/register", { publicJwk }, bearer), env);
}

async function registerDevice(env: Env, publicJwk: JsonWebKey): Promise<string> {
  const response = await register(env, publicJwk);
  assert.equal(response.status, 200);
  return ((await response.json()) as { deviceId: string }).deviceId;
}

/** Register with the `replaces` field the dashboard sends when this browser already holds a device id. */
async function registerReplacing(env: Env, publicJwk: JsonWebKey, replaces: string): Promise<string> {
  const response = await worker.fetch(post("/auth/device/register", { publicJwk, replaces }, BEARER), env);
  assert.equal(response.status, 200);
  return ((await response.json()) as { deviceId: string }).deviceId;
}

async function challenge(env: Env, deviceId: string): Promise<string> {
  const response = await worker.fetch(post("/auth/device/challenge", { deviceId }), env);
  assert.equal(response.status, 200);
  return ((await response.json()) as { challenge: string }).challenge;
}

/** A registered device with a challenge in hand: the state every session test starts from. */
async function readyDevice(env: Env): Promise<{ deviceId: string; privateKey: CryptoKey; challenge: string }> {
  const { privateKey, publicJwk } = await keyPair();
  const deviceId = await registerDevice(env, publicJwk);
  return { deviceId, privateKey, challenge: await challenge(env, deviceId) };
}

test("register needs a runtime bearer and refuses anything but a public P-256 key", async () => {
  const { env } = await setup();
  const { publicJwk } = await keyPair();

  const anonymous = await register(env, publicJwk, null);
  assert.equal(anonymous.status, 401);
  assert.deepEqual(await anonymous.json(), { error: "unauthorized" });

  const expiredBearer = await register(env, publicJwk, "not-a-bearer");
  assert.equal(expiredBearer.status, 401);

  for (const bad of [
    { kty: "RSA", crv: "P-256", x: "a", y: "b" },
    { kty: "EC", crv: "P-384", x: "a", y: "b" },
    { kty: "EC", crv: "P-256", x: "", y: "b" },
    { kty: "EC", crv: "P-256", x: "a" },
    // A private key is never stored: this table must not become a place a secret can land.
    { ...publicJwk, d: "private-scalar" },
    "not-a-jwk",
  ]) {
    const response = await register(env, bad as JsonWebKey);
    assert.equal(response.status, 400, JSON.stringify(bad));
    assert.deepEqual(await response.json(), { error: "invalid_input" });
  }
});

test("a registered device signs a challenge and gets a fresh runtime bearer", async () => {
  const { env, sqlite } = await setup();
  const { privateKey, publicJwk } = await keyPair();
  const deviceId = await registerDevice(env, publicJwk);
  assert.equal(typeof deviceId, "string");

  const stored = sqlite.prepare("SELECT subject, public_jwk FROM device_keys WHERE id = ?").get(deviceId) as {
    subject: string;
    public_jwk: string;
  };
  assert.equal(stored.subject, SUBJECT);
  assert.equal(JSON.parse(stored.public_jwk).d, undefined, "only the public half is stored");

  const challengeValue = await challenge(env, deviceId);
  // The outstanding challenge is one settings row: the hash the browser must prove it holds, and a one-minute deadline.
  const outstanding = String(
    (sqlite.prepare("SELECT value FROM settings WHERE key = ?").get(`device_challenge:${deviceId}`) as { value: string }).value,
  );
  const [hash, expiresAt] = [outstanding.slice(0, outstanding.indexOf(":")), outstanding.slice(outstanding.indexOf(":") + 1)];
  assert.equal(hash, await sha256(challengeValue));
  assert.ok(Date.parse(expiresAt) - Date.now() <= CHALLENGE_TTL_MS, "a minute to sign");
  const response = await worker.fetch(
    post("/auth/device/session", { deviceId, challenge: challengeValue, signature: await sign(privateKey, challengeValue) }),
    env,
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), ORIGIN);
  const body = (await response.json()) as { token: string; expiresAt: string; subject: string };
  assert.equal(body.subject, SUBJECT);
  assert.notEqual(body.token, BEARER);
  assert.ok(Date.parse(body.expiresAt) > Date.now(), "a one-hour bearer");

  // The bearer it returned really works, and the device slid another 30 days out.
  const status = await worker.fetch(
    new Request(`${RUNTIME_URL}/connect/status`, { headers: { authorization: `Bearer ${body.token}` } }),
    env,
  );
  assert.notEqual(status.status, 401);
  const row = sqlite.prepare("SELECT last_used_at, expires_at FROM device_keys WHERE id = ?").get(deviceId) as {
    last_used_at: string;
    expires_at: string;
  };
  assert.ok(Date.parse(row.expires_at) - Date.parse(row.last_used_at) >= DEVICE_TTL_MS, "the expiry slid with the use");
  assert.ok(Date.parse(row.last_used_at) > 0);

  // The challenge is spent, so it is not left behind.
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS count FROM settings WHERE key = ?").get(`device_challenge:${deviceId}`)!.count,
    0,
  );
});

test("signing in again replaces this browser's earlier device, challenge and all", async () => {
  const { env, sqlite } = await setup();
  const { publicJwk } = await keyPair();
  const first = await registerDevice(env, publicJwk);
  await challenge(env, first);
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS count FROM settings WHERE key = ?").get(`device_challenge:${first}`)!.count,
    1,
    "the first device had a challenge in flight",
  );

  const second = await registerReplacing(env, publicJwk, first);
  assert.notEqual(second, first);
  assert.deepEqual(
    sqlite
      .prepare("SELECT id FROM device_keys")
      .all()
      .map((row) => String((row as { id: string }).id)),
    [second],
    "only the row registered just now is left",
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS count FROM settings WHERE key = ?").get(`device_challenge:${first}`)!.count,
    0,
    "the replaced device's outstanding challenge goes with it",
  );
});

test("replaces never reaches another subject's device", async () => {
  const { env, sqlite } = await setup();
  const { publicJwk } = await keyPair();
  // Somebody else's browser, registered under a second member of the same runtime.
  const stranger = "stranger-device";
  sqlite.prepare("INSERT INTO members (subject, role, created_at) VALUES ('cf:user-2', 'owner', ?)").run(new Date().toISOString());
  sqlite
    .prepare("INSERT INTO device_keys (id, subject, public_jwk, created_at, last_used_at, expires_at) VALUES (?, 'cf:user-2', ?, ?, ?, ?)")
    .run(stranger, JSON.stringify(publicJwk), new Date().toISOString(), new Date().toISOString(), new Date(Date.now() + DEVICE_TTL_MS).toISOString());

  const mine = await registerReplacing(env, publicJwk, stranger);
  const survivors = sqlite
    .prepare("SELECT id, subject FROM device_keys ORDER BY subject")
    .all()
    .map((row) => [String((row as { id: string }).id), String((row as { subject: string }).subject)]);
  assert.deepEqual(survivors, [[mine, SUBJECT], [stranger, "cf:user-2"]], "the other subject's device survived");

  // An empty `replaces`, or one naming the row just created, is ignored rather than an error.
  assert.equal(typeof (await registerReplacing(env, publicJwk, "")), "string");
  const selfReplacing = await registerReplacing(env, publicJwk, mine);
  assert.notEqual(selfReplacing, mine);
});

test("a wrong signature is refused and still spends the challenge", async () => {
  const { env, sqlite } = await setup();
  const { deviceId, challenge: challengeValue } = await readyDevice(env);
  const stranger = await keyPair();

  const response = await worker.fetch(
    post("/auth/device/session", {
      deviceId,
      challenge: challengeValue,
      signature: await sign(stranger.privateKey, challengeValue),
    }),
    env,
  );
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "unauthorized" });
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM access_tokens").get()!.count, 1, "no bearer was issued");

  // The challenge is single use whatever the outcome.
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS count FROM settings WHERE key = ?").get(`device_challenge:${deviceId}`)!.count,
    0,
  );
});

test("a challenge cannot be replayed", async () => {
  const { env } = await setup();
  const { deviceId, privateKey, challenge: challengeValue } = await readyDevice(env);
  const signature = await sign(privateKey, challengeValue);

  const first = await worker.fetch(post("/auth/device/session", { deviceId, challenge: challengeValue, signature }), env);
  assert.equal(first.status, 200);
  const replay = await worker.fetch(post("/auth/device/session", { deviceId, challenge: challengeValue, signature }), env);
  assert.equal(replay.status, 401);
  assert.deepEqual(await replay.json(), { error: "unauthorized" });
});

test("a signature over a different message, or for another challenge, is refused", async () => {
  const { env } = await setup();
  const { deviceId, privateKey, challenge: challengeValue } = await readyDevice(env);

  // Signed over the bare challenge instead of the domain-separated device message.
  const wrongMessage = base64url(
    new Uint8Array(
      await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, new TextEncoder().encode(challengeValue)),
    ),
  );
  const response = await worker.fetch(
    post("/auth/device/session", { deviceId, challenge: challengeValue, signature: wrongMessage }),
    env,
  );
  assert.equal(response.status, 401);

  // A challenge that was never issued for this device.
  const unknown = await worker.fetch(
    post("/auth/device/session", { deviceId, challenge: "never-issued", signature: await sign(privateKey, "never-issued") }),
    env,
  );
  assert.equal(unknown.status, 401);
});

test("an expired device gets no challenge and no session", async () => {
  const { env, sqlite } = await setup();
  const { deviceId, privateKey, challenge: challengeValue } = await readyDevice(env);
  const expired = new Date(Date.now() - 60_000).toISOString();
  sqlite.prepare("UPDATE device_keys SET expires_at = ? WHERE id = ?").run(expired, deviceId);

  const asked = await worker.fetch(post("/auth/device/challenge", { deviceId }), env);
  assert.equal(asked.status, 401);
  assert.deepEqual(await asked.json(), { error: "unauthorized" });

  // Even a challenge issued before the expiry cannot be used afterwards.
  const response = await worker.fetch(
    post("/auth/device/session", { deviceId, challenge: challengeValue, signature: await sign(privateKey, challengeValue) }),
    env,
  );
  assert.equal(response.status, 401);
});

test("an unknown device is a 401, not a 404: there is nothing to enumerate", async () => {
  const { env } = await setup();
  for (const path of ["/auth/device/challenge", "/auth/device/session"]) {
    const response = await worker.fetch(post(path, { deviceId: "nope", challenge: "c", signature: "s" }), env);
    assert.equal(response.status, 401, path);
    assert.deepEqual(await response.json(), { error: "unauthorized" }, path);
  }
});

test("revoke drops the device and the bearer that asked", async () => {
  const { env, sqlite } = await setup();
  const { publicJwk } = await keyPair();
  const deviceId = await registerDevice(env, publicJwk);

  const response = await worker.fetch(post("/auth/device/revoke", { deviceId }, BEARER), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM device_keys").get()!.count, 0, "the device is gone");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM access_tokens").get()!.count, 0, "the bearer is gone");

  const after = await worker.fetch(post("/auth/device/challenge", { deviceId }), env);
  assert.equal(after.status, 401);
});

test("revoke needs a bearer and only touches its own subject's device", async () => {
  const { env, sqlite } = await setup();
  const { publicJwk } = await keyPair();
  const deviceId = await registerDevice(env, publicJwk);

  const anonymous = await worker.fetch(post("/auth/device/revoke", { deviceId }), env);
  assert.equal(anonymous.status, 401);

  // Another member's bearer cannot delete this device.
  const other = "other-bearer";
  sqlite.prepare("INSERT INTO members (subject, role, created_at) VALUES ('cf:user-2', 'owner', ?)").run(new Date().toISOString());
  sqlite
    .prepare("INSERT INTO access_tokens (token_hash, subject, expires_at, created_at) VALUES (?, 'cf:user-2', ?, ?)")
    .run(await sha256(other), new Date(Date.now() + 3_600_000).toISOString(), new Date().toISOString());
  const foreign = await worker.fetch(post("/auth/device/revoke", { deviceId }, other), env);
  assert.equal(foreign.status, 200);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM device_keys").get()!.count, 1, "the device survived");
});

test("reconnect_required blocks a device session: a remembered key cannot stand in for the grant", async () => {
  const { env } = await setup({ reconnectRequired: true });
  const { deviceId, privateKey, challenge: challengeValue } = await readyDevice(env);

  const response = await worker.fetch(
    post("/auth/device/session", { deviceId, challenge: challengeValue, signature: await sign(privateKey, challengeValue) }),
    env,
  );
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "reconnect_required" });
});

test("a device whose member was removed gets nothing", async () => {
  const { env, sqlite } = await setup();
  const { deviceId, privateKey, challenge: challengeValue } = await readyDevice(env);
  sqlite.prepare("DELETE FROM members").run();

  const response = await worker.fetch(
    post("/auth/device/session", { deviceId, challenge: challengeValue, signature: await sign(privateKey, challengeValue) }),
    env,
  );
  assert.equal(response.status, 401);
});

test("a subject keeps at most MAX_DEVICES, oldest dropped first", async () => {
  const { env, sqlite } = await setup();
  const { publicJwk } = await keyPair();
  const ids: string[] = [];
  for (let index = 0; index <= MAX_DEVICES; index += 1) {
    ids.push(await registerDevice(env, publicJwk));
    // The per-IP device budget is 10 a minute, so this test spends its own counters rather than fighting the limit.
    sqlite.prepare("DELETE FROM rate_limits").run();
  }
  const kept = sqlite
    .prepare("SELECT id FROM device_keys ORDER BY created_at, rowid")
    .all()
    .map((row) => String((row as { id: string }).id));
  assert.equal(kept.length, MAX_DEVICES);
  assert.equal(kept.includes(ids[0]!), false, "the oldest registration was dropped");
  assert.equal(kept.includes(ids.at(-1)!), true, "the newest registration stayed");
});

test("a challenge expires after a minute", async () => {
  const { env, sqlite } = await setup();
  const { deviceId, privateKey, challenge: challengeValue } = await readyDevice(env);
  // The stored challenge is `<sha256 hex>:<expires at ISO>`; age it past its minute, keeping the hash the browser holds.
  const expiredAt = new Date(Date.now() - 1_000).toISOString();
  assert.ok(Date.parse(expiredAt) < Date.now());
  sqlite
    .prepare("UPDATE settings SET value = ? WHERE key = ?")
    .run(`${await sha256(challengeValue)}:${expiredAt}`, `device_challenge:${deviceId}`);

  const response = await worker.fetch(
    post("/auth/device/session", { deviceId, challenge: challengeValue, signature: await sign(privateKey, challengeValue) }),
    env,
  );
  assert.equal(response.status, 401);
});

test("the daily purge drops expired devices and stale challenges and keeps live ones", async () => {
  const { env, sqlite } = await setup();
  const { publicJwk } = await keyPair();
  const live = await registerDevice(env, publicJwk);
  const dead = await registerDevice(env, publicJwk);
  await challenge(env, live);
  await challenge(env, dead);
  const past = new Date(Date.now() - 60_000).toISOString();
  sqlite.prepare("UPDATE device_keys SET expires_at = ? WHERE id = ?").run(past, dead);
  sqlite
    .prepare("UPDATE settings SET value = ? WHERE key = ?")
    .run(`${await sha256("stale")}:${past}`, `device_challenge:${dead}`);

  await purgeExpired(env.DB);

  assert.deepEqual(
    sqlite
      .prepare("SELECT id FROM device_keys")
      .all()
      .map((row) => String((row as { id: string }).id)),
    [live],
  );
  assert.deepEqual(
    sqlite
      .prepare("SELECT key FROM settings WHERE key LIKE 'device_challenge:%'")
      .all()
      .map((row) => String((row as { key: string }).key)),
    [`device_challenge:${live}`],
    "the live device's outstanding challenge stays",
  );
});

test("the device routes are POST only and rate limited", async () => {
  const { env } = await setup();
  const read = await worker.fetch(new Request(`${RUNTIME_URL}/auth/device/challenge`), env);
  assert.equal(read.status, 404);

  // Ten a minute per IP: the eleventh challenge in the window is refused.
  const { publicJwk } = await keyPair();
  const deviceId = await registerDevice(env, publicJwk);
  for (let attempt = 1; attempt <= 9; attempt += 1) await challenge(env, deviceId);
  const over = await worker.fetch(post("/auth/device/challenge", { deviceId }), env);
  assert.equal(over.status, 429);
  assert.deepEqual(await over.json(), { error: "rate_limited" });
});
