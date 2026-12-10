-- Remember this device (apps/runtime/src/device.ts): the browser keeps a non-extractable ECDSA P-256 key pair in
-- IndexedDB and registers only the PUBLIC half here, so a reload or a new tab signs a challenge and gets a fresh
-- one-hour runtime bearer without a Cloudflare round trip. There is no secret in this table to steal: the private key
-- never leaves the browser and cannot be exported from it.
--
-- `id` is a random handle the browser keeps next to its key; `public_jwk` is the public key as JWK JSON. The row slides
-- (`last_used_at`, `expires_at`) on every successful session and is deleted when it expires, on revoke, or on logout.
-- The outstanding challenge lives in `settings` under `device_challenge:<id>` as `<sha256 hex>:<expires at ISO>`, so it
-- needs no column here and is single-use.

CREATE TABLE device_keys (
  id TEXT PRIMARY KEY,            -- random id, returned to the browser
  subject TEXT NOT NULL,
  public_jwk TEXT NOT NULL,       -- ECDSA P-256 public key, JWK JSON
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  expires_at TEXT NOT NULL        -- sliding: now + 30 days on every use
);
CREATE INDEX device_keys_subject ON device_keys (subject);
