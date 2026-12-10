import { cfStatus } from "./cf.ts";
import { bucketReads } from "./scan.ts";

const STATS_TTL_MS = 120_000;
const WINDOW_MS = 24 * 60 * 60 * 1000;

export type AiBindingRow = {
  script: string;
  variable: string;
  requests24h: number | null;
  tokens24h: number | null;
  neurons24h: number | null;
  bars: number[] | null;
  topModel: string | null;
};

type AdaptiveRow = {
  count?: unknown;
  sum?: { totalInputTokens?: unknown; totalOutputTokens?: unknown; totalNeurons?: unknown };
  dimensions?: { datetimeHour?: unknown; modelId?: unknown };
};

type StatsBody = {
  errors?: unknown[];
  data?: { viewer?: { accounts?: { hourly?: AdaptiveRow[]; models?: AdaptiveRow[] }[] } };
};

const statsHits = new Map<string, { at: number; body: { metrics: "ok" | "unavailable"; bindings: AiBindingRow[] } }>();

export async function attachAiStats(
  token: string,
  accountId: string,
  bindings: { script: string; variable: string }[],
): Promise<{ metrics: "ok" | "unavailable"; bindings: AiBindingRow[] }> {
  const key = `${accountId}:${bindings.map((row) => `${row.script}:${row.variable}`).join(",")}`;
  const hit = statsHits.get(key);
  if (hit && Date.now() - hit.at < STATS_TTL_MS) return hit.body;
  const listed = bindings.map((row) => emptyRow(row));
  const body = listed.length === 0 ? { metrics: "ok" as const, bindings: listed } : await readAndApply(token, accountId, listed);
  statsHits.set(key, { at: Date.now(), body });
  return body;
}

function emptyRow(row: { script: string; variable: string }): AiBindingRow {
  return {
    script: row.script,
    variable: row.variable,
    requests24h: null,
    tokens24h: null,
    neurons24h: null,
    bars: null,
    topModel: null,
  };
}

async function readAndApply(
  token: string,
  accountId: string,
  bindings: AiBindingRow[],
): Promise<{ metrics: "ok" | "unavailable"; bindings: AiBindingRow[] }> {
  const end = new Date();
  const stats = await readStats(token, accountId, end);
  if (!stats) return { metrics: "unavailable", bindings };
  const applied = applyAccountStats(bindings, stats, end);
  return { metrics: "ok", bindings: applied };
}

// Workers AI usage is account-wide (not per Worker). Confirmed fields only.
async function readStats(token: string, accountId: string, end: Date): Promise<{ hourly: AdaptiveRow[]; models: AdaptiveRow[] } | null> {
  const start = new Date(end.getTime() - WINDOW_MS).toISOString();
  const endIso = end.toISOString();
  const filter = `datetimeHour_geq: "${start}", datetimeHour_leq: "${endIso}"`;
  const query = `query WorkersAiStats($account: string!) { viewer { accounts(filter: { accountTag: $account }) {
    hourly: aiInferenceAdaptiveGroups(limit: 1000, filter: { ${filter} }) { count sum { totalInputTokens totalOutputTokens totalNeurons } dimensions { datetimeHour } }
    models: aiInferenceAdaptiveGroups(limit: 1000, filter: { ${filter} }) { count dimensions { modelId } }
  } } }`;
  const response = await cfStatus<StatsBody>(token, "POST", "/graphql", JSON.stringify({ query, variables: { account: accountId } }));
  const account = response.body?.data?.viewer?.accounts?.[0];
  if (response.status !== 200 || hasErrors(response.body?.errors) || !account) return null;
  return { hourly: asRows(account.hourly), models: asRows(account.models) };
}

function applyAccountStats(bindings: AiBindingRow[], stats: { hourly: AdaptiveRow[]; models: AdaptiveRow[] }, end: Date): AiBindingRow[] {
  let requests = 0;
  let tokens = 0;
  let neurons = 0;
  const points: { hour: string; reads: number }[] = [];
  for (const row of stats.hourly) {
    const count = finite(row.count);
    requests += count;
    tokens += finite(row.sum?.totalInputTokens) + finite(row.sum?.totalOutputTokens);
    neurons += finite(row.sum?.totalNeurons);
    points.push({ hour: text(row.dimensions?.datetimeHour), reads: count });
  }
  let topModel: string | null = null;
  let topCount = -1;
  for (const row of stats.models) {
    const count = finite(row.count);
    const model = text(row.dimensions?.modelId);
    if (!model || count <= 0 || count <= topCount) continue;
    topCount = count;
    topModel = model;
  }
  const bars = bucketReads(points, end);
  return bindings.map((row) => ({
    ...row,
    requests24h: requests,
    tokens24h: tokens,
    neurons24h: neurons,
    bars,
    topModel,
  }));
}

function hasErrors(errors: unknown[] | undefined): boolean {
  return Array.isArray(errors) && errors.length > 0;
}

function asRows(value: unknown): AdaptiveRow[] {
  return Array.isArray(value) ? value.filter((item): item is AdaptiveRow => !!item && typeof item === "object") : [];
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
