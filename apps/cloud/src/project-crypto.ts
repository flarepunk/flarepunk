// Project-level fields at rest: names, Worker names, labels, preview names/URLs, repo identities, activity summaries and
// Cloudflare account names. These are read by agents (no browser) and by every member of an org (different cookies), so
// they cannot use the session seal. They are sealed with keys derived from the TOKEN_ENCRYPTION_KEY Worker secret instead:
// a copy of D1 alone cannot read them; the running Worker can.
//
// Lookups (`WHERE name = ?`, uniqueness) use a keyed HMAC of the value in a sibling `*_hash` column. The HMAC is global
// (not per org) so preview names still collide across a shared Cloudflare connection exactly as before; equal values
// produce equal hashes, which a D1 reader can see without learning the value.
//
// `openField` passes non-`p1.` values through unchanged: rows written before migration 0025 stay readable until the
// daily seal job (sealLegacyProjectData) rewrites them.

const VERSION = "p1";
const IV_BYTES = 12;
const encoder = new TextEncoder();

export class ProjectKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectKeyError";
  }
}

type Keys = { aes: CryptoKey; hmac: CryptoKey };
const cache = new Map<string, Promise<Keys>>();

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

async function derive(secret: string): Promise<Keys> {
  let raw: Uint8Array;
  try {
    raw = fromBase64(secret);
  } catch {
    throw new ProjectKeyError("TOKEN_ENCRYPTION_KEY is not valid base64");
  }
  if (raw.length !== 32) throw new ProjectKeyError(`TOKEN_ENCRYPTION_KEY must be 32 bytes, got ${raw.length}`);
  const base = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]);
  const hkdf = (info: string) => ({ name: "HKDF", hash: "SHA-256", salt: encoder.encode("flarepunk-project-fields"), info: encoder.encode(info) });
  const [aes, hmac] = await Promise.all([
    crypto.subtle.deriveKey(hkdf("aes-v1"), base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]),
    crypto.subtle.deriveKey(hkdf("hmac-v1"), base, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"]),
  ]);
  return { aes, hmac };
}

function keys(secret: string | undefined): Promise<Keys> {
  if (!secret) throw new ProjectKeyError("TOKEN_ENCRYPTION_KEY is not set");
  let found = cache.get(secret);
  if (!found) {
    found = derive(secret);
    found.catch(() => cache.delete(secret));
    cache.set(secret, found);
  }
  return found;
}

export function isSealedField(value: string | null | undefined): boolean {
  return typeof value === "string" && value.startsWith(`${VERSION}.`);
}

let warnedNoKey = false;

/** No key configured (local dev without TOKEN_ENCRYPTION_KEY): fields stay plaintext, logged once. Production sets the key. */
function plaintextFallback(secret: string | undefined): boolean {
  if (secret) return false;
  if (!warnedNoKey) {
    warnedNoKey = true;
    console.error("project_fields_unsealed", "token_encryption_key_missing");
  }
  return true;
}

/**
 * Seals one column value. `purpose` (e.g. "projects.name") is bound as AAD so a value cannot be moved to another column.
 * Without a key the value is stored as is (see plaintextFallback); a key that is set but malformed throws.
 */
export async function sealField(secret: string | undefined, purpose: string, value: string): Promise<string>;
export async function sealField(secret: string | undefined, purpose: string, value: string | null): Promise<string | null>;
export async function sealField(secret: string | undefined, purpose: string, value: string | null): Promise<string | null> {
  if (value === null) return null;
  if (plaintextFallback(secret)) return value;
  const { aes } = await keys(secret);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(purpose) }, aes, encoder.encode(value));
  return `${VERSION}.${toBase64(iv)}.${toBase64(new Uint8Array(ciphertext))}`;
}

/** Opens a sealed value; a legacy plaintext value is returned as is. Throws on a sealed value it cannot open. */
export async function openField(secret: string | undefined, purpose: string, value: string): Promise<string>;
export async function openField(secret: string | undefined, purpose: string, value: string | null): Promise<string | null>;
export async function openField(secret: string | undefined, purpose: string, value: string | null): Promise<string | null> {
  if (value === null || !isSealedField(value)) return value;
  const { aes } = await keys(secret);
  const parts = value.split(".");
  if (parts.length !== 3) throw new ProjectKeyError("unsupported sealed field");
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(parts[1]!), additionalData: encoder.encode(purpose) },
      aes,
      fromBase64(parts[2]!),
    );
    return new TextDecoder().decode(plaintext);
  } catch {
    throw new ProjectKeyError(`cannot open ${purpose}`);
  }
}

/** Keyed lookup hash for `WHERE x_hash = ?` and uniqueness. Deterministic, so equal values share a hash. Unkeyed SHA-256 without a key. */
export async function fieldHash(secret: string | undefined, purpose: string, value: string): Promise<string> {
  if (!secret) {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(`${purpose}\u0000${value}`)));
    return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  const { hmac } = await keys(secret);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", hmac, encoder.encode(`${purpose}\u0000${value}`)));
  return [...mac].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Hashes to match on lookup: the keyed hash, plus the unkeyed one for rows written while no key was configured (local dev
 * before TOKEN_ENCRYPTION_KEY was set). The daily seal job rewrites those rows with keyed hashes.
 */
export async function lookupHashes(secret: string | undefined, purpose: string, value: string): Promise<[string, string]> {
  return [await fieldHash(secret, purpose, value), await fieldHash(undefined, purpose, value)];
}

/** Column purposes, shared by writers, readers, the legacy seal job and the boundary check. */
export const F = {
  projectName: "projects.name",
  primaryScript: "projects.primary_script",
  resourceLabel: "project_resources.label",
  previewWorker: "project_previews.worker",
  previewName: "project_previews.name",
  previewUrl: "project_previews.url",
  repoNamespace: "project_repos.namespace",
  repoName: "project_repos.repo_name",
  repoFullName: "project_repos.repo_full_name",
  repoBranch: "project_repos.production_branch",
  activitySummary: "activity.summary",
  cfAccountName: "cf_connections.cf_account_name",
} as const;
