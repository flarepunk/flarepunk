import type { Health } from "./model.ts";

export type StatusMap = {
  description: string;
  facts: { label: string; value: string }[];
  urls: { env: string; enabled: boolean; href: string }[];
};

export type ProductionServing = { tone: "ok" | "warn" | "bad" | "unknown"; label: string };
export type BranchServing = { tone: "warn" | "bad" | "preview" | "unknown"; label: string };

export function productionStatus(
  map: StatusMap,
  siteStatus: number | null | undefined,
  loading: boolean,
  health: Health = "unknown",
): ProductionServing {
  // Stay on checking until live settles or we already have a conclusive probe/health.
  if (loading && siteStatus == null && health === "unknown") {
    return { tone: "unknown", label: "Checking status" };
  }
  const deployed = map.facts.some((fact) => fact.label === "Live version" && fact.value !== "Unavailable");
  const hasUrl = map.urls.some((url) => url.env === "Production" && url.enabled && url.href.startsWith("https://"));
  if (workerDown(siteStatus)) return { tone: "bad", label: "Not serving" };
  if (health === "error") return { tone: "bad", label: "Recent errors" };
  if (!deployed && !hasUrl) return { tone: "bad", label: "Not serving" };
  if (siteStatus === 401 || siteStatus === 403) return { tone: "warn", label: "Sign-in required" };
  if (health === "stale" || map.description.includes("partial")) return { tone: "warn", label: "Serving, with a warning" };
  if (typeof siteStatus === "number") return { tone: "ok", label: "Live in production" };
  if (health === "ok") return { tone: "ok", label: "Live in production" };
  if (siteStatus == null && hasUrl) return { tone: "unknown", label: "Status unknown" };
  if (health === "unknown") return { tone: "unknown", label: "Status unknown" };
  return { tone: "ok", label: "Live in production" };
}

export function branchStatus(
  detail: { siteStatus: number | null; health: { health: Health } } | null,
  notice: string,
): BranchServing {
  if (!detail) return { tone: notice ? "warn" : "unknown", label: notice || "Checking preview" };
  if (workerDown(detail.siteStatus)) return { tone: "bad", label: "Not serving" };
  if (detail.health.health === "error") return { tone: "bad", label: "Recent errors" };
  if (detail.siteStatus === 401 || detail.siteStatus === 403) return { tone: "warn", label: "Sign-in required" };
  if (detail.health.health === "stale") return { tone: "warn", label: "Older errors" };
  if (detail.siteStatus == null && detail.health.health === "ok") return { tone: "preview", label: "Preview" };
  if (detail.siteStatus == null) return { tone: "unknown", label: "Status unknown" };
  return { tone: "preview", label: "Preview" };
}

function workerDown(status: number | null | undefined): boolean {
  return status != null && status >= 500;
}
