import type { Env } from "./env.ts";

// Support Modal ("Send feedback") delivery. The dashboard posts with the session cookie; the
// Cloud Worker emails the team via the Cloudflare Email Service `send_email` binding.
// Recipient and sender are fixed server-side so the endpoint can never be used as an open relay.

export const FEEDBACK_KINDS = ["feature", "support", "bug", "general"] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];
export const FEEDBACK_MAX = 2000;

const KIND_LABEL: Record<FeedbackKind, string> = {
  feature: "Feature request",
  support: "Support request",
  bug: "Bug report",
  general: "General feedback",
};


export type FeedbackSender = {
  email: string | null;
  accountId: string | null;
  scriptName: string | null;
  connectionId: string | null;
};

export type FeedbackInput = {
  kind: FeedbackKind;
  message: string;
  context: { page: string; project: string; userAgent: string; viewport: string };
};

export function parseFeedback(body: Record<string, unknown>): FeedbackInput | null {
  const kind = String(body.kind ?? "");
  if (!(FEEDBACK_KINDS as readonly string[]).includes(kind)) return null;
  const message = String(body.message ?? "").trim();
  if (!message || message.length > FEEDBACK_MAX) return null;
  const raw = (body.context && typeof body.context === "object" ? body.context : {}) as Record<string, unknown>;
  const clip = (value: unknown, max = 300) => String(value ?? "").slice(0, max);
  return {
    kind: kind as FeedbackKind,
    message,
    context: { page: clip(raw.page), project: clip(raw.project, 120), userAgent: clip(raw.userAgent), viewport: clip(raw.viewport, 40) },
  };
}

export function feedbackEmail(input: FeedbackInput, sender: FeedbackSender): { subject: string; text: string; html: string } {
  const label = KIND_LABEL[input.kind];
  const who = sender.email || "Unknown user";
  const firstLine = input.message.split("\n")[0]!.slice(0, 60);
  const subject = `[Flarepunk] ${label} from ${who}: ${firstLine}`;
  const rows: [string, string][] = [
    ["Type", label],
    ["From", sender.email || "—"],
    ["Account", sender.accountId || "—"],
    ["Project", input.context.project || sender.scriptName || "—"],
    ["Page", input.context.page || "—"],
    ["Viewport", input.context.viewport || "—"],
    ["Browser", input.context.userAgent || "—"],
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

// Best-effort per-isolate throttle (same approach as the OAuth callback limiter): 5 sends / 10 min / session.
const WINDOW_MS = 10 * 60 * 1000;
const hits = new Map<string, { count: number; reset: number }>();
export function allowFeedback(key: string, now = Date.now()): boolean {
  const hit = hits.get(key);
  if (!hit || hit.reset < now) {
    hits.set(key, { count: 1, reset: now + WINDOW_MS });
    return true;
  }
  hit.count += 1;
  return hit.count <= 5;
}

// Store first, then email. The D1 row is the source of truth: once it's saved the user's feedback is
// never lost, so an email failure is logged on the row (email_status = failed) and the user still gets 200.
export async function sendFeedback(env: Env, input: FeedbackInput, sender: FeedbackSender, key: string): Promise<Response> {
  if (!allowFeedback(key)) return Response.json({ error: "rate_limited" }, { status: 429 });
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare(
    "INSERT INTO feedback (id, kind, message, user_email, account_id, cf_connection_id, project, page, viewport, user_agent, email_status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)",
  )
    .bind(
      id,
      input.kind,
      input.message,
      sender.email,
      sender.accountId,
      sender.connectionId,
      input.context.project || sender.scriptName || null,
      input.context.page || null,
      input.context.viewport || null,
      input.context.userAgent || null,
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
  const { subject, text, html } = feedbackEmail(input, sender);
  const replyTo = sender.email && /^[^\s@]+@[^\s@]+$/.test(sender.email) ? sender.email : undefined;
  try {
    const result = await env.SUPPORT_EMAIL.send({
      to,
      from: { email: from, name: "Flarepunk Feedback" },
      replyTo,
      subject,
      text: `${text}Feedback ID: ${id}\n`,
      html,
    });
    await mark("sent", result.messageId, null);
    return Response.json({ ok: true, id, emailed: true });
  } catch (error) {
    const code = (error as { code?: string }).code ?? "send_failed";
    console.error("feedback_send_failed", id, code, error instanceof Error ? error.message : "error");
    await mark("failed", null, `${code}: ${error instanceof Error ? error.message : "error"}`.slice(0, 500));
    return Response.json({ ok: true, id, emailed: false });
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
