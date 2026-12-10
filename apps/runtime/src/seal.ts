// Field sealing: AES-GCM with a key derived (HKDF-SHA256) from the runtime-generated FIELD_KEY secret.
// The column name is the AAD, so a sealed value cannot be moved to another column. A self-hosted runtime without
// FIELD_KEY stores plaintext and logs `field_key_missing` once (codes only, never values).
import { base64url, bytesFromBase64url } from "./crypto.ts";

const VERSION = "f1";
const IV_BYTES = 12;
const SALT = new TextEncoder().encode("flarepunk-field-seal");
const encoder = new TextEncoder();

const keys = new Map<string, Promise<CryptoKey>>();
let warnedMissing = false;

function fieldKey(secret: string): Promise<CryptoKey> {
  let key = keys.get(secret);
  if (!key) {
    key = derive(secret);
    key.catch(() => keys.delete(secret));
    keys.set(secret, key);
  }
  return key;
}

async function derive(secret: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", bytesFromBase64url(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: SALT, info: encoder.encode(VERSION) },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export function isSealed(value: string | null | undefined): boolean {
  return typeof value === "string" && value.startsWith(`${VERSION}.`);
}

/** Seals one column value. Without a key the value is stored as is (self-hosted, logged once). */
export async function sealField(secret: string | undefined, column: string, value: string): Promise<string> {
  if (!secret) {
    if (!warnedMissing) {
      warnedMissing = true;
      console.error("field_key_missing");
    }
    return value;
  }
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(column) },
    await fieldKey(secret),
    encoder.encode(value),
  );
  return `${VERSION}.${base64url(iv)}.${base64url(new Uint8Array(ciphertext))}`;
}

/** Opens a sealed value. Plaintext fallback passes through; a value this key cannot open returns null. Never throws. */
export async function openField(secret: string | undefined, column: string, value: string | null): Promise<string | null> {
  if (value === null) return null;
  if (!isSealed(value)) return value;
  if (!secret) return null;
  const parts = value.split(".");
  if (parts.length !== 3) return null;
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytesFromBase64url(parts[1]!), additionalData: encoder.encode(column) },
      await fieldKey(secret),
      bytesFromBase64url(parts[2]!),
    );
    return new TextDecoder().decode(plaintext);
  } catch {
    return null;
  }
}

const hmacKeys = new Map<string, Promise<CryptoKey>>();

function hmacKey(secret: string): Promise<CryptoKey> {
  let key = hmacKeys.get(secret);
  if (!key) {
    key = deriveHmac(secret);
    key.catch(() => hmacKeys.delete(secret));
    hmacKeys.set(secret, key);
  }
  return key;
}

async function deriveHmac(secret: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", bytesFromBase64url(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: SALT, info: encoder.encode("hmac-v1") },
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
}

/** Keyed lookup hash for `WHERE x_hash = ?` and uniqueness. Deterministic, so equal values share a hash. Unkeyed SHA-256 without a key. */
export async function fieldHash(secret: string | undefined, column: string, value: string): Promise<string> {
  const message = encoder.encode(`${column}\u0000${value}`);
  if (!secret) return hex(await crypto.subtle.digest("SHA-256", message));
  return hex(await crypto.subtle.sign("HMAC", await hmacKey(secret), message));
}

/**
 * Hashes to match on lookup: the keyed hash, plus the unkeyed one for rows written while no key was configured
 * (self-hosted without FIELD_KEY).
 */
export async function lookupHashes(secret: string | undefined, column: string, value: string): Promise<[string, string]> {
  return [await fieldHash(secret, column, value), await fieldHash(undefined, column, value)];
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export const GRANT_REFRESH_TOKEN = "grant.refresh_token_enc";
export const GRANT_ACCESS_TOKEN = "grant.access_token_enc";
