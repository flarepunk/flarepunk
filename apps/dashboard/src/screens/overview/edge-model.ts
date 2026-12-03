import type { Route } from "./model.ts";

export type ZoneCardModel = {
  key: string;
  zoneId: string;
  zoneName: string;
  status: string;
  hosts: Route[];
  extras: Route[];
};

export function zoneCards(routes: Route[]): ZoneCardModel[] {
  const zones = new Map<string, ZoneCardModel>();
  const extras: Route[] = [];
  for (const route of routes) {
    if (isSubdomainRow(route)) {
      extras.push(route);
      continue;
    }
    const zoneName = route.zoneName.trim() || hostOf(route.address);
    const zoneId = route.zoneId.trim();
    const key = zoneId || zoneName || route.address;
    const existing = zones.get(key);
    if (existing) {
      existing.hosts.push(route);
      if (!existing.status && route.zone) existing.status = route.zone;
      if (!existing.zoneId && zoneId) existing.zoneId = zoneId;
      continue;
    }
    zones.set(key, { key, zoneId, zoneName, status: route.zone, hosts: [route], extras: [] });
  }
  const cards = [...zones.values()];
  if (cards.length === 0) {
    if (extras.length === 0) return [];
    const first = extras[0];
    return [{ key: first.address, zoneId: "", zoneName: hostOf(first.address), status: "", hosts: [], extras }];
  }
  cards[0].extras = extras;
  return cards;
}

export function hostOf(address: string): string {
  return address.split("/")[0]?.trim().toLowerCase().replace(/\.$/, "") ?? address;
}

export function isSubdomainRow(route: Route): boolean {
  return route.type === "workers.dev" || route.type === "Version URL" || hostOf(route.address).endsWith(".workers.dev");
}

export function hostKind(route: Route): string {
  return isSubdomainRow(route) ? "Default Domain" : "Custom Domain";
}

export function subdomainAction(route: Route): "workers_dev" | "version_urls" {
  if (route.type === "Version URL" || route.env.toLowerCase() === "preview") return "version_urls";
  return "workers_dev";
}

export function inspectorRoute(card: ZoneCardModel): Route | null {
  return card.hosts.find((route) => route.type === "Custom domain") ?? card.hosts[0] ?? card.extras[0] ?? null;
}

export const DNS_FILTERS = ["default", "all", "A", "AAAA", "CNAME", "TXT", "MX", "NS", "CAA"] as const;
export type DnsFilter = (typeof DNS_FILTERS)[number];
export const DEFAULT_DNS_TYPES = new Set(["A", "AAAA", "CNAME"]);

export function dnsFilterLabel(filter: DnsFilter): string {
  if (filter === "default") return "A / AAAA / CNAME";
  if (filter === "all") return "All";
  return filter;
}
