// Daily cleanup on the runtime's own cron, next to the grant refresh (ported from apps/cloud/src/retention.ts).
// Only rows that nothing needs any more go: expired OAuth codes and tokens, a spent WebSocket ticket, expired rate-limit
// counters, expired remembered devices and their outstanding challenges, and activity older than ACTIVITY_DAYS. The
// newest activity row is always kept so `seq` never restarts.
import { WS_TICKET } from "./connect/session.ts";

export const ACTIVITY_DAYS = 90;

export async function purgeExpired(db: D1Database, now = Date.now()): Promise<void> {
  const iso = new Date(now).toISOString();
  const activity = new Date(now - ACTIVITY_DAYS * 24 * 60 * 60 * 1000).toISOString();
  await db.batch([
    db.prepare("DELETE FROM oauth_codes WHERE expires_at < ?").bind(iso),
    db.prepare("DELETE FROM access_tokens WHERE expires_at < ?").bind(iso),
    db.prepare("DELETE FROM refresh_tokens WHERE expires_at < ?").bind(iso),
    // A ticket is stored as `<sha256 hex>:<expires at ISO>`; only the timestamp half is compared.
    db.prepare("DELETE FROM settings WHERE key = ? AND substr(value, instr(value, ':') + 1) < ?").bind(WS_TICKET, iso),
    // A remembered device slides 30 days out on every use; past that it is dead, and so is its outstanding challenge
    // (`device_challenge:<id>`, stored the same `<sha256 hex>:<expires at ISO>` way).
    db.prepare("DELETE FROM device_keys WHERE expires_at < ?").bind(iso),
    db.prepare("DELETE FROM settings WHERE key LIKE 'device_challenge:%' AND substr(value, instr(value, ':') + 1) < ?").bind(iso),
    db.prepare("DELETE FROM rate_limits WHERE reset_at < ?").bind(now),
    db.prepare("DELETE FROM activity WHERE created_at < ? AND seq < (SELECT MAX(seq) FROM activity)").bind(activity),
  ]);
}
