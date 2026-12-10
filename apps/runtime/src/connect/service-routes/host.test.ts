import {
  dnsContent,
  dnsDraft,
  dnsName,
  dnsPriority,
  dnsProxied,
  dnsRecordId,
  dnsTtl,
  dnsType,
  edgeSetting,
  hostLock,
  hostOfAddress,
  hostSurface,
  projectHosts,
  ruleOwnedByProject,
  rulePhase,
  rulesetId,
  scriptName,
  sslLabel,
  sslMode,
  tlsVersion,
  withHostLock,
  zoneId,
} from "./host.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

assertEqual(hostOfAddress("acme.com"), "acme.com", "apex host");
assertEqual(hostOfAddress("www.acme.com/*"), "www.acme.com", "route pattern");
assertEqual(hostOfAddress("*-acme-web.example.workers.dev"), "*-acme-web.example.workers.dev", "version url host");
assertEqual(hostOfAddress("ACM E.com"), null, "space rejected");
assertEqual(hostOfAddress("acme.com/admin?x=1"), "acme.com", "path stripped before query");
assertEqual(hostOfAddress("acme.com?x=1"), null, "query host rejected");
assertEqual(hostOfAddress("../evil"), null, "path host rejected");
assertEqual(hostOfAddress(""), null, "empty host");
assertEqual(hostOfAddress(12), null, "non-string host");

assertEqual(zoneId("a".repeat(32)), "a".repeat(32), "zone id");
assertEqual(zoneId("A".repeat(32)), "A".repeat(32), "uppercase zone id");
assertEqual(zoneId("a".repeat(31)), null, "short zone id");
assertEqual(zoneId(`${"a".repeat(32)}?x`), null, "query zone id");
assertEqual(zoneId("../zone"), null, "path zone id");

assertEqual(scriptName("acme-web"), "acme-web", "script");
assertEqual(scriptName("acme/web"), null, "slash script");
assertEqual(scriptName("acme?web"), null, "query script");

assertEqual(sslMode("flexible"), "flexible", "ssl flexible");
assertEqual(sslMode("strict"), "strict", "ssl strict");
assertEqual(sslMode("Full"), null, "ssl label rejected");
assertEqual(tlsVersion("1.2"), "1.2", "tls 1.2");
assertEqual(tlsVersion("1.4"), null, "bad tls");
assertEqual(edgeSetting("https"), "https", "https setting");
assertEqual(edgeSetting("ssl"), null, "ssl is not an edge default");

assertEqual(sslLabel("strict"), "Full (strict)", "strict label");
assertEqual(sslLabel("flexible"), "Flexible", "flexible label");
assertEqual(sslLabel(undefined), null, "missing ssl");

assertEqual(hostSurface("acme.com", "Custom domain"), "zone", "custom domain surface");
assertEqual(hostSurface("acme-web.example.workers.dev", "workers.dev"), "workers.dev", "workers.dev type");
assertEqual(hostSurface("acme-web.example.workers.dev"), "workers.dev", "workers.dev host");
assertEqual(hostSurface("*-acme-web.example.workers.dev", "Version URL"), "workers.dev", "version url");

// Project hosts come from routes pointed at this Worker: pattern stripped, lowercased, deduped.
const project = projectHosts(["example.com/*", "blog.example.com", "Example.COM", "www.example.com/admin", "nope"]);
assertEqual(project.join(","), "blog.example.com,example.com,www.example.com", "project hosts");
assertEqual(projectHosts([]).length, 0, "no routes no hosts");
assertEqual(projectHosts(["*.example.com/*"]).length, 0, "wildcard route is not a host");

assertEqual(hostLock(project), '(http.host eq "blog.example.com" or http.host eq "example.com" or http.host eq "www.example.com")', "host lock");
assertEqual(hostLock(["example.com"]), '(http.host eq "example.com")', "single host lock");
assertEqual(hostLock([]), "", "empty host lock");

assertEqual(withHostLock("", ["example.com"]), '(http.host eq "example.com")', "lock only");
assertEqual(
  withHostLock('http.request.uri.path eq "/api"', ["example.com", "blog.example.com"]),
  '(http.host eq "blog.example.com" or http.host eq "example.com") and http.request.uri.path eq "/api"',
  "lock wraps a body",
);
assertEqual(
  withHostLock('(http.host eq "example.com") and http.request.uri.path eq "/api"', ["example.com"]),
  '(http.host eq "example.com") and http.request.uri.path eq "/api"',
  "existing lock is replaced, not nested",
);
assertEqual(
  withHostLock('(http.host eq "example.com")', ["example.com", "blog.example.com"]),
  '(http.host eq "blog.example.com" or http.host eq "example.com")',
  "lock widens to the project set",
);
assertEqual(
  withHostLock('(http.host eq "mail.example.com") and http.request.uri.path eq "/x"', ["example.com"]),
  '(http.host eq "example.com") and http.request.uri.path eq "/x"',
  "foreign lock is swapped out",
);
assertEqual(withHostLock('(http.host eq "example.com") and (http.request.uri.path eq "/x")', ["example.com"]), '(http.host eq "example.com") and (http.request.uri.path eq "/x")', "path group kept");
assertEqual(withHostLock("http.request.uri.path eq \"/x\"", []), "", "no hosts no lock");

const owned = ["example.com", "blog.example.com"];
assertEqual(ruleOwnedByProject('(http.host eq "example.com")', owned), true, "single project host owned");
assertEqual(ruleOwnedByProject('(http.host eq "example.com" or http.host eq "blog.example.com")', owned), true, "project set owned");
assertEqual(ruleOwnedByProject('(http.host eq "example.com" or http.host eq "blog.example.com") and http.request.uri.path eq "/api"', owned), true, "lock and path owned");
assertEqual(ruleOwnedByProject('http.host in {"example.com" "blog.example.com"}', owned), true, "in set owned");
assertEqual(ruleOwnedByProject('(http.host eq "example.com" or http.host eq "mail.example.com")', owned), false, "outside host is shared");
assertEqual(ruleOwnedByProject('(http.host eq "example.com" or http.host eq "blog.example.com") or http.request.uri.path eq "/api"', owned), false, "or branch escapes the lock");
assertEqual(ruleOwnedByProject('(http.host eq "example.com" or http.host eq "blog.example.com") and not http.host eq "example.com"', owned), true, "and narrows, never widens");
assertEqual(ruleOwnedByProject('not http.host eq "mail.example.com"', owned), false, "negated host is shared");
assertEqual(ruleOwnedByProject('(http.host eq "example.com") or (not http.host eq "mail.example.com")', owned), false, "or with a negation is shared");
assertEqual(ruleOwnedByProject('http.host wildcard "*.example.com"', owned), false, "wildcard is shared");
assertEqual(ruleOwnedByProject('http.host ne "example.com"', owned), false, "negated host is shared");
assertEqual(ruleOwnedByProject("true", owned), false, "zone-wide is shared");
assertEqual(ruleOwnedByProject("", owned), false, "empty is shared");
assertEqual(ruleOwnedByProject("http.request.uri.path eq \"/api\"", owned), false, "host-free is shared");
assertEqual(ruleOwnedByProject('any(http.host eq "example.com")', owned), false, "unparseable is shared");
assertEqual(ruleOwnedByProject('(http.host eq "example.com")', []), false, "no project hosts");

assertEqual(rulePhase("http_config_settings"), "http_config_settings", "config phase");
assertEqual(rulePhase("http_request_origin"), "http_request_origin", "origin phase");
assertEqual(rulePhase("http_request_cache_settings"), "http_request_cache_settings", "cache phase");
assertEqual(rulePhase("http_request_dynamic_redirect"), "http_request_dynamic_redirect", "redirect phase");
assertEqual(rulePhase("http_request_firewall_managed"), null, "managed WAF is not a rules row");
assertEqual(rulePhase("http_request_firewall_custom"), null, "custom WAF stays out");

assertEqual(rulesetId("a".repeat(32)), "a".repeat(32), "ruleset id");
assertEqual(rulesetId("a".repeat(31)), null, "short ruleset id");
assertEqual(rulesetId(`${"a".repeat(32)}/rules`), null, "slash ruleset id");
assertEqual(rulesetId(`${"a".repeat(32)}?x`), null, "query ruleset id");

assertEqual(dnsType("a"), "A", "dns type A");
assertEqual(dnsType("CNAME"), "CNAME", "dns type CNAME");
assertEqual(dnsType("SRV"), null, "srv refused");
assertEqual(dnsName("acme.com"), "acme.com", "dns apex");
assertEqual(dnsName("@"), "@", "dns @");
assertEqual(dnsName("www"), "www", "dns relative");
assertEqual(dnsName("www.acme.com?x"), null, "dns query name");
assertEqual(dnsName("acme.com/path"), null, "dns path name");
assertEqual(dnsContent("104.21.16.1"), "104.21.16.1", "dns content");
assertEqual(dnsContent(""), null, "empty content");
assertEqual(dnsTtl(1), 1, "ttl auto");
assertEqual(dnsTtl(60), 60, "ttl 60");
assertEqual(dnsTtl(30), null, "ttl 30 refused");
assertEqual(dnsTtl(0), null, "ttl 0 refused");
assertEqual(dnsPriority(1), 1, "mx priority");
assertEqual(dnsPriority(-1), null, "negative priority");
assertEqual(dnsProxied("A", true), true, "A can proxy");
assertEqual(dnsProxied("TXT", true), false, "TXT cannot proxy");
assertEqual(dnsRecordId("a".repeat(32)), "a".repeat(32), "dns record id");

const created = dnsDraft({ type: "A", name: "acme.com", content: "104.21.16.1", ttl: 1, proxied: true });
assertEqual(created?.type, "A", "draft type");
assertEqual(created?.proxied, true, "draft proxied");
assertEqual(created?.ttl, 1, "proxied ttl forced auto");
assertEqual(dnsDraft({ type: "MX", name: "acme.com", content: "aspmx.l.google.com", ttl: 1 }), null, "mx needs priority");
assertEqual(dnsDraft({ type: "MX", name: "acme.com", content: "aspmx.l.google.com", ttl: 1, priority: 1 })?.priority, 1, "mx draft");
assertEqual(dnsDraft({ type: "TXT", name: "acme.com", content: "v=spf1", proxied: true })?.proxied, false, "txt never proxied");
assertEqual(dnsDraft({ type: "SRV", name: "acme.com", content: "1 1 443 host" }), null, "srv draft refused");

console.log("service-routes/host.test.ts ok");
