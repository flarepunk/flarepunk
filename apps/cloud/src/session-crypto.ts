// Session-sealed storage. The key is derived from the fp_connect cookie, which only the browser holds;
// D1 stores sha256(cookie) as the row id, so neither D1 nor the Worker's own secrets can open a sealed value.
// A lost or expired cookie makes the sealed data unreadable, which is the point: callers treat that as a cache miss.

const VERSION = "s1";
const IV_BYTES = 12;
const SALT = new TextEncoder().encode("flarepunk-session-seal");
const keys = new Map<string, Promise<CryptoKey>>();
const MAX_KEYS = 500;

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function deriveKey(secret: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: SALT, info: new TextEncoder().encode(VERSION) },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

function sessionKey(secret: string): Promise<CryptoKey> {
  let key = keys.get(secret);
  if (!key) {
    if (keys.size >= MAX_KEYS) keys.clear();
    key = deriveKey(secret);
    keys.set(secret, key);
  }
  return key;
}

/** Seals `plaintext` for one session. `purpose` is bound as AAD so a sealed token cannot be swapped into a cache column. */
export async function sealForSession(secret: string, purpose: string, plaintext: string): Promise<string> {
  if (!secret) throw new Error("session_secret_missing");
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(purpose) },
    await sessionKey(secret),
    new TextEncoder().encode(plaintext),
  );
  return `${VERSION}.${toBase64(iv)}.${toBase64(new Uint8Array(ciphertext))}`;
}

/** Opens a sealed value, or null for a wrong session, wrong purpose, legacy plaintext or corrupt input. Never throws. */
export async function openForSession(secret: string | null | undefined, purpose: string, sealed: string | null | undefined): Promise<string | null> {
  if (!secret || !sealed) return null;
  const parts = sealed.split(".");
  if (parts.length !== 3 || parts[0] !== VERSION) return null;
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(parts[1]!), additionalData: new TextEncoder().encode(purpose) },
      await sessionKey(secret),
      fromBase64(parts[2]!),
    );
    return new TextDecoder().decode(plaintext);
  } catch {
    return null;
  }
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export const SEAL_REFRESH_TOKEN = "connections.refresh_token";
export const SEAL_CODE_VERIFIER = "connections.code_verifier";
export const sealInfraPurpose = (scriptName: string) => `infra_cache:${scriptName}`;
