-- One personal Organization per Account, enforced by the schema. Nullable so organizations that predate this
-- column stay valid; sign-in stamps them when it adopts the account's existing membership.
ALTER TABLE organizations ADD COLUMN personal_for_account_id TEXT;
CREATE UNIQUE INDEX organizations_personal_account ON organizations (personal_for_account_id) WHERE personal_for_account_id IS NOT NULL;
