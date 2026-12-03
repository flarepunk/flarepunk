// RSS/Atom exist (https://www.cloudflarestatus.com/api/v3/incidents.rss) but they
// list the last 50 incidents, including resolved ones, and do not name affected
// components. The unresolved JSON feed is the live signal. PoP-only incidents
// stay off this screen: Connect does not know which data center the account uses.

export const UNRESOLVED_URL = "https://www.cloudflarestatus.com/api/v2/incidents/unresolved.json";

/** Services this screen calls. OAuth hits Dashboard and API; the Worker list hits Workers. */
const CONNECT_COMPONENTS = new Set(["API", "Dashboard", "Account Management", "Workers"]);

const IMPACT_RANK: Record<string, number> = {
  critical: 3,
  major: 2,
  minor: 1,
  none: 0,
};

export type ConnectOutage = {
  id: string;
  name: string;
  impact: string;
  status: string;
  href: string;
  components: string[];
};

export function connectOutages(payload: unknown): ConnectOutage[] {
  const incidents = incidentsOf(payload);
  const relevant: ConnectOutage[] = [];
  for (const incident of incidents) {
    if (!incident || typeof incident !== "object") continue;
    const row = incident as Record<string, unknown>;
    const status = text(row.status);
    if (status !== "investigating" && status !== "identified" && status !== "monitoring") continue;
    const components = componentNames(row.components).filter((name) => CONNECT_COMPONENTS.has(name));
    if (components.length === 0) continue;
    const id = text(row.id);
    const href = text(row.shortlink) || (id ? `https://www.cloudflarestatus.com/incidents/${id}` : "https://www.cloudflarestatus.com");
    relevant.push({
      id: id || href,
      name: text(row.name) || "Cloudflare incident",
      impact: text(row.impact) || "none",
      status,
      href,
      components,
    });
  }
  relevant.sort((left, right) => (IMPACT_RANK[right.impact] ?? 0) - (IMPACT_RANK[left.impact] ?? 0));
  return relevant;
}

export async function loadConnectOutages(signal?: AbortSignal): Promise<ConnectOutage[]> {
  const response = await fetch(UNRESOLVED_URL, {
    signal,
    cache: "no-store",
    headers: { Accept: "application/json" },
  });
  if (!response.ok) return [];
  return connectOutages(await response.json());
}

function incidentsOf(payload: unknown): unknown[] {
  if (!payload || typeof payload !== "object") return [];
  const incidents = (payload as { incidents?: unknown }).incidents;
  return Array.isArray(incidents) ? incidents : [];
}

function componentNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const names: string[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const name = text((item as { name?: unknown }).name);
    if (name) names.push(name);
  }
  return names;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
