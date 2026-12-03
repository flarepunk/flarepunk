const VERSION = "v1";
const KEY_BYTES = 32;
const IV_BYTES = 12;

export class TokenCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TokenCryptoError";
  }
}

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

async function importKey(keyBase64: string | undefined): Promise<CryptoKey> {
  if (!keyBase64) throw new TokenCryptoError("TOKEN_ENCRYPTION_KEY is not set");
  let raw: Uint8Array;
  try {
    raw = fromBase64(keyBase64);
  } catch {
    throw new TokenCryptoError("TOKEN_ENCRYPTION_KEY is not valid base64");
  }
  if (raw.length !== KEY_BYTES) throw new TokenCryptoError(`TOKEN_ENCRYPTION_KEY must be ${KEY_BYTES} bytes, got ${raw.length}`);
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** Returns `v1.<iv base64>.<ciphertext base64>`; the version prefix lets a future key rotation detect old values. */
export async function encryptToken(keyBase64: string | undefined, plaintext: string): Promise<string> {
  const key = await importKey(keyBase64);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plaintext)));
  return `${VERSION}.${toBase64(iv)}.${toBase64(ciphertext)}`;
}

export async function decryptToken(keyBase64: string | undefined, stored: string): Promise<string> {
  const key = await importKey(keyBase64);
  const parts = stored.split(".");
  if (parts.length !== 3 || parts[0] !== VERSION) throw new TokenCryptoError("unsupported encrypted token format");
  try {
    const iv = fromBase64(parts[1]!);
    const ciphertext = fromBase64(parts[2]!);
    const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
    return new TextDecoder().decode(plaintext);
  } catch {
    throw new TokenCryptoError("token decryption failed");
  }
}
