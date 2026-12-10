// Single-use install: the provisioner hands the grant over once, the runtime keeps it and generates its own keys.
// Order matters: verify the user, write the generated secrets, then commit the marker/owner/grant together. A
// failure before the owner row leaves the database un-installed so the provisioner can retry the same request.
import { bearerToken } from "./auth.ts";
import { cloudflareUserId } from "./cloudflare.ts";
import { equal, randomToken, sha256 } from "./crypto.ts";
import type { Env } from "./env.ts";
import { grantRow, sealGrantTokens } from "./grant.ts";
import { json } from "./http.ts";
import { ensureMigrated } from "./migrations.ts";
import { allow } from "./rate-limit.ts";
import { putRuntimeSecret } from "./secrets.ts";
import { issueRuntimeToken } from "./signin.ts";

const DEFAULT_ACCESS_SECONDS = 3600;
const INSTALL_MARKER = "__flarepunk";

type InstallBody = {
  refreshToken: string;
  accessToken: string;
  accessExpiresIn: number;
  cfUserId: string;
  accountId: string;
  scopes: string;
};

export async function install(request: Request, env: Env, origin: string | null): Promise<Response> {
  if (!(await allow(env, "install", request))) return json({ error: "rate_limited" }, 429, origin);
  if (!env.INSTALL_CHALLENGE || !env.INSTALLATION_ID || !env.CF_ACCOUNT_ID) {
    return json({ error: "install_not_configured" }, 503, origin);
  }
  const nonce = bearerToken(request);
  if (!nonce || !equal(await sha256(nonce), env.INSTALL_CHALLENGE)) {
    return json({ error: "unauthorized" }, 401, origin);
  }

  // Migrations are idempotent and create `members`, which the single-use check reads. /install is the one route the
  // request path does not migrate first: the nonce above has to pass before anything writes.
  const state = await ensureMigrated(env);
  if (state.code) return json({ error: state.code }, 500, origin);
  const migrations = state.applied;
  if ((await grantRow(env)) || (await ownerExists(env))) {
    return json({ error: "already_installed" }, 410, origin);
  }

  const body = await readInstallBody(request);
  if (!body) return json({ error: "invalid_input" }, 400, origin);

  const userId = await cloudflareUserId(body.accessToken).catch(() => null);
  if (!userId) return json({ error: "cloudflare_request_failed" }, 502, origin);
  if (userId !== body.cfUserId) return json({ error: "not_owner" }, 403, origin);

  // Generated here, never by the provisioner, so no operator holds these keys.
  const secrets: Record<string, string> = {
    FIELD_KEY: randomToken(),
    BOOTSTRAP_TOKEN: randomToken(),
  };
  for (const [name, text] of Object.entries(secrets)) {
    try {
      await putRuntimeSecret(env, body.accessToken, name, text);
    } catch {
      console.error("install_secret_write_failed", name);
      return json({ error: "secret_write_failed" }, 502, origin);
    }
  }

  const now = new Date();
  const installationId = env.INSTALLATION_ID;
  const accessExpiresAt = new Date(
    now.getTime() + (body.accessExpiresIn > 0 ? body.accessExpiresIn : DEFAULT_ACCESS_SECONDS) * 1000,
  ).toISOString();
  const sealed = await sealGrantTokens(secrets.FIELD_KEY, {
    refreshToken: body.refreshToken,
    accessToken: body.accessToken,
    accessExpiresAt,
  });
  const subject = `cf:${userId}`;

  await env.CACHE.put(INSTALL_MARKER, JSON.stringify({ installationId, createdAt: now.toISOString() }));
  // One batch: the owner row never commits without the marker and the grant.
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO settings (key, value) VALUES ('installation_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).bind(installationId),
    env.DB.prepare(
      "INSERT INTO members (subject, role, created_at) VALUES (?, 'owner', ?) ON CONFLICT(subject) DO UPDATE SET role = 'owner'",
    ).bind(subject, now.toISOString()),
    env.DB.prepare(
      `INSERT INTO grant (id, cf_user_id, account_id, scopes, refresh_token_enc, access_token_enc, access_expires_at, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET cf_user_id = excluded.cf_user_id, account_id = excluded.account_id,
         scopes = excluded.scopes, refresh_token_enc = excluded.refresh_token_enc,
         access_token_enc = excluded.access_token_enc, access_expires_at = excluded.access_expires_at,
         updated_at = excluded.updated_at`,
    ).bind(
      userId,
      body.accountId,
      body.scopes,
      sealed.refreshTokenEnc,
      sealed.accessTokenEnc,
      accessExpiresAt,
      now.toISOString(),
    ),
  ]);

  const runtime = await issueRuntimeToken(env, subject);
  return json({ token: runtime.token, expiresAt: runtime.expiresAt, subject, migrations }, 200, origin);
}

async function ownerExists(env: Env): Promise<boolean> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS count FROM members WHERE role = 'owner'").first<{ count: number }>();
  return Number(row?.count ?? 0) > 0;
}

async function readInstallBody(request: Request): Promise<InstallBody | null> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const body = raw as Record<string, unknown>;
  const refreshToken = stringField(body.refreshToken);
  const accessToken = stringField(body.accessToken);
  const cfUserId = stringField(body.cfUserId);
  const accountId = stringField(body.accountId);
  if (!refreshToken || !accessToken || !cfUserId || !accountId) return null;
  const accessExpiresIn = typeof body.accessExpiresIn === "number" ? body.accessExpiresIn : DEFAULT_ACCESS_SECONDS;
  const scopes = typeof body.scopes === "string" ? body.scopes : "";
  return { refreshToken, accessToken, accessExpiresIn, cfUserId, accountId, scopes };
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
