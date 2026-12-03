import { cfGet } from "../cf.ts";
import { decryptToken, encryptToken } from "./crypto.ts";
import { F, sealField } from "../project-crypto.ts";

export type IdentityEnv = {
  DB: D1Database;
  TOKEN_ENCRYPTION_KEY?: string;
};

export type CfTokens = {
  accessToken: string;
  refreshToken: string;
  scopes: string;
};

/** Which Cloudflare OAuth client minted a stored refresh token; RFC 7009 revoke needs that client. */
export type TokenClient = "mcp" | "dashboard";

/** The refresh token an upsert displaced, with the client recorded for it (null on rows that predate `token_client`). */
export type ReplacedRefreshToken = { refreshToken: string; tokenClient: string | null };

export type SignInResult = {
  accountId: string;
  orgId: string;
  connectionId: string;
  /** Set only when the Connection row existed and its decrypted token differs from the new one. The caller decides whether to revoke. */
  replaced: ReplacedRefreshToken | null;
};

type WriteResult = Omit<SignInResult, "replaced"> & { previous: { refreshTokenEnc: string; tokenClient: string | null } | null };

/** Cloudflare reads are injected so tests never touch the network. Defaults to `cfGet`. */
export type CfFetch = <T>(token: string, path: string) => Promise<T>;

export class IdentityError extends Error {
  readonly code: "email_conflict" | "account_not_found" | "cloudflare_user_invalid";
  constructor(code: IdentityError["code"], message: string) {
    super(message);
    this.name = "IdentityError";
    this.code = code;
  }
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function newId(now: number = Date.now()): string {
  let time = "";
  let remaining = now;
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[remaining % 32]! + time;
    remaining = Math.floor(remaining / 32);
  }
  const random = crypto.getRandomValues(new Uint8Array(16));
  let tail = "";
  for (const byte of random) tail += CROCKFORD[byte % 32]!;
  return time + tail;
}

type AccountRow = { id: string; email: string; cf_user_id: string | null };

/**
 * Shared sign-in for the MCP and dashboard callbacks. `cfAccountId` is the Cloudflare account the caller
 * selected; it is required and must belong to the user, we never pick one. All reads happen first, then
 * every write goes in a single `db.batch` that does not read its own earlier writes.
 */
export async function signInWithCloudflare(
  env: IdentityEnv,
  cfTokens: CfTokens,
  cfAccountId: string,
  cfFetch: CfFetch = cfGet,
  tokenClient: TokenClient = "mcp",
): Promise<SignInResult> {
  const [userResponse, accountsResponse] = await Promise.all([
    cfFetch<{ result?: { id?: unknown; email?: unknown } }>(cfTokens.accessToken, "/user"),
    cfFetch<{ result?: { id?: unknown; name?: unknown }[] }>(cfTokens.accessToken, "/accounts"),
  ]);
  const cfUserId = userResponse.result?.id;
  const rawEmail = userResponse.result?.email;
  if (typeof cfUserId !== "string" || !cfUserId || typeof rawEmail !== "string" || !rawEmail) {
    throw new IdentityError("cloudflare_user_invalid", "Cloudflare /user did not return an id and email");
  }
  const email = rawEmail.trim().toLowerCase();
  const cfAccount = (accountsResponse.result ?? []).find((account) => account.id === cfAccountId);
  if (!cfAccount) throw new IdentityError("account_not_found", "selected Cloudflare account is not on this user");
  // Sealed at rest like other project-level labels (project-crypto.ts).
  const cfAccountName = await sealField(env.TOKEN_ENCRYPTION_KEY, F.cfAccountName, typeof cfAccount.name === "string" ? cfAccount.name : null);

  // The dashboard flow records identity only: its token lives on the session row, never in cf_connections.
  const refreshTokenEnc = tokenClient === "dashboard" ? "" : await encryptToken(env.TOKEN_ENCRYPTION_KEY, cfTokens.refreshToken);
  const input = { cfUserId, email, cfAccountId, cfAccountName, refreshTokenEnc, scopes: cfTokens.scopes, tokenClient };
  let written: WriteResult;
  try {
    written = await writeSignIn(env.DB, input);
  } catch (error) {
    // A concurrent first sign-in committed first (unique account email/cf_user_id or personal org). Nothing of ours
    // was written (the batch is atomic), so re-read once and adopt the winner's rows instead of failing the user.
    if (!isUniqueViolation(error)) throw error;
    written = await writeSignIn(env.DB, input);
  }
  const { previous, ...result } = written;
  if (tokenClient === "dashboard") return { ...result, replaced: null };
  return { ...result, replaced: await replacedToken(env, previous, cfTokens.refreshToken) };
}

/** Decrypts the displaced token; an undecryptable or identical one is not returned (nothing to revoke). */
async function replacedToken(env: IdentityEnv, previous: WriteResult["previous"], newToken: string): Promise<ReplacedRefreshToken | null> {
  if (!previous || previous.tokenClient === "none") return null;
  try {
    const refreshToken = await decryptToken(env.TOKEN_ENCRYPTION_KEY, previous.refreshTokenEnc);
    return refreshToken === newToken ? null : { refreshToken, tokenClient: previous.tokenClient };
  } catch {
    return null;
  }
}

type SignInInput = {
  cfUserId: string;
  email: string;
  cfAccountId: string;
  cfAccountName: string | null;
  refreshTokenEnc: string;
  scopes: string;
  tokenClient: TokenClient;
};

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}

async function writeSignIn(db: D1Database, input: SignInInput): Promise<WriteResult> {
  const { cfUserId, email, cfAccountId, cfAccountName, refreshTokenEnc } = input;
  const now = new Date().toISOString();
  const writes: D1PreparedStatement[] = [];

  // Account
  let accountId: string;
  const byCfUser = await db.prepare("SELECT id, email, cf_user_id FROM accounts WHERE cf_user_id = ?").bind(cfUserId).first<AccountRow>();
  const byEmail = await db.prepare("SELECT id, email, cf_user_id FROM accounts WHERE lower(email) = ?").bind(email).first<AccountRow>();
  if (byCfUser) {
    if (byEmail && byEmail.id !== byCfUser.id) throw emailConflict();
    accountId = byCfUser.id;
    if (byCfUser.email !== email) {
      writes.push(db.prepare("UPDATE accounts SET email = ?, updated_at = ? WHERE id = ?").bind(email, now, accountId));
    }
  } else if (byEmail) {
    if (byEmail.cf_user_id !== null) throw emailConflict();
    accountId = byEmail.id;
    writes.push(
      db.prepare("UPDATE accounts SET cf_user_id = ?, email = ?, updated_at = ? WHERE id = ? AND cf_user_id IS NULL")
        .bind(cfUserId, email, now, accountId),
    );
  } else {
    accountId = newId();
    writes.push(
      db.prepare("INSERT INTO accounts (id, email, created_at, cf_user_id, updated_at) VALUES (?, ?, ?, ?, ?)")
        .bind(accountId, email, now, cfUserId, now),
    );
  }

  // Organization: the personal org is keyed by organizations.personal_for_account_id (unique). A membership that
  // predates the column is adopted and stamped, never duplicated.
  let orgId: string;
  const personal = await db.prepare("SELECT id FROM organizations WHERE personal_for_account_id = ?")
    .bind(accountId).first<{ id: string }>();
  if (personal) {
    orgId = personal.id;
  } else {
    const membership = await db.prepare("SELECT org_id FROM memberships WHERE account_id = ? ORDER BY created_at, org_id LIMIT 1")
      .bind(accountId).first<{ org_id: string }>();
    if (membership) {
      orgId = membership.org_id;
      writes.push(
        db.prepare("UPDATE organizations SET personal_for_account_id = ? WHERE id = ? AND personal_for_account_id IS NULL")
          .bind(accountId, orgId),
      );
    } else {
      orgId = newId();
      writes.push(
        db.prepare("INSERT INTO organizations (id, name, created_at, personal_for_account_id) VALUES (?, ?, ?, ?)")
          .bind(orgId, email, now, accountId),
      );
      writes.push(
        db.prepare("INSERT INTO memberships (org_id, account_id, role, created_at) VALUES (?, ?, 'owner', ?)").bind(orgId, accountId, now),
      );
    }
  }

  // Connection
  const existing = await db.prepare("SELECT id, refresh_token_enc, token_client FROM cf_connections WHERE cf_user_id = ? AND cf_account_id = ?")
    .bind(cfUserId, cfAccountId).first<{ id: string; refresh_token_enc: string; token_client: string | null }>();
  const connectionId = existing?.id ?? newId();
  if (input.tokenClient === "dashboard") {
    // Identity only. An existing row keeps its MCP token, token_client, scopes, revoked_at and updated_at (the cf-token cache key).
    // A new row is a placeholder: 'none' means no MCP token yet.
    writes.push(
      db.prepare(
        `INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, cf_account_name, refresh_token_enc, token_client, scopes, revoked_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, '', 'none', '', NULL, ?, ?)
         ON CONFLICT (cf_user_id, cf_account_id) DO UPDATE SET cf_account_name = excluded.cf_account_name`,
      ).bind(connectionId, accountId, cfUserId, cfAccountId, cfAccountName, now, now),
    );
  } else writes.push(
    db.prepare(
      `INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, cf_account_name, refresh_token_enc, token_client, scopes, revoked_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
       ON CONFLICT (cf_user_id, cf_account_id) DO UPDATE SET
         cf_account_name = excluded.cf_account_name,
         refresh_token_enc = excluded.refresh_token_enc,
         token_client = excluded.token_client,
         scopes = excluded.scopes,
         revoked_at = NULL,
         updated_at = excluded.updated_at`,
    ).bind(connectionId, accountId, cfUserId, cfAccountId, cfAccountName, refreshTokenEnc, input.tokenClient, input.scopes, now, now),
  );

  await db.batch(writes);
  const previous = existing ? { refreshTokenEnc: existing.refresh_token_enc, tokenClient: existing.token_client } : null;
  return { accountId, orgId, connectionId, previous };
}

function emailConflict(): IdentityError {
  return new IdentityError("email_conflict", "this email belongs to a different Cloudflare user");
}
