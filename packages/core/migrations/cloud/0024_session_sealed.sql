-- Privacy: dashboard tokens and the infra map are sealed with a key derived from the session cookie (apps/cloud/src/session-crypto.ts).
-- D1 keeps sha256(cookie) as connections.id, so a database copy alone cannot open either value.
-- connections.refresh_token now holds `s1.<iv>.<ciphertext>`; refresh_token_hash lets the MCP revoke path find a token without plaintext.
-- remember_profile is the login opt-in: user_email/first/last name are written only when it is 1.
ALTER TABLE connections ADD COLUMN refresh_token_hash TEXT;
ALTER TABLE connections ADD COLUMN remember_profile INTEGER NOT NULL DEFAULT 0;

-- Existing rows hold plaintext refresh tokens, plaintext cached maps and profiles stored without an opt-in.
-- Dropping them forces one reconnect; nothing else references these rows (project_repos was rekeyed in 0020).
DELETE FROM infra_cache;
DELETE FROM connections;
