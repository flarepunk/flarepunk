/**
 * Remember this device: a non-extractable ECDSA P-256 key pair, one record per backend origin, so a reload or a new tab
 * gets a fresh runtime bearer without a Cloudflare round trip.
 *
 * The pair is generated with `extractable: false` and only the PUBLIC half is exported and sent to the runtime
 * (`POST /auth/device/register`, apps/runtime/src/device.ts). The private key stays a CryptoKey the browser will not
 * export, so no script, extension or devtools export can read it out — and the record it lives in holds no bearer and no
 * long-lived secret, only the device id the runtime handed back.
 *
 * Storage (scripts/boundary-rules.mjs): this is the only dashboard module allowed to name IndexedDB. The bearer itself
 * still lives in memory only (runtime-session.ts); nothing here touches localStorage, sessionStorage or a cookie.
 *
 * Every failure is swallowed. IndexedDB is missing in some private modes and embedded webviews, and remembering the
 * device is an optimisation: a browser that cannot keep a key simply signs in through Cloudflare next time.
 */
import type { RuntimeSession } from "./runtime-session.ts";

/** One database for the dashboard, one store in it, keyed by the backend origin. */
const DATABASE = "flarepunk";
const STORE = "device";
const VERSION = 1;

const REGISTER_PATH = "/auth/device/register";
const CHALLENGE_PATH = "/auth/device/challenge";
const SESSION_PATH = "/auth/device/session";
const REVOKE_PATH = "/auth/device/revoke";

/** What the runtime signs for (apps/runtime/src/device.ts): the same prefix, so a signature is not reusable elsewhere. */
const DEVICE_PREFIX = "flarepunk-device:";

export type DeviceRecord = { runtimeUrl: string; deviceId: string; privateKey: CryptoKey };

/**
 * The tiny slice of storage the flow needs. Node has no IndexedDB, so the challenge/sign/verify round trip is tested
 * against an in-memory Map through `useDeviceStore`.
 */
export type DeviceStore = {
  get(runtimeUrl: string): Promise<DeviceRecord | null>;
  put(record: DeviceRecord): Promise<void>;
  remove(runtimeUrl: string): Promise<void>;
};

/** The IndexedDB-backed store: `flarepunk/device`, one record per backend origin (keyPath `runtimeUrl`). */
function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "runtimeUrl" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("indexeddb_unavailable"));
  });
}

/** One request in its own transaction; the promise settles when the transaction does, never before it committed. */
async function withStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest): Promise<T | null> {
  const db = await openDatabase();
  return await new Promise<T | null>((resolve, reject) => {
    const transaction = db.transaction(STORE, mode);
    const request = run(transaction.objectStore(STORE));
    let value: T | null = null;
    request.onsuccess = () => {
      value = (request.result ?? null) as T | null;
    };
    transaction.oncomplete = () => {
      db.close();
      resolve(value);
    };
    transaction.onerror = () => {
      db.close();
      reject(transaction.error ?? new Error("indexeddb_failed"));
    };
    transaction.onabort = () => {
      db.close();
      reject(transaction.error ?? new Error("indexeddb_aborted"));
    };
  });
}

const indexedDbStore: DeviceStore = {
  get: (runtimeUrl) => withStore<DeviceRecord>("readonly", (store) => store.get(runtimeUrl)),
  put: async (record) => {
    await withStore("readwrite", (store) => store.put(record));
  },
  remove: async (runtimeUrl) => {
    await withStore("readwrite", (store) => store.delete(runtimeUrl));
  },
};

let injected: DeviceStore | null = null;

/** Tests only: Node has no IndexedDB, so the flow runs against an in-memory store instead. */
export function useDeviceStore(store: DeviceStore | null): void {
  injected = store;
}

/** The store to use, or null when this browser cannot keep a key at all (private mode, an old webview, Node). */
function deviceStore(): DeviceStore | null {
  if (injected) return injected;
  if (typeof indexedDB === "undefined") return null;
  if (!hasWebCrypto()) return null;
  return indexedDbStore;
}

function hasWebCrypto(): boolean {
  return typeof crypto !== "undefined" && typeof crypto.subtle !== "undefined";
}

function backendUrl(runtimeUrl: string): string {
  return runtimeUrl.trim().replace(/\/+$/, "");
}

function toBase64url(bytes: ArrayBuffer): string {
  let binary = "";
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function post(url: string, body: unknown, bearer?: string | null): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  // No cookie ever rides along: the runtime authenticates with the bearer or the device signature, nothing else.
  return fetch(url, { method: "POST", credentials: "omit", headers, body: JSON.stringify(body) });
}

/**
 * Generates this browser's device key pair and registers the public half with the runtime, which answers with the device
 * id kept next to the key. The record this browser already holds for the backend is named in `replaces`, so signing in
 * again replaces it rather than leaving it to expire. Returns true when the device is remembered. Never throws: a browser
 * that cannot keep a key just signs in normally next time.
 */
export async function registerDevice(runtimeUrl: string, bearer: string): Promise<boolean> {
  const target = backendUrl(runtimeUrl);
  const store = deviceStore();
  if (!target || !bearer || !store) return false;
  try {
    // A sign-in on this browser replaces the record it already holds, so the runtime drops that row instead of keeping
    // it until its 30 days are up. A read that fails is not fatal: the register below still runs, just without it.
    const existing = await store.get(target).catch(() => null);
    // `extractable: false`: the private key cannot be exported, so it cannot be copied out of the browser.
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
    const response = await post(
      `${target}${REGISTER_PATH}`,
      {
        publicJwk: { kty: publicJwk.kty, crv: publicJwk.crv, x: publicJwk.x, y: publicJwk.y },
        ...(existing?.deviceId ? { replaces: existing.deviceId } : {}),
      },
      bearer,
    );
    const data = (await response.json().catch(() => ({}))) as { deviceId?: unknown };
    const deviceId = typeof data.deviceId === "string" ? data.deviceId : "";
    if (!response.ok || !deviceId) return false;
    await store.put({ runtimeUrl: target, deviceId, privateKey: pair.privateKey });
    return true;
  } catch {
    return false;
  }
}

/**
 * Signs a challenge with the remembered device and returns the runtime bearer it earns, or null when there is no device
 * here, the runtime refuses it (a 401 drops the record: it is dead), or anything else goes wrong. The caller treats null
 * as "sign in through Cloudflare", never as an error.
 */
export async function deviceSession(runtimeUrl: string): Promise<RuntimeSession | null> {
  const target = backendUrl(runtimeUrl);
  const store = deviceStore();
  if (!target || !store) return null;
  try {
    const record = await store.get(target);
    if (!record) return null;

    const asked = await post(`${target}${CHALLENGE_PATH}`, { deviceId: record.deviceId });
    if (asked.status === 401) {
      // Revoked, expired or never registered: the record can never work again.
      await store.remove(target).catch(() => undefined);
      return null;
    }
    const challenge = (await asked.json().catch(() => ({}))) as { challenge?: unknown };
    if (!asked.ok || typeof challenge.challenge !== "string" || !challenge.challenge) return null;

    // WebCrypto signs the raw r||s (P1363) form, which is exactly what the runtime verifies.
    const signature = toBase64url(
      await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        record.privateKey,
        new TextEncoder().encode(`${DEVICE_PREFIX}${challenge.challenge}`),
      ),
    );
    const response = await post(
      `${target}${SESSION_PATH}`,
      { deviceId: record.deviceId, challenge: challenge.challenge, signature },
    );
    if (response.status === 401) {
      await store.remove(target).catch(() => undefined);
      return null;
    }
    const data = (await response.json().catch(() => ({}))) as Partial<RuntimeSession>;
    if (!response.ok || typeof data.token !== "string" || !data.token) return null;
    return {
      token: data.token,
      expiresAt: typeof data.expiresAt === "string" ? data.expiresAt : "",
      subject: typeof data.subject === "string" ? data.subject : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Logs this browser out of the device: the runtime revokes the row (when a bearer is still in hand) and the local record
 * goes. The record is dropped even when the revoke cannot be delivered, so a reload after logout shows the splash
 * instead of restoring the session.
 */
export async function forgetDevice(runtimeUrl: string, bearer?: string | null): Promise<void> {
  const target = backendUrl(runtimeUrl);
  const store = deviceStore();
  if (!target || !store) return;
  try {
    const record = await store.get(target);
    if (record && bearer) {
      await post(`${target}${REVOKE_PATH}`, { deviceId: record.deviceId }, bearer).catch(() => null);
    }
  } catch {
    /* the record is dropped below either way */
  }
  await store.remove(target).catch(() => undefined);
}
