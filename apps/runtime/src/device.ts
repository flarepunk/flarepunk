// Remember this device: the browser keeps a non-extractable ECDSA P-256 key pair in IndexedDB and registers only the
// PUBLIC half here (packages/core/migrations/runtime/0002_device_keys.sql). A reload or a new tab asks for a challenge,
// signs it, and gets a fresh one-hour runtime bearer without a Cloudflare round trip.
//
// Nothing this module stores is a long-lived secret. The row is a public key; the outstanding challenge is
// `settings['device_challenge:<id>'] = <sha256 hex>:<expires at ISO>`, single-use and 60 seconds old at most; and a
// device dies on expiry (30 days, sliding), on revoke, when the dashboard logs out, or when the same browser signs in
// again and names its old row in `replaces`. The bearer itself is still issued
// by the same `issueRuntimeToken` the Cloudflare sign-in uses, so a device session can never outlive the grant: a
// runtime that needs a reconnect refuses it.
import { bearerToken } from "./auth.ts";
import { bytesFromBase64url, equal, randomToken, sha256 } from "./crypto.ts";
import type { Env } from "./env.ts";
import { json } from "./http.ts";
import { allow } from "./rate-limit.ts";
import { issueRuntimeToken } from "./signin.ts";

/** Sliding lifetime: every successful session pushes the device another 30 days out. */
export const DEVICE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** A challenge is good for one minute and one use. */
export const CHALLENGE_TTL_MS = 60_000;
/** Devices one subject may remember. Older ones are dropped, so a browser that keeps re-registering cannot grow forever. */
export const MAX_DEVICES = 20;

const CHALLENGE_PREFIX = "device_challenge:";
const RECONNECT_REQUIRED = "reconnect_required";

/**
 * What the browser signs. The `flarepunk-device:` prefix is a domain separator: the signature is over this string and
 * not over the bare challenge, so it cannot be replayed as a signature for anything else the key might be asked to sign.
 */
export function deviceMessage(challenge: string): Uint8Array {
  return new TextEncoder().encode(`flarepunk-device:${challenge}`);
}

/**
 * `POST /auth/device/*`. Register and revoke authenticate with a runtime bearer; challenge and session are reached by a
 * browser that has no bearer yet and are authenticated by the device key pair itself.
 */
export async function deviceRoute(request: Request, env: Env, origin: string | null, pathname: string): Promise<Response> {
  if (request.method !== "POST") return json({ error: "not_found" }, 404, origin);
  if (pathname === "/auth/device/register") return register(request, env, origin);
  if (pathname === "/auth/device/challenge") return challenge(request, env, origin);
  if (pathname === "/auth/device/session") return session(request, env, origin);
  if (pathname === "/auth/device/revoke") return revoke(request, env, origin);
  return json({ error: "not_found" }, 404, origin);
}

/** `POST /auth/device/register`: keep this browser's public key. Only the public half is ever sent or stored. */
async function register(request: Request, env: Env, origin: string | null): Promise<Response> {
  const subject = await bearerSubject(env, request);
  if (!subject) return json({ error: "unauthorized" }, 401, origin);
  if (!(await allow(env, "device", request, subject))) return json({ error: "rate_limited" }, 429, origin);
  const body = await readJson(request);
  const publicJwk = readPublicJwk(body.publicJwk);
  if (!publicJwk) return json({ error: "invalid_input" }, 400, origin);
  // The dashboard sends the device id it holds for this backend, so a fresh sign-in replaces this browser's earlier row
  // instead of adding another one that lives until its 30 days are up.
  const replaces = text(body.replaces);
  const now = new Date();
  const id = randomToken();
  await env.DB.prepare(
    "INSERT INTO device_keys (id, subject, public_jwk, created_at, last_used_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(id, subject, JSON.stringify(publicJwk), now.toISOString(), now.toISOString(), slide(now))
    .run();
  // Only the caller's own row is ever dropped: `subject = ?` is what stops a guessed device id from deleting somebody
  // else's browser. An empty `replaces`, or one that names the row just created, is ignored.
  if (replaces && replaces !== id) {
    await env.DB.prepare("DELETE FROM device_keys WHERE id = ? AND subject = ?").bind(replaces, subject).run();
    await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(CHALLENGE_PREFIX + replaces).run();
  }
  await trimDevices(env, subject);
  return json({ deviceId: id }, 200, origin);
}

/** `POST /auth/device/challenge`: one outstanding challenge per device, replacing any earlier one. */
async function challenge(request: Request, env: Env, origin: string | null): Promise<Response> {
  const deviceId = text((await readJson(request)).deviceId);
  const device = deviceId ? await liveDevice(env, deviceId) : null;
  if (!(await allow(env, "device", request, device?.subject))) return json({ error: "rate_limited" }, 429, origin);
  // An unknown or expired device is the same 401 as a bad signature: there is nothing here to enumerate.
  if (!device) return json({ error: "unauthorized" }, 401, origin);
  const value = randomToken();
  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS).toISOString();
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(CHALLENGE_PREFIX + device.id, `${await sha256(value)}:${expiresAt}`)
    .run();
  return json({ challenge: value }, 200, origin);
}

/** `POST /auth/device/session`: a signed challenge is a runtime bearer, exactly like a returning sign-in. */
async function session(request: Request, env: Env, origin: string | null): Promise<Response> {
  const body = await readJson(request);
  const deviceId = text(body.deviceId);
  const challenge = text(body.challenge);
  const signature = text(body.signature);
  const device = deviceId ? await liveDevice(env, deviceId) : null;
  if (!(await allow(env, "device", request, device?.subject))) return json({ error: "rate_limited" }, 429, origin);
  if (!device || !challenge || !signature) return json({ error: "unauthorized" }, 401, origin);
  // Single use: the outstanding challenge is taken (and deleted) whatever happens next, so a captured signature cannot
  // be replayed even inside its minute.
  const outstanding = await takeChallenge(env, device.id);
  if (!outstanding) return json({ error: "unauthorized" }, 401, origin);
  if (outstanding.expiresAt <= new Date().toISOString()) return json({ error: "unauthorized" }, 401, origin);
  if (!equal(outstanding.hash, await sha256(challenge))) return json({ error: "unauthorized" }, 401, origin);
  if (!(await verify(device.public_jwk, challenge, signature))) return json({ error: "unauthorized" }, 401, origin);
  // The device stands in for a browser, not for a member: a removed member's device is dead with it.
  const member = await env.DB.prepare("SELECT role FROM members WHERE subject = ?")
    .bind(device.subject)
    .first<{ role: string }>();
  if (!member) return json({ error: "unauthorized" }, 401, origin);
  // A grant that needs reconnecting cannot be papered over by a remembered device: the browser has to go to Cloudflare.
  const reconnect = await env.DB.prepare("SELECT value FROM settings WHERE key = ?")
    .bind(RECONNECT_REQUIRED)
    .first<{ value: string }>();
  if (reconnect?.value === "1") return json({ error: RECONNECT_REQUIRED }, 401, origin);

  const now = new Date();
  await env.DB.prepare("UPDATE device_keys SET last_used_at = ?, expires_at = ? WHERE id = ?")
    .bind(now.toISOString(), slide(now), device.id)
    .run();
  const issued = await issueRuntimeToken(env, device.subject);
  return json({ token: issued.token, expiresAt: issued.expiresAt, subject: device.subject }, 200, origin);
}

/** `POST /auth/device/revoke`: forget this browser, and end the bearer that asked (that is what logout means). */
async function revoke(request: Request, env: Env, origin: string | null): Promise<Response> {
  const bearer = bearerToken(request);
  const subject = await bearerSubject(env, request);
  if (!bearer || !subject) return json({ error: "unauthorized" }, 401, origin);
  if (!(await allow(env, "device", request, subject))) return json({ error: "rate_limited" }, 429, origin);
  const deviceId = text((await readJson(request)).deviceId);
  if (deviceId) {
    await env.DB.prepare("DELETE FROM device_keys WHERE id = ? AND subject = ?").bind(deviceId, subject).run();
    await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(CHALLENGE_PREFIX + deviceId).run();
  }
  await env.DB.prepare("DELETE FROM access_tokens WHERE token_hash = ?").bind(await sha256(bearer)).run();
  return json({ ok: true }, 200, origin);
}

type DeviceRow = { id: string; subject: string; public_jwk: string; expires_at: string };

/** A device row that has not expired, or null. An expired row is left for the daily `purgeExpired`. */
async function liveDevice(env: Env, deviceId: string): Promise<DeviceRow | null> {
  const row = await env.DB.prepare("SELECT id, subject, public_jwk, expires_at FROM device_keys WHERE id = ?")
    .bind(deviceId)
    .first<DeviceRow>();
  if (!row || row.expires_at <= new Date().toISOString()) return null;
  return row;
}

/** Keeps at most MAX_DEVICES per subject, dropping the oldest registrations. */
async function trimDevices(env: Env, subject: string): Promise<void> {
  await env.DB.prepare(
    `DELETE FROM device_keys WHERE subject = ? AND id NOT IN (
       SELECT id FROM device_keys WHERE subject = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
     )`,
  )
    .bind(subject, subject, MAX_DEVICES)
    .run();
}

type Challenge = { hash: string; expiresAt: string };

/** Reads the outstanding challenge and deletes it in the same breath: one challenge, one attempt. */
async function takeChallenge(env: Env, deviceId: string): Promise<Challenge | null> {
  const key = CHALLENGE_PREFIX + deviceId;
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  if (!row) return null;
  await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(key).run();
  const cut = row.value.indexOf(":");
  if (cut < 0) return null;
  return { hash: row.value.slice(0, cut), expiresAt: row.value.slice(cut + 1) };
}

/** ECDSA P-256 over the device message. WebCrypto signs and verifies the raw r||s (P1363) form the browser produces. */
async function verify(publicJwk: string, challenge: string, signature: string): Promise<boolean> {
  try {
    const jwk = JSON.parse(publicJwk) as JsonWebKey;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      bytesFromBase64url(signature),
      deviceMessage(challenge),
    );
  } catch {
    return false;
  }
}

/** The subject behind a live runtime bearer: the same lookup `/auth/renew` does, without rotating the bearer. */
async function bearerSubject(env: Env, request: Request): Promise<string | null> {
  const bearer = bearerToken(request);
  if (!bearer) return null;
  const row = await env.DB.prepare("SELECT subject, expires_at FROM access_tokens WHERE token_hash = ?")
    .bind(await sha256(bearer))
    .first<{ subject: string; expires_at: string }>();
  if (!row || row.expires_at <= new Date().toISOString()) return null;
  return row.subject;
}

/**
 * The public half of an ECDSA P-256 key, normalized to the three fields that matter. A browser that sends `d` (a private
 * key), another curve or a non-EC key is refused rather than stored: this table must never be a place a secret can land.
 */
function readPublicJwk(value: unknown): JsonWebKey | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const jwk = value as Record<string, unknown>;
  if (jwk.kty !== "EC" || jwk.crv !== "P-256") return null;
  if (typeof jwk.x !== "string" || !jwk.x || typeof jwk.y !== "string" || !jwk.y) return null;
  if ("d" in jwk) return null;
  return { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y };
}

function slide(now: Date): string {
  return new Date(now.getTime() + DEVICE_TTL_MS).toISOString();
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const body = (await request.json()) as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body)) return {};
    return body as Record<string, unknown>;
  } catch {
    return {};
  }
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
