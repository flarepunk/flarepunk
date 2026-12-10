// The sealed continuation: the only thing that survives between the interactive steps, and it survives in the browser's
// memory, not on a server. AES-GCM with an HKDF-SHA256 key derived from the operator secret PROVISIONER_SEAL_KEY,
// additional data "fp-provision-v1". A tampered, truncated or expired blob opens as null, never as a partial value.
import { b64url, unb64url, utf8 } from "./crypto.ts";
import type { Continuation } from "./types.ts";

const AAD = "fp-provision-v1";
const SALT = "fp-provision-v1";
const INFO = "continuation";
const VERSION = "v1";

export const CONTINUATION_TTL_SECONDS = 600;

async function sealKey(secret: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", utf8(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: utf8(SALT), info: utf8(INFO) },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function sealContinuation(secret: string, value: Continuation): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: utf8(AAD) },
    await sealKey(secret),
    utf8(JSON.stringify(value)),
  );
  return `${VERSION}.${b64url(iv)}.${b64url(new Uint8Array(sealed))}`;
}

/** Opens a continuation, or null when it is malformed, tampered with, sealed by another key, or past its `exp`. */
export async function openContinuation(secret: string, sealed: string, now: number = Date.now()): Promise<Continuation | null> {
  const parts = sealed.split(".");
  if (parts.length !== 3 || parts[0] !== VERSION || !parts[1] || !parts[2]) return null;
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: unb64url(parts[1]), additionalData: utf8(AAD) },
      await sealKey(secret),
      unb64url(parts[2]),
    );
  } catch {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(plain));
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const continuation = value as Continuation;
  if (
    typeof continuation.accessToken !== "string" ||
    typeof continuation.refreshToken !== "string" ||
    typeof continuation.accessExpiresAt !== "string" ||
    typeof continuation.cfUserId !== "string" ||
    typeof continuation.scopes !== "string" ||
    typeof continuation.exp !== "number"
  ) {
    return null;
  }
  if (continuation.exp * 1000 <= now) return null;
  return continuation;
}
