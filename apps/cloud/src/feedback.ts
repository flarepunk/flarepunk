// Support Modal ("Send feedback") delivery. The dashboard posts here from any backend mode: feedback is operator data,
// so it stays on this Worker while everything else about a Project lives in the user's runtime.
//
// The endpoint is unauthenticated by design — someone who cannot sign in still has to be able to report that. It is
// therefore rate-limited per client IP in memory, and it accepts the DASHBOARD_ORIGIN only (no credentials). The email
// is typed by the person and required, so a reply is possible. Nothing else about them is collected: the row has no
// account, connection or user-agent column at all, and no log line carries the message or the address.
//
// Recipient and sender are fixed server-side so the endpoint can never be used as an open relay.
import type { Env } from "./env.ts";

export const FEEDBACK_KINDS = ["feature", "support", "bug", "general"] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];
export const FEEDBACK_MAX = 2000;
export const EMAIL_MAX = 254;

const KIND_LABEL: Record<FeedbackKind, string> = {
  feature: "Feature request",
  support: "Support request",
  bug: "Bug report",
  general: "General feedback",
};

export type FeedbackInput = {
  kind: FeedbackKind;
  message: string;
  email: string;
  context: { project: string; page: string; viewport: string };
};

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+$/;

export function parseFeedback(body: Record<string, unknown>): FeedbackInput | null {
  const kind = String(body.kind ?? "");
  if (!(FEEDBACK_KINDS as readonly string[]).includes(kind)) return null;
  const message = String(body.message ?? "").trim();
  if (!message || message.length > FEEDBACK_MAX) return null;
  const email = String(body.email ?? "").trim();
  if (!email || email.length > EMAIL_MAX || !EMAIL_SHAPE.test(email)) return null;
  const raw = (body.context && typeof body.context === "object" ? body.context : {}) as Record<string, unknown>;
  const clip = (value: unknown, max = 300) => String(value ?? "").slice(0, max);
  return {
    kind: kind as FeedbackKind,
    message,
    email,
    context: { project: clip(raw.project, 120), page: clip(raw.page), viewport: clip(raw.viewport, 40) },
  };
}

export function feedbackEmail(input: FeedbackInput): { subject: string; text: string; html: string } {
  const label = KIND_LABEL[input.kind];
  const firstLine = input.message.split("\n")[0]!.slice(0, 60);
  const subject = `[Flarepunk] ${label} from ${input.email}: ${firstLine}`;
  const rows: [string, string][] = [
    ["Type", label],
    ["From", input.email],
    ["Project", input.context.project || "—"],
    ["Page", input.context.page || "—"],
    ["Viewport", input.context.viewport || "—"],
  ];
  const text = `${input.message}\n\n---\n${rows.map(([k, v]) => `${k}: ${v}`).join("\n")}\n`;
  const html =
    `<div style="font-family:Inter,system-ui,sans-serif;font-size:14px;color:#15101d">` +
    `<p style="white-space:pre-wrap;margin:0 0 20px">${escapeHtml(input.message)}</p>` +
    `<table style="border-collapse:collapse;font-size:12px;color:#625673">` +
    rows.map(([k, v]) => `<tr><td style="padding:2px 12px 2px 0;font-weight:600">${k}</td><td>${escapeHtml(v)}</td></tr>`).join("") +
    `</table></div>`;
  return { subject, text, html };
}

// Best-effort per-isolate throttle (same approach as the runtime's rate limiter): 5 sends / 10 min / IP. A Worker
// isolate is short-lived, so this is a speed bump, not a quota — the stored rows are the record of abuse.
const WINDOW_MS = 10 * 60 * 1000;
const PER_WINDOW = 5;
const hits = new Map<string, { count: number; reset: number }>();

export function allowFeedback(key: string, now = Date.now()): boolean {
  const hit = hits.get(key);
  if (!hit || hit.reset < now) {
    hits.set(key, { count: 1, reset: now + WINDOW_MS });
    return true;
  }
  hit.count += 1;
  return hit.count <= PER_WINDOW;
}

/** The caller's IP for rate limiting. Cloudflare sets this header on every request to a Worker. */
export function clientIp(request: Request): string {
  return request.headers.get("cf-connecting-ip")?.trim() || "unknown";
}

export async function handleFeedback(request: Request, env: Env, now = Date.now()): Promise<Response> {
  if (!allowFeedback(clientIp(request), now)) return Response.json({ error: "rate_limited" }, { status: 429 });
  let body: Record<string, unknown>;
  try {
    const parsed = (await request.json()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return Response.json({ error: "invalid_input" }, { status: 400 });
    body = parsed as Record<string, unknown>;
  } catch {
    return Response.json({ error: "invalid_input" }, { status: 400 });
  }
  const input = parseFeedback(body);
  if (!input) return Response.json({ error: "invalid_input" }, { status: 400 });
  return sendFeedback(env, input);
}

// Store first, then email. The D1 row is the source of truth: once it's saved the person's feedback is never lost, so an
// email failure is recorded on the row (email_status = failed) and the caller still gets 200.
export async function sendFeedback(env: Env, input: FeedbackInput): Promise<Response> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare(
    "INSERT INTO feedback (id, kind, message, user_email, project, page, viewport, email_status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)",
  )
    .bind(
      id,
      input.kind,
      input.message,
      input.email,
      input.context.project || null,
      input.context.page || null,
      input.context.viewport || null,
      now,
      now,
    )
    .run();

  const mark = (status: "sent" | "failed", messageId: string | null, error: string | null) =>
    env.DB.prepare("UPDATE feedback SET email_status = ?, email_message_id = ?, email_error = ?, updated_at = ? WHERE id = ?")
      .bind(status, messageId, error, new Date().toISOString(), id)
      .run();

  // Each operator sets its own recipient and sender. With no binding or no addresses, feedback is stored but not emailed.
  const to = env.SUPPORT_EMAIL_TO?.trim();
  const from = env.SUPPORT_EMAIL_FROM?.trim();
  if (!env.SUPPORT_EMAIL || !to || !from) {
    console.error("feedback_email_not_configured", id);
    await mark("failed", null, "not_configured");
    return Response.json({ ok: true, id, emailed: false });
  }
  const { subject, text, html } = feedbackEmail(input);
  try {
    const result = await env.SUPPORT_EMAIL.send({
      to,
      from: { email: from, name: "Flarepunk Feedback" },
      replyTo: input.email,
      subject,
      text: `${text}Feedback ID: ${id}\n`,
      html,
    });
    await mark("sent", result.messageId, null);
    return Response.json({ ok: true, id, emailed: true });
  } catch (error) {
    // Codes only: the failure message can quote the request, and the request holds the person's address.
    const code = (error as { code?: string }).code ?? "send_failed";
    console.error("feedback_send_failed", id, code);
    await mark("failed", null, code.slice(0, 200));
    return Response.json({ ok: true, id, emailed: false });
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
