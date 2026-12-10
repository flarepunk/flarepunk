import {
  bindingId,
  coversDomain,
  dnsKind,
  domainOfAddress,
  hourBars,
  metricDomainMatch,
  normalizeRecord,
  recordState,
  senderDomains,
  statusCounts,
} from "./email.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

assertEqual(bindingId("EMAIL"), "EMAIL", "binding variable id");
assertEqual(bindingId("send_email"), "send_email", "snake id");
assertEqual(bindingId("../etc"), null, "path id rejected");
assertEqual(bindingId("abc?x=1"), null, "query id rejected");
assertEqual(bindingId(""), null, "empty id rejected");
assertEqual(bindingId(12), null, "non-string id rejected");

assertEqual(domainOfAddress("noreply@example.com"), "example.com", "plain address");
assertEqual(domainOfAddress("Mark <mark@sub.example.com>"), "sub.example.com", "display name address");
assertEqual(domainOfAddress("not-an-address"), null, "missing @ rejected");
assertEqual(domainOfAddress("@example.com"), null, "empty local part rejected");
assertEqual(domainOfAddress("mark@localhost"), null, "single label rejected");

const domains = senderDomains(["a@example.com", "b@example.com", "c@other.test", "nope"]);
assertEqual(domains.length, 2, "unique sender domains");
assert(domains.includes("example.com") && domains.includes("other.test"), "sender domain values");

assert(coversDomain("example.com", "example.com"), "exact domain covered");
assert(coversDomain("*.example.com", "example.com"), "wildcard covers base");
assert(coversDomain("*.example.com", "mail.example.com"), "wildcard covers child");
assert(!coversDomain("*.example.com", "example.org"), "wildcard does not cover another zone");
assert(!coversDomain("mail.example.com", "example.com"), "exact subdomain does not cover base");

assertEqual(dnsKind({ type: "MX", content: "route1.mx.cloudflare.net" }), "MX", "mx record");
assertEqual(dnsKind({ type: "TXT", content: '"v=spf1 include:_spf.example.com ~all"' }), "SPF", "spf record");
assertEqual(dnsKind({ type: "TXT", content: '"v=DKIM1; k=rsa; p=abc"' }), "DKIM", "dkim record");
assertEqual(dnsKind({ type: "NS" }), null, "unrelated record ignored");

assertEqual(normalizeRecord('"v=DKIM1;  k=rsa; p=ABC"'), "v=dkim1;k=rsa;p=abc", "txt normalized");
assertEqual(recordState({ type: "MX", content: "route1.mx.cloudflare.net" }, []), "missing", "no live record");
assertEqual(
  recordState({ type: "MX", content: "route1.mx.cloudflare.net" }, [{ type: "MX", content: "ROUTE1.mx.cloudflare.net" }]),
  "ok",
  "matching record",
);
assertEqual(
  recordState({ type: "TXT", content: '"v=spf1 ~all"' }, [{ type: "TXT", content: '"v=spf1 -all"' }]),
  "mismatch",
  "different content",
);

const siblings = new Set(["mail.example.com"]);
assert(metricDomainMatch("example.com", "", siblings), "exact rows keep every row");
assert(metricDomainMatch("*.example.com", "mail.example.com", siblings) === false, "exact sibling excluded from wildcard");
assert(metricDomainMatch("*.example.com", "billing.example.com", siblings), "concrete child belongs to wildcard");
assert(metricDomainMatch("*.example.com", "*.example.com", siblings), "wildcard literal belongs to wildcard");
assert(metricDomainMatch("*.example.com", "other.test", siblings) === false, "other zone excluded");
assert(metricDomainMatch("*.example.com", "", siblings) === false, "missing sending domain excluded");

const counts = statusCounts([
  { status: "delivered", count: 90 },
  { status: "deliveryFailed", count: 4 },
  { status: "rejected", count: 2 },
  { status: "failed", count: 1 },
  { status: "sent", count: 3 },
]);
assertEqual(counts.sent, 100, "sent totals every status");
assertEqual(counts.delivered, 90, "delivered count");
assertEqual(counts.bounced, 4, "bounce count");
assertEqual(counts.rejected, 2, "rejected count");
assertEqual(counts.failed, 1, "failed count");

const end = new Date("2026-11-16T18:00:00.000Z");
const bars = hourBars(
  [
    { hour: "2026-11-16T18:00:00.000Z", value: 5 },
    { hour: "2026-11-16T17:10:00.000Z", value: 2 },
    { hour: "2026-11-15T19:00:00.000Z", value: 9 },
  ],
  end,
);
assertEqual(bars.length, 24, "24 hourly buckets");
assertEqual(bars[23], 5, "current hour");
assertEqual(bars[22], 2, "previous hour");
assertEqual(bars[0], 9, "24h ago hour");
assert(bars.slice(1, 22).every((value) => value === 0), "other hours empty");

console.log("service-routes/email.test.ts ok");
