// Organization members: copy-link invites, removal, leaving and renaming. Called from connect.ts after it
// has authenticated the dashboard session. The Organization always comes from sessionScope (active org + membership),
// never from the request, and the role is checked here on every call. It lives in mcp/ because removal deletes
// access_tokens and refresh_tokens, which check-boundaries keeps inside this directory.
import { oauthConfig, type Env } from "../env.ts";
import { sessionScope, type DashboardSession, type SessionScope } from "./activity-feed.ts";
import { notifyLive, type Waiter } from "./live-notify.ts";
import { F, sealField } from "../project-crypto.ts";

const MAX_PENDING_INVITES = 20;
const MAX_MEMBERS = 50;
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_NAME = 60;
const MAX_EMAIL = 254;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const SEQ_ATTEMPTS = 5;

type Scoped = { scope: SessionScope; role: string };

const fail = (error: string, status: number, extra: Record<string, unknown> = {}) => Response.json({ error, ...extra }, { status });

async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function newInviteToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** `a***@example.com`: first character of the local part, `***@`, then the domain. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  return `${email.slice(0, 1)}***@${email.slice(at + 1)}`;
}

function isUnique(error: unknown): boolean {
  return /UNIQUE constraint failed/i.test(error instanceof Error ? error.message : String(error));
}

/** The session's Organization and the Connection owner's role in it; null when the session has no usable scope. */
async function scoped(db: D1Database, session: DashboardSession): Promise<Scoped | null> {
  const scope = await sessionScope(db, session);
  if (!scope) return null;
  const member = await db.prepare("SELECT role FROM memberships WHERE org_id = ? AND account_id = ?").bind(scope.orgId, scope.ownerAccountId).first<{ role: string }>();
  return member ? { scope, role: member.role } : null;
}

const reconnect = () => fail("reconnect_required", 401);

/**
 * Runs `build(seq)` as one batch with a `ui.*` activity row appended last (seq = MAX+1, retried on a seq collision) and pokes the live DO.
 * `build` returns the statements to run before the activity row.
 */
async function writeWithActivity(
  env: Env,
  waiter: Waiter | undefined,
  orgId: string,
  actorAccountId: string,
  event: string,
  summary: string,
  build: () => D1PreparedStatement[],
): Promise<void> {
  const sealedSummary = await sealField(env.TOKEN_ENCRYPTION_KEY, F.activitySummary, summary);
  for (let attempt = 1; ; attempt++) {
    const seqRow = await env.DB.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM activity WHERE org_id = ?").bind(orgId).first<{ seq: number }>();
    const seq = Number(seqRow?.seq ?? 0) + 1;
    try {
      await env.DB.batch([
        ...build(),
        env.DB
          .prepare(
            `INSERT INTO activity (id, org_id, seq, project_id, actor_kind, actor_account_id, actor_client_id, actor_label, event, tool, summary, payload, created_at)
             VALUES (?, ?, ?, NULL, 'user', ?, NULL, 'Dashboard', ?, NULL, ?, ?, ?)`,
          )
          .bind(crypto.randomUUID(), orgId, seq, actorAccountId, event, sealedSummary, JSON.stringify({ changes: [] }), new Date().toISOString()),
      ]);
    } catch (error) {
      if (isUnique(error) && attempt < SEQ_ATTEMPTS) continue;
      throw error;
    }
    notifyLive(waiter, env, orgId, { seq });
    return;
  }
}

/** Closes the sockets of Accounts that are no longer members, now instead of at the next alarm. Never throws. */
async function revalidateLive(env: Env, orgId: string): Promise<void> {
  try {
    if (!env.PROJECT_LIVE) throw new TypeError("missing_binding");
    await (env.PROJECT_LIVE.get(env.PROJECT_LIVE.idFromName(orgId)) as unknown as { revalidate(): Promise<void> }).revalidate();
  } catch (error) {
    console.error("live_revalidate_failed", error instanceof Error ? error.name : "Error");
  }
}

/** GET /cloud/v1/connect/org/members. Every member sees the members; only the owner sees pending invites. */
export async function listMembers(env: Env, session: DashboardSession): Promise<Response> {
  const ctx = await scoped(env.DB, session);
  if (!ctx) return reconnect();
  const members =
    (
      await env.DB
        .prepare(
          `SELECT m.account_id, a.email, m.role, m.created_at AS joined_at
             FROM memberships m JOIN accounts a ON a.id = m.account_id
            WHERE m.org_id = ? ORDER BY (m.role = 'owner') DESC, m.created_at, m.account_id`,
        )
        .bind(ctx.scope.orgId)
        .all<{ account_id: string; email: string; role: string; joined_at: string }>()
    ).results ?? [];
  if (ctx.role !== "owner") return Response.json({ members });
  const invites =
    (
      await env.DB
        .prepare(
          `SELECT id, email, created_at, expires_at FROM org_invites
            WHERE org_id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at, id`,
        )
        .bind(ctx.scope.orgId, new Date().toISOString())
        .all<{ id: string; email: string; created_at: string; expires_at: string }>()
    ).results ?? [];
  return Response.json({ members, invites });
}

/** POST /cloud/v1/connect/org/invites. The link is returned once; only the token hash is stored. */
export async function createInvite(env: Env, session: DashboardSession, body: Record<string, unknown>, waiter?: Waiter): Promise<Response> {
  const ctx = await scoped(env.DB, session);
  if (!ctx) return reconnect();
  if (ctx.role !== "owner") return fail("not_owner", 403);
  const config = oauthConfig(env);
  if (!config) return fail("oauth_not_configured", 503);
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!email || email.length > MAX_EMAIL || !EMAIL_SHAPE.test(email)) return fail("invalid_email", 400);

  const { orgId, ownerAccountId } = ctx.scope;
  const now = new Date();
  const nowIso = now.toISOString();
  const own = await env.DB.prepare("SELECT 1 AS ok FROM accounts WHERE id = ? AND lower(email) = ?").bind(ownerAccountId, email).first();
  if (own) return fail("own_email", 409);
  const member = await env.DB
    .prepare("SELECT 1 AS ok FROM memberships m JOIN accounts a ON a.id = m.account_id WHERE m.org_id = ? AND lower(a.email) = ?")
    .bind(orgId, email)
    .first();
  if (member) return fail("already_member", 409);
  const pending = await env.DB
    .prepare("SELECT 1 AS ok FROM org_invites WHERE org_id = ? AND email = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?")
    .bind(orgId, email, nowIso)
    .first();
  if (pending) return fail("invite_pending", 409);
  const counts = await env.DB
    .prepare(
      `SELECT (SELECT COUNT(*) FROM memberships WHERE org_id = ?) AS members,
              (SELECT COUNT(*) FROM org_invites WHERE org_id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?) AS invites`,
    )
    .bind(orgId, orgId, nowIso)
    .first<{ members: number; invites: number }>();
  if (Number(counts?.members ?? 0) >= MAX_MEMBERS) return fail("member_cap", 409);
  if (Number(counts?.invites ?? 0) >= MAX_PENDING_INVITES) return fail("invite_cap", 409);

  const token = newInviteToken();
  const id = crypto.randomUUID();
  const expiresAt = new Date(now.getTime() + INVITE_TTL_MS).toISOString();
  const hash = await sha256Hex(token);
  await writeWithActivity(env, waiter, orgId, ownerAccountId, "ui.member.invite", `Invited ${maskEmail(email)}`, () => [
    env.DB
      .prepare(
        `INSERT INTO org_invites (id, org_id, email, role, token_hash, invited_by_account_id, created_at, expires_at)
         VALUES (?, ?, ?, 'member', ?, ?, ?, ?)`,
      )
      .bind(id, orgId, email, hash, ownerAccountId, nowIso, expiresAt),
  ]);
  return Response.json({ id, email, expires_at: expiresAt, link: `${config.dashboardOrigin}/invite#t=${token}` }, { headers: { "cache-control": "no-store" } });
}

/** POST /cloud/v1/connect/org/invites/revoke. */
export async function revokeInvite(env: Env, session: DashboardSession, body: Record<string, unknown>): Promise<Response> {
  const ctx = await scoped(env.DB, session);
  if (!ctx) return reconnect();
  if (ctx.role !== "owner") return fail("not_owner", 403);
  const id = typeof body.id === "string" ? body.id : "";
  if (!id) return fail("invite_not_found", 404);
  const result = await env.DB
    .prepare("UPDATE org_invites SET revoked_at = ? WHERE id = ? AND org_id = ? AND accepted_at IS NULL AND revoked_at IS NULL")
    .bind(new Date().toISOString(), id, ctx.scope.orgId)
    .run();
  if ((result.meta?.changes ?? 0) !== 1) return fail("invite_not_found", 404);
  return Response.json({ ok: true });
}

type InviteRow = { id: string; org_id: string; email: string; invited_by_account_id: string; org_name: string };

/** The invite for a link token while it is pending (not expired, revoked or accepted); null otherwise. */
async function findInvite(db: D1Database, token: string): Promise<InviteRow | null> {
  if (!token || token.length > 200) return null;
  return db
    .prepare(
      `SELECT i.id, i.org_id, i.email, i.invited_by_account_id, o.name AS org_name
         FROM org_invites i JOIN organizations o ON o.id = i.org_id
        WHERE i.token_hash = ? AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ?`,
    )
    .bind(await sha256Hex(token), new Date().toISOString())
    .first<InviteRow>();
}

/** GET /cloud/v1/connect/invites/peek?t=. No session: the 256-bit token is the credential, and only the org name and a masked email come back. */
export async function peekInvite(env: Env, url: URL): Promise<Response> {
  const invite = await findInvite(env.DB, url.searchParams.get("t") ?? "");
  if (!invite) return fail("invite_invalid", 404);
  return Response.json({ org_name: invite.org_name, email_masked: maskEmail(invite.email) }, { headers: { "cache-control": "no-store" } });
}

/** POST /cloud/v1/connect/invites/accept. Joins the session's Connection owner to the invite's org. */
export async function acceptInvite(env: Env, session: DashboardSession, body: Record<string, unknown>, waiter?: Waiter): Promise<Response> {
  const scope = await sessionScope(env.DB, session);
  if (!scope) return reconnect();
  const token = typeof body.token === "string" ? body.token : "";
  const invite = await findInvite(env.DB, token);
  if (!invite) return fail("invite_invalid", 404);
  const account = await env.DB.prepare("SELECT email FROM accounts WHERE id = ?").bind(scope.ownerAccountId).first<{ email: string }>();
  if (!account || account.email.toLowerCase() !== invite.email) return fail("invite_email_mismatch", 403, { email_masked: maskEmail(invite.email) });

  const nowIso = new Date().toISOString();
  const existing = await env.DB.prepare("SELECT 1 AS ok FROM memberships WHERE org_id = ? AND account_id = ?").bind(invite.org_id, scope.ownerAccountId).first();
  if (existing) {
    await env.DB.prepare("UPDATE org_invites SET accepted_at = ?, accepted_account_id = ? WHERE id = ? AND accepted_at IS NULL").bind(nowIso, scope.ownerAccountId, invite.id).run();
    return fail("already_member", 409);
  }
  const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM memberships WHERE org_id = ?").bind(invite.org_id).first<{ n: number }>();
  if (Number(count?.n ?? 0) >= MAX_MEMBERS) return fail("member_cap", 409);

  await writeWithActivity(env, waiter, invite.org_id, scope.ownerAccountId, "ui.member.join", `${account.email} joined`, () => [
    env.DB
      .prepare("INSERT INTO memberships (org_id, account_id, role, invited_by_account_id, created_at) VALUES (?, ?, 'member', ?, ?)")
      .bind(invite.org_id, scope.ownerAccountId, invite.invited_by_account_id, nowIso),
    env.DB.prepare("UPDATE org_invites SET accepted_at = ?, accepted_account_id = ? WHERE id = ?").bind(nowIso, scope.ownerAccountId, invite.id),
    env.DB.prepare("UPDATE connections SET active_org_id = ? WHERE id = ?").bind(invite.org_id, session.id),
  ]);
  return Response.json({ ok: true, org_id: invite.org_id, org_name: invite.org_name });
}

/** One batch: the membership, that Account's MCP tokens and codes for the org, and the dashboard sessions pointing at the org; then the DO closes their sockets. */
async function removeMembership(env: Env, waiter: Waiter | undefined, orgId: string, actorAccountId: string, targetAccountId: string, event: string, summary: string): Promise<void> {
  await writeWithActivity(env, waiter, orgId, actorAccountId, event, summary, () => [
    env.DB.prepare("DELETE FROM memberships WHERE org_id = ? AND account_id = ?").bind(orgId, targetAccountId),
    env.DB.prepare("DELETE FROM access_tokens WHERE org_id = ? AND account_id = ?").bind(orgId, targetAccountId),
    env.DB.prepare("DELETE FROM refresh_tokens WHERE org_id = ? AND account_id = ?").bind(orgId, targetAccountId),
    env.DB.prepare("DELETE FROM oauth_codes WHERE org_id = ? AND account_id = ?").bind(orgId, targetAccountId),
    env.DB
      .prepare("UPDATE connections SET active_org_id = NULL WHERE active_org_id = ? AND cf_connection_id IN (SELECT id FROM cf_connections WHERE owner_account_id = ?)")
      .bind(orgId, targetAccountId),
  ]);
  await revalidateLive(env, orgId);
}

/** POST /cloud/v1/connect/org/members/remove. */
export async function removeMember(env: Env, session: DashboardSession, body: Record<string, unknown>, waiter?: Waiter): Promise<Response> {
  const ctx = await scoped(env.DB, session);
  if (!ctx) return reconnect();
  if (ctx.role !== "owner") return fail("not_owner", 403);
  const accountId = typeof body.account_id === "string" ? body.account_id : "";
  const target = accountId
    ? await env.DB
        .prepare("SELECT m.role, a.email FROM memberships m JOIN accounts a ON a.id = m.account_id WHERE m.org_id = ? AND m.account_id = ?")
        .bind(ctx.scope.orgId, accountId)
        .first<{ role: string; email: string }>()
    : null;
  if (!target) return fail("not_a_member", 404);
  if (target.role === "owner") return fail("cannot_remove_owner", 409);
  await removeMembership(env, waiter, ctx.scope.orgId, ctx.scope.ownerAccountId, accountId, "ui.member.remove", `Removed ${target.email}`);
  return Response.json({ ok: true });
}

/** POST /cloud/v1/connect/org/leave. */
export async function leaveOrg(env: Env, session: DashboardSession, waiter?: Waiter): Promise<Response> {
  const ctx = await scoped(env.DB, session);
  if (!ctx) return reconnect();
  if (ctx.role === "owner") return fail("owner_cannot_leave", 409);
  const account = await env.DB.prepare("SELECT email FROM accounts WHERE id = ?").bind(ctx.scope.ownerAccountId).first<{ email: string }>();
  await removeMembership(env, waiter, ctx.scope.orgId, ctx.scope.ownerAccountId, ctx.scope.ownerAccountId, "ui.member.leave", `${account?.email ?? "A member"} left`);
  return Response.json({ ok: true });
}

/** POST /cloud/v1/connect/org/rename. */
export async function renameOrg(env: Env, session: DashboardSession, body: Record<string, unknown>, waiter?: Waiter): Promise<Response> {
  const ctx = await scoped(env.DB, session);
  if (!ctx) return reconnect();
  if (ctx.role !== "owner") return fail("not_owner", 403);
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > MAX_NAME || CONTROL_CHARS.test(name)) return fail("invalid_name", 400);
  await writeWithActivity(env, waiter, ctx.scope.orgId, ctx.scope.ownerAccountId, "ui.org.rename", `Renamed the organization to ${name}`, () => [
    env.DB.prepare("UPDATE organizations SET name = ? WHERE id = ?").bind(name, ctx.scope.orgId),
  ]);
  return Response.json({ ok: true, name });
}
