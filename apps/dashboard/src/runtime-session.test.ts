import assert from "node:assert/strict";
import { test } from "node:test";
import { useDeviceStore, type DeviceRecord } from "./device-key.ts";
import {
  authorizeUrl,
  base64Url,
  codeChallenge,
  consumePendingSignIn,
  createState,
  createVerifier,
  exchangeOnRuntime,
  normalizeRuntimeUrl,
  readRuntimeUrl,
  rememberReturnTo,
  runtimeBearer,
  runtimeSession,
  savePendingSignIn,
  saveRuntimeUrl,
  setRuntimeSession,
} from "./runtime-session.ts";

const BACKEND = "https://flarepunk-runtime.example.workers.dev";

function memoryStore(): Storage {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  } as unknown as Storage;
}

function useStorage(): { session: Storage; local: Storage } {
  const session = memoryStore();
  const local = memoryStore();
  (globalThis as unknown as { sessionStorage: Storage }).sessionStorage = session;
  (globalThis as unknown as { localStorage: Storage }).localStorage = local;
  return { session, local };
}

test("the S256 challenge matches the RFC 7636 vector", async () => {
  assert.equal(await codeChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
});

test("a verifier and a state are base64url without padding", () => {
  assert.match(createVerifier(), /^[A-Za-z0-9_-]{43}$/);
  assert.match(createState(), /^[A-Za-z0-9_-]{22}$/);
  assert.equal(createVerifier(new Uint8Array(32).fill(0)).length, 43);
  assert.equal(base64Url(new Uint8Array([251, 255])), "-_8");
});

test("the authorize URL carries the challenge and state, never the verifier", async () => {
  const url = new URL(
    authorizeUrl({
      clientId: "client-1",
      redirectUri: "https://app.example/callback",
      scopes: "d1.read d1.write",
      state: "state-1",
      challenge: "challenge-1",
    }),
  );
  assert.equal(url.origin + url.pathname, "https://dash.cloudflare.com/oauth2/auth");
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("client_id"), "client-1");
  assert.equal(url.searchParams.get("redirect_uri"), "https://app.example/callback");
  assert.equal(url.searchParams.get("scope"), "d1.read d1.write");
  assert.equal(url.searchParams.get("state"), "state-1");
  assert.equal(url.searchParams.get("code_challenge"), "challenge-1");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.toString().includes("verifier"), false);
});

test("only the verifier and state are stored, under fp-oauth-pending", () => {
  const { session } = useStorage();
  savePendingSignIn({ verifier: "v1", state: "s1" });
  assert.deepEqual(JSON.parse(session.getItem("fp-oauth-pending") ?? "null"), { verifier: "v1", state: "s1" });
});

test("the pending sign-in is consumed once and a wrong state is rejected", () => {
  const { session } = useStorage();
  savePendingSignIn({ verifier: "verifier-1", state: "state-1" });
  assert.throws(() => consumePendingSignIn("other"), /invalid_state/);
  // Cleared on the failure too, so a replayed callback finds nothing.
  assert.equal(session.getItem("fp-oauth-pending"), null);
  assert.throws(() => consumePendingSignIn("state-1"), /invalid_state/);

  savePendingSignIn({ verifier: "verifier-2", state: "state-2" });
  assert.deepEqual(consumePendingSignIn("state-2"), { verifier: "verifier-2", returnTo: "" });
  assert.equal(session.getItem("fp-oauth-pending"), null);
});

test("a screen that asks for the return trip gets it back after sign-in", () => {
  const { session } = useStorage();
  rememberReturnTo("/oauth/consent?client_id=client-1&state=state-1");
  assert.deepEqual(JSON.parse(session.getItem("fp-oauth-pending") ?? "null"), {
    verifier: "",
    state: "",
    returnTo: "/oauth/consent?client_id=client-1&state=state-1",
  });

  // Beginning the sign-in keeps the return path and adds the verifier and state.
  savePendingSignIn({ verifier: "verifier-1", state: "state-1", returnTo: "/oauth/consent?client_id=client-1&state=state-1" });
  assert.deepEqual(consumePendingSignIn("state-1"), {
    verifier: "verifier-1",
    returnTo: "/oauth/consent?client_id=client-1&state=state-1",
  });
});

test("a return path that leaves the dashboard is dropped", () => {
  const { session } = useStorage();
  rememberReturnTo("https://elsewhere.example/steal");
  rememberReturnTo("//elsewhere.example/steal");
  assert.equal(session.getItem("fp-oauth-pending"), null);
  savePendingSignIn({ verifier: "verifier-1", state: "state-1", returnTo: "https://elsewhere.example/steal" });
  assert.deepEqual(consumePendingSignIn("state-1"), { verifier: "verifier-1", returnTo: "" });
});

test("a missing state parameter is rejected and clears the pending sign-in", () => {
  const { session } = useStorage();
  savePendingSignIn({ verifier: "verifier-3", state: "state-3" });
  assert.throws(() => consumePendingSignIn(null), /invalid_state/);
  assert.equal(session.getItem("fp-oauth-pending"), null);
});

test("the backend URL is the only thing kept in localStorage", () => {
  const { local } = useStorage();
  assert.equal(readRuntimeUrl(), "");
  assert.equal(saveRuntimeUrl(`${BACKEND}/`), BACKEND);
  assert.equal(local.getItem("fp-runtime-url"), BACKEND);
  assert.equal(readRuntimeUrl(), BACKEND);
  assert.throws(() => saveRuntimeUrl("javascript:alert(1)"), /runtime_url_invalid/);
  assert.equal(local.getItem("fp-runtime-url"), BACKEND);
});

test("only https and localhost backends are accepted", () => {
  assert.equal(normalizeRuntimeUrl("https://flarepunk-runtime.example.workers.dev"), BACKEND);
  assert.equal(normalizeRuntimeUrl("http://localhost:8787/"), "http://localhost:8787");
  assert.equal(normalizeRuntimeUrl("http://127.0.0.1:8787"), "http://127.0.0.1:8787");
  assert.equal(normalizeRuntimeUrl("http://flarepunk-runtime.example.workers.dev"), "");
  assert.equal(normalizeRuntimeUrl("not a url"), "");
  assert.equal(normalizeRuntimeUrl(""), "");
});

test("the returning sign-in posts the code to the runtime and keeps the bearer in memory", async () => {
  const calls: { url: string; body: string }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), body: String(init?.body ?? "") });
    return Response.json({ token: "bearer-1", expiresAt: "2026-01-01T00:00:00.000Z", subject: "cf:1" });
  }) as typeof fetch;

  const session = await exchangeOnRuntime(`${BACKEND}/`, {
    code: "the-code",
    codeVerifier: "the-verifier",
    redirectUri: "https://app.example/callback",
  });
  assert.equal(session.token, "bearer-1");
  assert.equal(runtimeSession()?.subject, "cf:1");
  assert.equal(calls[0].url, `${BACKEND}/auth/exchange`);
  assert.equal(new URL(calls[0].url).search, "");
  assert.deepEqual(JSON.parse(calls[0].body), {
    code: "the-code",
    codeVerifier: "the-verifier",
    redirectUri: "https://app.example/callback",
  });
});

test("the runtime bearer is renewed silently, one renewal at a time", async () => {
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return Response.json({ token: "fresh", expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
  }) as typeof fetch;

  setRuntimeSession({ token: "old", expiresAt: new Date(Date.now() - 1_000).toISOString(), subject: "cf:1" });
  const [first, second] = await Promise.all([runtimeBearer(BACKEND), runtimeBearer(BACKEND)]);
  assert.equal(first, "fresh");
  assert.equal(second, "fresh");
  assert.deepEqual(calls, [`${BACKEND}/auth/renew`]);
  assert.equal(runtimeSession()?.token, "fresh");

  // A live bearer is reused without another call.
  assert.equal(await runtimeBearer(BACKEND), "fresh");
  assert.equal(calls.length, 1);
});

test("a rejected renewal clears the bearer and asks for a new sign-in", async () => {
  globalThis.fetch = (async () => Response.json({ error: "reconnect_required" }, { status: 401 })) as typeof fetch;
  setRuntimeSession({ token: "old", expiresAt: new Date(Date.now() - 1_000).toISOString() });
  await assert.rejects(() => runtimeBearer(BACKEND), /reconnect_required/);
  assert.equal(runtimeSession(), null);
});

test("there is no bearer to renew before a sign-in", async () => {
  setRuntimeSession(null);
  await assert.rejects(() => runtimeBearer(BACKEND), /reconnect_required/);
});

/** The in-memory stand-in for IndexedDB (device-key.ts): Node has no store of its own. */
function deviceStore() {
  const records = new Map<string, DeviceRecord>();
  return {
    records,
    get: async (runtimeUrl: string) => records.get(runtimeUrl) ?? null,
    put: async (record: DeviceRecord) => void records.set(record.runtimeUrl, record),
    remove: async (runtimeUrl: string) => void records.delete(runtimeUrl),
  };
}

test("a tab with no session restores one from the remembered device", async () => {
  const store = deviceStore();
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  await store.put({ runtimeUrl: BACKEND, deviceId: "device-1", privateKey: pair.privateKey });
  useDeviceStore(store);
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url === `${BACKEND}/auth/device/challenge`) return Response.json({ challenge: "challenge-1" });
    return Response.json({ token: "restored", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), subject: "cf:1" });
  }) as typeof fetch;
  setRuntimeSession(null);
  try {
    // A reload: no bearer in memory, so the device signs a challenge. Parallel callers share the one renewal, and with
    // it the one challenge.
    const [first, second] = await Promise.all([runtimeBearer(BACKEND), runtimeBearer(BACKEND)]);
    assert.equal(first, "restored");
    assert.equal(second, "restored");
    assert.deepEqual(calls, [`${BACKEND}/auth/device/challenge`, `${BACKEND}/auth/device/session`]);
    assert.equal(runtimeSession()?.token, "restored");
    assert.equal(runtimeSession()?.subject, "cf:1");

    // The bearer is in memory now: no further round trip until it is close to expiring.
    assert.equal(await runtimeBearer(BACKEND), "restored");
    assert.equal(calls.length, 2);
  } finally {
    useDeviceStore(null);
  }
});

test("a tab with no session and no remembered device asks for a sign-in", async () => {
  useDeviceStore(deviceStore());
  setRuntimeSession(null);
  try {
    await assert.rejects(() => runtimeBearer(BACKEND), /reconnect_required/);
    assert.equal(runtimeSession(), null);
  } finally {
    useDeviceStore(null);
  }
});
