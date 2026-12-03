import { dnsFilterLabel, hostKind, inspectorRoute, isSubdomainRow, subdomainAction, zoneCards } from "./edge-model.ts";
import type { Route } from "./model.ts";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function route(partial: Partial<Route> & Pick<Route, "address" | "type" | "env">): Route {
  return {
    target: "acme-web",
    enabled: true,
    cdn: "Proxied",
    zone: "Active",
    zoneId: "a".repeat(32),
    zoneName: "acme.com",
    ssl: "Full (strict)",
    https: "On",
    minTls: "1.2",
    waf: "On",
    bots: "Off",
    ...partial,
  };
}

const rows = [
  route({ address: "acme.com", type: "Custom domain", env: "production" }),
  route({ address: "www.acme.com", type: "Custom domain", env: "production" }),
  route({ address: "acme-web.account.workers.dev", type: "workers.dev", env: "Production", zoneId: "", zoneName: "" }),
  route({ address: "*-acme-web.account.workers.dev", type: "workers.dev", env: "Preview", zoneId: "", zoneName: "" }),
];

const cards = zoneCards(rows);
assertEqual(cards.length, 1, "one zone card");
assertEqual(cards[0].zoneName, "acme.com", "zone name");
assertEqual(cards[0].hosts.map((item) => item.address).join(","), "acme.com,www.acme.com", "custom hosts");
assertEqual(cards[0].extras.length, 2, "workers.dev extras on the zone card");
assertEqual(hostKind(rows[0]), "Custom Domain", "custom kind");
assertEqual(hostKind(rows[2]), "Default Domain", "workers.dev kind");
assertEqual(hostKind(rows[3]), "Default Domain", "preview kind");
assertEqual(isSubdomainRow(rows[0]), false, "custom is not subdomain");
assertEqual(subdomainAction(rows[2]), "workers_dev", "workers.dev toggle");
assertEqual(subdomainAction(rows[3]), "version_urls", "preview toggle");
assertEqual(inspectorRoute(cards[0])?.address, "acme.com", "inspector opens on custom domain");
assertEqual(dnsFilterLabel("default"), "A / AAAA / CNAME", "default filter label");

const empty = zoneCards([rows[2], rows[3]]);
assertEqual(empty.length, 1, "workers.dev-only still gets a card");
assertEqual(inspectorRoute(empty[0])?.address, rows[2].address, "workers.dev-only opens inspector on default domain");

console.log("edge-security.test.ts ok");
