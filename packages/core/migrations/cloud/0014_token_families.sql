-- A family is one authorization-code grant and every token rotated from it. Reuse revokes only its family.
ALTER TABLE refresh_tokens ADD COLUMN family_id TEXT;
ALTER TABLE access_tokens ADD COLUMN family_id TEXT;
-- Pre-existing tokens each become their own family so no row has a NULL family.
UPDATE refresh_tokens SET family_id = token_hash WHERE family_id IS NULL;
UPDATE access_tokens SET family_id = token_hash WHERE family_id IS NULL;
CREATE INDEX refresh_tokens_family ON refresh_tokens (family_id);
CREATE INDEX access_tokens_family ON access_tokens (family_id);
