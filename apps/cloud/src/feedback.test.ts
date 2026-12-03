import type { Env } from "./env.ts";
import { allowFeedback, feedbackEmail, parseFeedback, sendFeedback } from "./feedback.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const ctx = { page: "/", project: "acme-web", userAgent: "UA", viewport: "1440x900" };

assert(parseFeedback({ kind: "nope", message: "hi" }) === null, "rejects unknown kind");
assert(parseFeedback({ kind: "bug", message: "   " }) === null, "rejects blank message");
assert(parseFeedback({ kind: "bug", message: "x".repeat(2001) }) === null, "rejects >2000 chars");
const parsed = parseFeedback({ kind: "support", message: "  Deploy stuck  ", context: ctx });
assert(parsed?.message === "Deploy stuck" && parsed.kind === "support", "parses and trims");

const mail = feedbackEmail(parsed!, { email: "a@b.co", accountId: "acc", scriptName: null, connectionId: null });
assert(mail.subject === "[Flarepunk] Support request from a@b.co: Deploy stuck", `subject: ${mail.subject}`);
const xss = feedbackEmail({ ...parsed!, message: "<script>" }, { email: null, accountId: null, scriptName: null, connectionId: null });
assert(!xss.html.includes("<script>") && xss.html.includes("&lt;script&gt;"), "escapes html");

for (let i = 0; i < 5; i += 1) assert(allowFeedback("k", 0), "allows first five");
assert(!allowFeedback("k", 0), "blocks sixth");

type Call = { sql: string; args: unknown[] };
function fakeDb() {
  const calls: Call[] = [];
  const db = { prepare: (sql: string) => ({ bind: (...args: unknown[]) => ({ run: async () => (calls.push({ sql, args }), { success: true }) }) }) };
  return { calls, db };
}
const who = { email: "a@b.co", accountId: "acc", scriptName: null, connectionId: "cf1" };

let sent: Record<string, unknown> | null = null;
const okDb = fakeDb();
const mailVars = { SUPPORT_EMAIL_TO: "support@example.com", SUPPORT_EMAIL_FROM: "no-reply@example.com" };
const env = { DB: okDb.db, ...mailVars, SUPPORT_EMAIL: { send: async (m: Record<string, unknown>) => ((sent = m), { messageId: "m1" }) } } as unknown as Env;
const ok = await sendFeedback(env, parsed!, who, "s1");
assert(ok.status === 200, "sends");
assert(sent!.to === "support@example.com" && sent!.replyTo === "a@b.co", "fixed recipient, reply-to user");
assert((sent!.from as { email: string }).email === "no-reply@example.com", "sends from no-reply");
assert(okDb.calls[0]!.sql.startsWith("INSERT INTO feedback") && okDb.calls[0]!.args.includes("Deploy stuck"), "stores before sending");
assert(okDb.calls[0]!.args.includes("UA"), "stores user agent");
assert(okDb.calls[1]!.args[0] === "sent" && okDb.calls[1]!.args[1] === "m1", "marks sent with message id");

const failDb = fakeDb();
const failing = { DB: failDb.db, ...mailVars, SUPPORT_EMAIL: { send: async () => { throw Object.assign(new Error("nope"), { code: "E_SENDER_NOT_VERIFIED" }); } } } as unknown as Env;
const failed = await sendFeedback(failing, parsed!, who, "s2");
const failedBody = (await failed.json()) as { ok: boolean; emailed: boolean };
assert(failed.status === 200 && failedBody.ok && !failedBody.emailed, "stored feedback still succeeds when email fails");
assert(failDb.calls[1]!.args[0] === "failed" && String(failDb.calls[1]!.args[2]).startsWith("E_SENDER_NOT_VERIFIED"), "marks failed with code");

const noBindingDb = fakeDb();
const missing = await sendFeedback({ DB: noBindingDb.db } as unknown as Env, parsed!, who, "s3");
assert(missing.status === 200 && noBindingDb.calls[1]!.args[2] === "not_configured", "stores even without binding");

let leaked = false;
const noAddrDb = fakeDb();
const noAddr = { DB: noAddrDb.db, SUPPORT_EMAIL: { send: async () => ((leaked = true), { messageId: "x" }) } } as unknown as Env;
const unaddressed = await sendFeedback(noAddr, parsed!, who, "s4");
assert(unaddressed.status === 200 && !leaked && noAddrDb.calls[1]!.args[2] === "not_configured", "no send without SUPPORT_EMAIL_TO/FROM");

console.log("feedback tests passed");
