-- Encrypted Cloudflare tokens parked while the user picks an account now live in their own column.
ALTER TABLE oauth_pending ADD COLUMN cf_tokens_enc TEXT;
-- Rows parked under the old "tokens:" prefix in cf_code_verifier would otherwise be read as a verifier.
-- They are at most ten minutes old, so drop them: the sign-in restarts with "unknown or expired state".
DELETE FROM oauth_pending WHERE cf_code_verifier LIKE 'tokens:%';
