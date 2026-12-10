import type { Env } from "./env.ts";
import { cors } from "./index.ts";
import { allowFeedback, feedbackEmail, handleFeedback, parseFeedback, sendFeedback } from "./feedback.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// The endpoint is unauthenticated, so the email is typed by the person and required: it is the only way to reply.
assert(parseFeedback({ kind: "nope", message: "hi", email: "a@b.co" }) === null, "rejects unknown kind");
assert(parseFeedback({ kind: "bug", message: "   ", email: "a@b.co" }) === null, "rejects blank message");
assert(parseFeedback({ kind: "bug", message: "x".repeat(2001), email: "a@b.co" }) === null, "rejects >2000 chars");
assert(parseFeedback({ kind: "bug", message: "hi" }) === null, "rejects a missing email");
assert(parseFeedback({ kind: "bug", message: "hi", email: "   " }) === null, "rejects a blank email");
assert(parseFeedback({ kind: "bug", message: "hi", email: "not-an-address" }) === null, "rejects a malformed email");
assert(parseFeedback({ kind: "bug", message: "hi", email: `${"x".repeat(250)}@b.co` }) === null, "rejects an over-long email");
const parsed = parseFeedback({ kind: "support", message: "  Deploy stuck  ", email: " a@b.co ", context: { page: "/", project: "acme-web", viewport: "1440x900" } });
assert(parsed?.message === "Deploy stuck" && parsed.kind === "support" && parsed.email === "a@b.co", "parses and trims");

const mail = feedbackEmail(parsed!);
assert(mail.subject === "[Flarepunk] Support request from a@b.co: Deploy stuck", `subject: ${mail.subject}`);
assert(mail.text.includes("Deploy stuck") && mail.text.includes("a@b.co"), "email carries the message and the address");
assert(!mail.text.includes("Account") && !mail.text.includes("Browser"), "no account id and no user agent in the email");
const xss = feedbackEmail({ ...parsed!, message: "<script>" });
assert(!xss.html.includes("<script>") && xss.html.includes("&lt;script&gt;"), "escapes html");

for (let i = 0; i < 5; i += 1) assert(allowFeedback("k", 0), "allows first five");
assert(!allowFeedback("k", 0), "blocks sixth");
assert(allowFeedback("k", 10 * 60 * 1000 + 1), "allows again after the window");

type Call = { sql: string; args: unknown[] };
function fakeDb() {
  const calls: Call[] = [];
  const db = { prepare: (sql: string) => ({ bind: (...args: unknown[]) => ({ run: async () => (calls.push({ sql, args }), { success: true }) }) }) };
  return { calls, db };
}

const mailVars = { SUPPORT_EMAIL_TO: "support@example.com", SUPPORT_EMAIL_FROM: "no-reply@example.com" };

// Stored columns: the operator keeps the message and the address the person typed, and nothing else about them.
let sent: Record<string, unknown> | null = null;
const okDb = fakeDb();
const env = { DB: okDb.db, ...mailVars, SUPPORT_EMAIL: { send: async (m: Record<string, unknown>) => ((sent = m), { messageId: "m1" }) } } as unknown as Env;
const ok = await sendFeedback(env, parsed!);
assert(ok.status === 200, "sends");
assert(sent!.to === "support@example.com" && sent!.replyTo === "a@b.co", "fixed recipient, reply-to the person");
assert((sent!.from as { email: string }).email === "no-reply@example.com", "sends from no-reply");
const insert = okDb.calls[0]!;
assert(insert.sql.startsWith("INSERT INTO feedback") && insert.args.includes("Deploy stuck"), "stores before sending");
assert(insert.args[3] === "a@b.co", "stores the typed email");
assert(!insert.args.includes("UA"), "does not store a user agent");
for (const column of ["account_id", "cf_connection_id", "user_agent", "user_name"]) {
  assert(!insert.sql.includes(column), `the feedback row has no ${column} column`);
}
assert(okDb.calls[1]!.args[0] === "sent" && okDb.calls[1]!.args[1] === "m1", "marks sent with message id");

const failDb = fakeDb();
const failing = { DB: failDb.db, ...mailVars, SUPPORT_EMAIL: { send: async () => { throw Object.assign(new Error("nope"), { code: "E_SENDER_NOT_VERIFIED" }); } } } as unknown as Env;
const failed = await sendFeedback(failing, parsed!);
const failedBody = (await failed.json()) as { ok: boolean; emailed: boolean };
assert(failed.status === 200 && failedBody.ok && !failedBody.emailed, "stored feedback still succeeds when email fails");
assert(failDb.calls[1]!.args[0] === "failed" && failDb.calls[1]!.args[2] === "E_SENDER_NOT_VERIFIED", "marks failed with the code");

const noBindingDb = fakeDb();
const missing = await sendFeedback({ DB: noBindingDb.db } as unknown as Env, parsed!);
assert(missing.status === 200 && noBindingDb.calls[1]!.args[2] === "not_configured", "stores even without binding");

let leaked = false;
const noAddrDb = fakeDb();
const noAddr = { DB: noAddrDb.db, SUPPORT_EMAIL: { send: async () => ((leaked = true), { messageId: "x" }) } } as unknown as Env;
const unaddressed = await sendFeedback(noAddr, parsed!);
assert(unaddressed.status === 200 && !leaked && noAddrDb.calls[1]!.args[2] === "not_configured", "no send without SUPPORT_EMAIL_TO/FROM");

// No log line may carry the message or the address: a Worker's logs are operator-visible and long-lived.
const logged: string[] = [];
const realError = console.error;
const realLog = console.log;
const realWarn = console.warn;
const capture = (...args: unknown[]) => void logged.push(args.map((arg) => String(arg)).join(" "));
console.error = capture;
console.log = capture;
console.warn = capture;
try {
  const quietDb = fakeDb();
  const quiet = { DB: quietDb.db, ...mailVars, SUPPORT_EMAIL: { send: async () => { throw Object.assign(new Error(`rejected a@b.co: Deploy stuck`), { code: "E_REJECTED" }); } } } as unknown as Env;
  await sendFeedback(quiet, parsed!);
  await sendFeedback({ DB: fakeDb().db } as unknown as Env, parsed!);
  await handleFeedback(new Request("https://cloud.example.com/cloud/v1/feedback", { method: "POST", body: "{oops" }), quiet);
} finally {
  console.error = realError;
  console.log = realLog;
  console.warn = realWarn;
}
assert(logged.length > 0, "the failure paths do log something");
for (const line of logged) {
  assert(!line.includes("Deploy stuck"), `log line carries the message: ${line}`);
  assert(!line.includes("a@b.co"), `log line carries the email: ${line}`);
}

// The handler: no auth, per-IP throttle, 400 for a body that cannot be used.
function post(body: unknown, ip = "203.0.113.7"): Request {
  return new Request("https://cloud.example.com/cloud/v1/feedback", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify(body),
  });
}
const handlerDb = fakeDb();
const handlerEnv = { DB: handlerDb.db, ...mailVars, SUPPORT_EMAIL: { send: async () => ({ messageId: "m2" }) } } as unknown as Env;
const accepted = await handleFeedback(post({ kind: "bug", message: "stuck", email: "a@b.co" }), handlerEnv, 0);
assert(accepted.status === 200, "accepts without any authorization header");
assert(handlerDb.calls.length === 2, "stored and marked");
const noEmail = await handleFeedback(post({ kind: "bug", message: "stuck" }, "203.0.113.8"), handlerEnv, 0);
assert(noEmail.status === 400, "rejects a missing email");
const badJson = await handleFeedback(new Request("https://cloud.example.com/cloud/v1/feedback", { method: "POST", headers: { "cf-connecting-ip": "203.0.113.9" }, body: "{" }), handlerEnv, 0);
assert(badJson.status === 400, "rejects malformed json");
let limited = 0;
for (let i = 0; i < 6; i += 1) {
  const response = await handleFeedback(post({ kind: "bug", message: "stuck", email: "a@b.co" }, "203.0.113.10"), handlerEnv, 0);
  if (response.status === 429) limited += 1;
}
assert(limited === 1, `sixth request from one IP is the only 429 (got ${limited})`);

// CORS: the dashboard origin only, and never credentials.
const corsEnv = { DASHBOARD_ORIGIN: "https://app.flarepunk.com" } as unknown as Env;
const allowed = cors(new Request("https://cloud.example.com/cloud/v1/feedback", { headers: { origin: "https://app.flarepunk.com" } }), corsEnv, Response.json({ ok: true }));
assert(allowed.headers.get("access-control-allow-origin") === "https://app.flarepunk.com", "allows the dashboard origin");
assert(allowed.headers.get("access-control-allow-credentials") === null, "never allows credentials");
const other = cors(new Request("https://cloud.example.com/cloud/v1/feedback", { headers: { origin: "https://evil.example" } }), corsEnv, Response.json({ ok: true }));
assert(other.headers.get("access-control-allow-origin") === null, "no CORS headers for another origin");
const anonymous = cors(new Request("https://cloud.example.com/cloud/v1/feedback"), corsEnv, Response.json({ ok: true }));
assert(anonymous.headers.get("access-control-allow-origin") === null, "no CORS headers without an origin");

console.log("feedback tests passed");
