// Daily cleanup (cron in wrangler.json). Keeps only rows still needed to run: expired grants, sessions and invites go,
// and the activity feed is capped at ACTIVITY_DAYS. Each org keeps its newest activity row so `seq` never restarts.

export const ACTIVITY_DAYS = 90;
const SESSION_IDLE_MS = 12 * 60 * 60 * 1000;
const SESSION_ABSOLUTE_MS = 7 * 24 * 60 * 60 * 1000;

export async function purgeExpired(db: D1Database, now = Date.now()): Promise<void> {
  const iso = new Date(now).toISOString();
  const idle = new Date(now - SESSION_IDLE_MS).toISOString();
  const absolute = new Date(now - SESSION_ABSOLUTE_MS).toISOString();
  const activity = new Date(now - ACTIVITY_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const stale = "SELECT id FROM connections WHERE updated_at < ? OR created_at < ?";
  await db.batch([
    db.prepare("DELETE FROM oauth_pending WHERE expires_at < ?").bind(iso),
    db.prepare("DELETE FROM oauth_codes WHERE expires_at < ?").bind(iso),
    db.prepare("DELETE FROM access_tokens WHERE expires_at < ?").bind(iso),
    db.prepare("DELETE FROM refresh_tokens WHERE expires_at < ?").bind(iso),
    db.prepare("DELETE FROM org_invites WHERE accepted_at IS NULL AND (revoked_at IS NOT NULL OR expires_at < ?)").bind(iso),
    // An accepted invite is history; the membership row already names the account, so the address is not kept twice.
    db.prepare("UPDATE org_invites SET email = '' WHERE accepted_at IS NOT NULL AND email <> ''"),
    db.prepare(`DELETE FROM infra_cache WHERE connection_id IN (${stale})`).bind(idle, absolute),
    db.prepare(`DELETE FROM connections WHERE id IN (${stale})`).bind(idle, absolute),
    db
      .prepare("DELETE FROM activity WHERE created_at < ? AND seq < (SELECT MAX(a.seq) FROM activity a WHERE a.org_id = activity.org_id)")
      .bind(activity),
  ]);
}
