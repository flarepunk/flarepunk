// Durable rate limits. The runtime is on a public URL and holds the user's grant, so a per-isolate counter is not a
// limit: every counter is a row in D1 `rate_limits` (key, count, reset_at) bumped by one atomic upsert.
//
// A counter is keyed by route and caller. The IP counter always applies; the subject counter applies when the request
// already carries a runtime bearer, so one signed-in browser cannot spend another caller's budget. Both must be under
// the limit. The (limit + 1)th request inside a window is the first one refused.
import type { Env } from "./env.ts";

export type RateLimitRule = { limit: number; windowMs: number };

export const RATE_LIMITS = {
  install: { limit: 10, windowMs: 60_000 },
  exchange: { limit: 10, windowMs: 60_000 },
  renew: { limit: 10, windowMs: 60_000 },
  // Remember this device: register, challenge, session and revoke share one budget, per IP and per subject.
  device: { limit: 10, windowMs: 60_000 },
  register: { limit: 10, windowMs: 60_000 },
  authorize: { limit: 10, windowMs: 60_000 },
  token: { limit: 10, windowMs: 60_000 },
  wsTicket: { limit: 10, windowMs: 60_000 },
  update: { limit: 5, windowMs: 60_000 },
} as const satisfies Record<string, RateLimitRule>;

export type RateLimitRoute = keyof typeof RATE_LIMITS;

/** True when the caller is still inside its window; false means the caller is over the limit. */
export async function allow(
  env: Env,
  route: RateLimitRoute,
  request: Request,
  subject?: string | null,
): Promise<boolean> {
  const rule = RATE_LIMITS[route];
  const now = Date.now();
  const keys = [`ip:${route}:${clientIp(request)}`];
  if (subject) keys.push(`sub:${route}:${subject}`);
  for (const key of keys) {
    if (!(await hit(env, key, rule, now))) return false;
  }
  return true;
}

export function clientIp(request: Request): string {
  return request.headers.get("cf-connecting-ip") ?? "unknown";
}

/**
 * One atomic upsert: the row is created on the first hit and reset in place once its window has passed.
 * A database error allows the request: `/install` is the request that creates this table, so failing closed would
 * lock a fresh runtime out of its own install. The limit is hardening, the bearer check is the authentication.
 */
async function hit(env: Env, key: string, rule: RateLimitRule, now: number): Promise<boolean> {
  const resetAt = now + rule.windowMs;
  try {
    const row = await env.DB.prepare(
      `INSERT INTO rate_limits (key, count, reset_at) VALUES (?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN rate_limits.reset_at <= ? THEN 1 ELSE rate_limits.count + 1 END,
         reset_at = CASE WHEN rate_limits.reset_at <= ? THEN ? ELSE rate_limits.reset_at END
       RETURNING count`,
    )
      .bind(key, resetAt, now, now, resetAt)
      .first<{ count: number }>();
    return Number(row?.count ?? 0) <= rule.limit;
  } catch {
    return true;
  }
}
