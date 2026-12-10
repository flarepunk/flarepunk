// The "remember this device" flow, end to end, without a browser: Node has WebCrypto (so the key pair, the signature
// and the runtime's verification are all real) but no IndexedDB, so the store is an in-memory Map injected through
// `useDeviceStore` and the runtime is a fetch stub that verifies the signature the way apps/runtime/src/device.ts does.
import assert from "node:assert/strict";
import { test } from "node:test";
import { deviceSession, forgetDevice, registerDevice, useDeviceStore, type DeviceRecord } from "./device-key.ts";

const BACKEND = "https://flarepunk-runtime.example.workers.dev";
const BEARER = "runtime-bearer-1";

type Call = { url: string; body: Record<string, unknown>; authorization: string };

/** The store interface the flow needs, in memory: one record per backend origin. */
function memoryStore() {
  const records = new Map<string, DeviceRecord>();
  const store = {
    records,
    get: async (runtimeUrl: string) => records.get(runtimeUrl) ?? null,
    put: async (record: DeviceRecord) => void records.set(record.runtimeUrl, record),
    remove: async (runtimeUrl: string) => void records.delete(runtimeUrl),
  };
  return store;
}

function base64url(bytes: ArrayBuffer): string {
  let binary = "";
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function bytes(value: string): Uint8Array {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index);
  return out;
}

/**
 * A stand-in for the runtime's `/auth/device/*` routes. It verifies with WebCrypto over the domain-separated message, so
 * a signature the dashboard builds any other way fails here exactly as it would in the Worker.
 */
function fakeRuntime() {
  const devices = new Map<string, JsonWebKey>();
  const challenges = new Map<string, string>();
  const calls: Call[] = [];
  let issued = 0;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ url, body, authorization: new Headers(init?.headers).get("authorization") ?? "" });

    if (url === `${BACKEND}/auth/device/register`) {
      const publicJwk = body.publicJwk as JsonWebKey;
      if (!publicJwk || "d" in publicJwk) return Response.json({ error: "invalid_input" }, { status: 400 });
      const deviceId = `device-${devices.size + 1}`;
      devices.set(deviceId, publicJwk);
      return Response.json({ deviceId });
    }
    if (url === `${BACKEND}/auth/device/challenge`) {
      const deviceId = String(body.deviceId);
      if (!devices.has(deviceId)) return Response.json({ error: "unauthorized" }, { status: 401 });
      const challenge = `challenge-${deviceId}-${challenges.size + 1}`;
      challenges.set(deviceId, challenge);
      return Response.json({ challenge });
    }
    if (url === `${BACKEND}/auth/device/session`) {
      const deviceId = String(body.deviceId);
      const challenge = challenges.get(deviceId);
      challenges.delete(deviceId);
      const jwk = devices.get(deviceId);
      if (!jwk || challenge !== body.challenge) return Response.json({ error: "unauthorized" }, { status: 401 });
      const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
      const valid = await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        key,
        bytes(String(body.signature)),
        new TextEncoder().encode(`flarepunk-device:${challenge}`),
      );
      if (!valid) return Response.json({ error: "unauthorized" }, { status: 401 });
      issued += 1;
      return Response.json({
        token: `bearer-${issued}`,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        subject: "cf:1",
      });
    }
    if (url === `${BACKEND}/auth/device/revoke`) {
      devices.delete(String(body.deviceId));
      return Response.json({ ok: true });
    }
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
  return { fetchImpl, devices, challenges, calls };
}

/** Runs `body` with the fake runtime installed and the injected store cleaned up afterwards. */
async function withRuntime(
  run: (runtime: ReturnType<typeof fakeRuntime>, store: ReturnType<typeof memoryStore>) => Promise<void>,
): Promise<void> {
  const runtime = fakeRuntime();
  const store = memoryStore();
  const real = globalThis.fetch;
  globalThis.fetch = runtime.fetchImpl;
  useDeviceStore(store);
  try {
    await run(runtime, store);
  } finally {
    globalThis.fetch = real;
    useDeviceStore(null);
  }
}

test("a device is registered with its public key only, and a reload gets a bearer from it", async () => {
  await withRuntime(async (runtime, store) => {
    assert.equal(await registerDevice(`${BACKEND}/`, BEARER), true);

    const record = store.records.get(BACKEND);
    assert.ok(record, "the record is keyed by the backend origin");
    assert.equal(record.deviceId, "device-1");
    // The key the browser keeps is not exportable: no script can read it out.
    assert.equal(record.privateKey.extractable, false);
    await assert.rejects(() => crypto.subtle.exportKey("jwk", record.privateKey));

    // Registration sent the public half and the bearer, and nothing else.
    const registered = runtime.calls[0]!;
    assert.equal(registered.url, `${BACKEND}/auth/device/register`);
    assert.equal(registered.authorization, `Bearer ${BEARER}`);
    const sent = registered.body.publicJwk as JsonWebKey;
    assert.equal(sent.kty, "EC");
    assert.equal(sent.crv, "P-256");
    assert.equal(typeof sent.x, "string");
    assert.equal(typeof sent.y, "string");
    assert.equal("d" in sent, false, "the private key never leaves the browser");
    assert.deepEqual(Object.keys(sent).sort(), ["crv", "kty", "x", "y"]);

    // A reload: no bearer in memory, just the remembered key. Challenge, sign, session.
    const session = await deviceSession(BACKEND);
    assert.equal(session?.token, "bearer-1");
    assert.equal(session?.subject, "cf:1");
    assert.ok(Date.parse(session!.expiresAt) > Date.now());
    assert.deepEqual(
      runtime.calls.slice(1).map((call) => call.url),
      [`${BACKEND}/auth/device/challenge`, `${BACKEND}/auth/device/session`],
    );
    assert.equal(runtime.calls[1]!.authorization, "", "a device session carries no bearer");
    assert.equal(String(runtime.calls[2]!.body.signature).length > 0, true);
  });
});

test("a second sign-in replaces the record this browser already holds", async () => {
  await withRuntime(async (runtime, store) => {
    assert.equal(await registerDevice(BACKEND, BEARER), true);
    const first = store.records.get(BACKEND)!;
    assert.equal(first.deviceId, "device-1");
    // The first registration had nothing to replace.
    assert.equal("replaces" in runtime.calls[0]!.body, false);

    assert.equal(await registerDevice(BACKEND, BEARER), true);
    const second = store.records.get(BACKEND)!;
    assert.equal(second.deviceId, "device-2", "the store holds the new device id, same keyPath");
    assert.notEqual(second.privateKey, first.privateKey, "a fresh key pair, not the old one");
    assert.deepEqual(runtime.calls[1]!.body.replaces, "device-1", "the runtime is told which row this sign-in replaces");
    assert.equal(runtime.devices.has("device-1"), true, "the runtime, not the dashboard, decides whether to drop it");
  });
});

test("a device the runtime refuses is forgotten, so the next sign-in goes to Cloudflare", async () => {
  await withRuntime(async (runtime, store) => {
    await registerDevice(BACKEND, BEARER);
    // Revoked elsewhere, or expired: the runtime answers 401 and the local record can never work again.
    runtime.devices.clear();
    assert.equal(await deviceSession(BACKEND), null);
    assert.equal(store.records.size, 0);
  });
});

test("a network failure keeps the device: a transient error is not a revocation", async () => {
  await withRuntime(async (_runtime, store) => {
    await registerDevice(BACKEND, BEARER);
    globalThis.fetch = (async () => {
      throw new Error("offline");
    }) as typeof fetch;
    assert.equal(await deviceSession(BACKEND), null);
    assert.equal(store.records.size, 1);
  });
});

test("forgetDevice revokes on the runtime and drops the record", async () => {
  await withRuntime(async (runtime, store) => {
    await registerDevice(BACKEND, BEARER);
    await forgetDevice(BACKEND, BEARER);
    const revoke = runtime.calls.at(-1)!;
    assert.equal(revoke.url, `${BACKEND}/auth/device/revoke`);
    assert.equal(revoke.authorization, `Bearer ${BEARER}`);
    assert.deepEqual(revoke.body, { deviceId: "device-1" });
    assert.equal(store.records.size, 0);
    assert.equal(runtime.devices.size, 0);
  });
});

test("forgetDevice without a bearer still drops the record, and an unreachable runtime is not an error", async () => {
  await withRuntime(async (_runtime, store) => {
    await registerDevice(BACKEND, BEARER);
    const calls = _runtime.calls.length;
    await forgetDevice(BACKEND, null);
    assert.equal(store.records.size, 0);
    assert.equal(_runtime.calls.length, calls, "nothing to revoke with, so no request");

    await registerDevice(BACKEND, BEARER);
    globalThis.fetch = (async () => {
      throw new Error("offline");
    }) as typeof fetch;
    await forgetDevice(BACKEND, BEARER);
    assert.equal(store.records.size, 0, "logout is local even when the runtime cannot be reached");
  });
});

test("every failure is swallowed: signing in never breaks because the device could not be remembered", async () => {
  await withRuntime(async (runtime) => {
    // The runtime refuses to register (a rate limit, a schema problem): false, no throw.
    globalThis.fetch = (async () => Response.json({ error: "rate_limited" }, { status: 429 })) as typeof fetch;
    assert.equal(await registerDevice(BACKEND, BEARER), false);
    // No backend URL at all.
    assert.equal(await registerDevice("", BEARER), false);
    assert.equal(await registerDevice("not a url", BEARER), false);
    // No device remembered yet.
    assert.equal(await deviceSession(BACKEND), null);
    // Forgetting nothing is a no-op.
    await forgetDevice("", BEARER);
    await forgetDevice(BACKEND, BEARER);
    assert.equal(runtime.calls.length >= 0, true);
  });
});

test("without a store nothing is remembered and nothing throws", async () => {
  // No injected store and no IndexedDB in Node: the flow is off, not broken.
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return Response.json({ deviceId: "device-1" });
  }) as typeof fetch;
  useDeviceStore(null);
  try {
    assert.equal(await registerDevice(BACKEND, BEARER), false);
    assert.equal(await deviceSession(BACKEND), null);
    await forgetDevice(BACKEND, BEARER);
    assert.equal(calls, 0, "no request is made when the browser cannot keep a key");
  } finally {
    globalThis.fetch = real;
  }
});
