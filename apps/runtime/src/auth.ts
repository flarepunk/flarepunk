import type { Role } from "@flarepunk/core";
import { bytesFromBase64url, equal, randomToken, sha256 } from "./crypto.ts";
import type { Env } from "./env.ts";

export type Identity = { subject: string; role: Role };

type Header = { alg?: string; kid?: string };
type Claims = { exp?: number; iss?: string; aud?: string | string[]; email?: string; sub?: string };

const certs = new Map<string, { keys: (JsonWebKey & { kid?: string })[]; expires: number }>();

export async function authenticate(request: Request, env: Env): Promise<Identity | null> {
  if (isLocal(request, env)) return { subject: "local", role: "owner" };
  const bearer = bearerToken(request);
  if (bearer) {
    const row = await env.DB.prepare(
      "SELECT subject, expires_at FROM access_tokens WHERE token_hash = ?",
    )
      .bind(await sha256(bearer))
      .first<{ subject: string; expires_at: string }>();
    if (!row || row.expires_at <= new Date().toISOString()) return null;
    return member(env, row.subject);
  }
  const assertion = request.headers.get("cf-access-jwt-assertion");
  if (!assertion || !env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return null;
  const subject = await accessSubject(assertion, env.ACCESS_TEAM_DOMAIN, env.ACCESS_AUD);
  if (!subject) return null;
  return member(env, subject);
}

export function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const [scheme, token] = header.split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !token) return null;
  return token;
}

function isLocal(request: Request, env: Env): boolean {
  if (env.ALLOW_INSECURE_LOCAL !== "1") return false;
  const host = new URL(request.url).hostname;
  return host === "localhost" || host === "127.0.0.1";
}

async function member(env: Env, subject: string): Promise<Identity | null> {
  const row = await env.DB.prepare("SELECT role FROM members WHERE subject = ?")
    .bind(subject)
    .first<{ role: Role }>();
  if (!row) return null;
  return { subject, role: row.role };
}

async function accessSubject(jwt: string, team: string, audience: string): Promise<string | null> {
  const [encodedHeader, encodedPayload, encodedSignature] = jwt.split(".");
  if (!encodedHeader || !encodedPayload || !encodedSignature) return null;
  const header = JSON.parse(new TextDecoder().decode(bytesFromBase64url(encodedHeader))) as Header;
  const payload = JSON.parse(new TextDecoder().decode(bytesFromBase64url(encodedPayload))) as Claims;
  if (header.alg !== "RS256" || !header.kid) return null;
  if (!payload.exp || payload.exp * 1000 <= Date.now()) return null;
  if (payload.iss !== `https://${team}.cloudflareaccess.com`) return null;
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audiences.includes(audience)) return null;
  const key = await jwk(team, header.kid);
  if (!key) return null;
  const cryptoKey = await crypto.subtle.importKey("jwk", key, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
    "verify",
  ]);
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    bytesFromBase64url(encodedSignature),
    new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`),
  );
  if (!valid) return null;
  return payload.email || payload.sub || null;
}

async function jwk(team: string, kid: string): Promise<JsonWebKey | null> {
  const cached = certs.get(team);
  const now = Date.now();
  let keys = cached && cached.expires > now ? cached.keys : null;
  if (!keys) {
    const response = await fetch(`https://${team}.cloudflareaccess.com/cdn-cgi/access/certs`);
    if (!response.ok) return null;
    const body = (await response.json()) as { keys?: (JsonWebKey & { kid?: string })[] };
    keys = body.keys ?? [];
    certs.set(team, { keys, expires: now + 60 * 60 * 1000 });
  }
  return keys.find((key) => key.kid === kid) ?? null;
}

export async function bootstrap(request: Request, env: Env): Promise<Response> {
  const token = bearerToken(request);
  if (!token || !env.BOOTSTRAP_TOKEN || !equal(token, env.BOOTSTRAP_TOKEN)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  const existing = await env.DB.prepare("SELECT COUNT(*) AS count FROM members").first<{ count: number }>();
  if ((existing?.count ?? 0) > 0) return Response.json({ error: "already_bootstrapped" }, { status: 409 });
  const body = (await request.json()) as { subject?: string };
  const subject = body.subject?.trim();
  if (!subject) return Response.json({ error: "invalid_input" }, { status: 400 });
  const now = new Date().toISOString();
  const access = randomToken();
  await env.DB.prepare("INSERT INTO members (subject, role, created_at) VALUES (?, 'owner', ?)").bind(subject, now).run();
  await env.DB.prepare(
    "INSERT INTO access_tokens (token_hash, subject, expires_at, created_at) VALUES (?, ?, ?, ?)",
  )
    .bind(await sha256(access), subject, new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString(), now)
    .run();
  return Response.json({ token: access, subject });
}
