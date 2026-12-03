import { cfGet, cfStatus } from "../cf.ts";
import type { Env } from "../env.ts";
import { dataError, openBound } from "./helpers.ts";

// Workers AI usage is account-wide: aiInferenceAdaptiveGroups has no Worker dimension.
// Only confirmed fields are read here (same set as apps/cloud/src/workers-ai.ts).
const HOURS = 24;
const NEURONS_PER_DAY = 10_000;
const PRICE_PER_1K = 0.011;
const BINDING = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const USAGE_TTL_MS = 60_000;
const CATALOG_TTL_MS = 10 * 60_000;

export type AiModelUsage = {
  id: string;
  task: string | null;
  requests: number;
  neurons: number;
};

export type AiHealth = {
  binding: string;
  accountId: string;
  status: "ok" | "unavailable";
  today: { neurons: number } | null;
  last24h: {
    requests: number;
    requestsPrior: number;
    tokensIn: number;
    tokensOut: number;
    neurons: number;
    bars: number[];
  } | null;
  models: AiModelUsage[] | null;
  allowance: { neuronsPerDay: number; pricePer1k: number };
};

type GqlRow = {
  count?: number;
  sum?: { totalInputTokens?: number; totalOutputTokens?: number; totalNeurons?: number };
  dimensions?: { datetimeHour?: string; modelId?: string };
};

type GqlBody = {
  errors?: unknown[];
  data?: {
    viewer?: {
      accounts?: {
        hourly?: GqlRow[];
        prior?: GqlRow[];
        today?: GqlRow[];
        models?: GqlRow[];
      }[];
    };
  };
};

type ModelRow = { name?: string; task?: { name?: string } };

type Usage = {
  hourly: GqlRow[];
  prior: GqlRow[];
  today: GqlRow[];
  models: GqlRow[];
};

const usageCache = new Map<string, { at: number; body: Usage }>();
const catalogCache = new Map<string, { at: number; rows: Map<string, string> | null }>();

export function bindingId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.trim();
  if (!BINDING.test(id) || id.includes("/") || id.includes("?")) return null;
  return id;
}

// Bucket hourly rows into 24 bars ending at the current hour, same shape as the D1 pane.
export function hourBars(points: { hour: string; value: number }[], end: Date): number[] {
  const bars = Array(HOURS).fill(0) as number[];
  const endHour = Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate(), end.getUTCHours());
  for (const point of points) {
    const ms = Date.parse(point.hour);
    if (Number.isNaN(ms)) continue;
    const at = new Date(ms);
    const index =
      HOURS -
      1 -
      Math.floor(
        (endHour - Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate(), at.getUTCHours())) / 3_600_000,
      );
    if (index < 0 || index >= HOURS) continue;
    bars[index] += Number.isFinite(point.value) ? point.value : 0;
  }
  return bars;
}

// aiInferenceAdaptiveGroups rows are per hour and per model, so totals are merged here.
export function mergeModels(rows: GqlRow[]): AiModelUsage[] {
  const merged = new Map<string, AiModelUsage>();
  for (const row of rows) {
    const id = text(row.dimensions?.modelId);
    if (!id) continue;
    const current = merged.get(id) ?? { id, task: null, requests: 0, neurons: 0 };
    current.requests += finite(row.count);
    current.neurons += finite(row.sum?.totalNeurons);
    merged.set(id, current);
  }
  return [...merged.values()].sort((a, b) => b.requests - a.requests || b.neurons - a.neurons);
}

export function stripPrefix(id: string): string {
  return id.startsWith("@cf/") ? id.slice(4) : id;
}

export function attachTasks(models: AiModelUsage[], catalog: Map<string, string> | null): AiModelUsage[] {
  if (!catalog) return models;
  return models.map((model) => ({
    ...model,
    task: catalog.get(model.id) ?? catalog.get(`@cf/${stripPrefix(model.id)}`) ?? catalog.get(stripPrefix(model.id)) ?? null,
  }));
}

export async function route(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const action = typeof body.action === "string" ? body.action : request.method === "GET" ? "health" : "";
  const id = bindingId(body.id) ?? bindingId(new URL(request.url).searchParams.get("id"));
  if (!action || !id) return Response.json({ error: "invalid_input" }, { status: 400 });
  const open = await openBound(request, env, "ai", id);
  if (open instanceof Response) return open;
  try {
    if (action === "health") return Response.json(await readHealth(open.token, open.accountId, open.resource));
    return Response.json({ error: "invalid_input" }, { status: 400 });
  } catch (error) {
    return dataError(error, "ai_unauthorized");
  }
}

async function readHealth(
  token: string,
  accountId: string,
  resource: { id: string; name: string },
): Promise<AiHealth> {
  const end = new Date();
  const start = new Date(end.getTime() - HOURS * 3_600_000);
  const prior = new Date(end.getTime() - 2 * HOURS * 3_600_000);
  const midnight = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()));
  const [usage, catalog] = await Promise.all([
    readUsage(token, accountId, start, end, prior, midnight),
    readCatalog(token, accountId),
  ]);
  if (!usage) {
    return {
      binding: resource.name || resource.id,
      accountId,
      status: "unavailable",
      today: null,
      last24h: null,
      models: null,
      allowance: { neuronsPerDay: NEURONS_PER_DAY, pricePer1k: PRICE_PER_1K },
    };
  }
  const requests = sum(usage.hourly, (row) => row.count);
  const tokensIn = sum(usage.hourly, (row) => row.sum?.totalInputTokens);
  const tokensOut = sum(usage.hourly, (row) => row.sum?.totalOutputTokens);
  return {
    binding: resource.name || resource.id,
    accountId,
    status: "ok",
    today: { neurons: sum(usage.today, (row) => row.sum?.totalNeurons) },
    last24h: {
      requests,
      requestsPrior: sum(usage.prior, (row) => row.count),
      tokensIn,
      tokensOut,
      neurons: sum(usage.hourly, (row) => row.sum?.totalNeurons),
      bars: hourBars(
        usage.hourly.map((row) => ({ hour: text(row.dimensions?.datetimeHour), value: finite(row.count) })),
        end,
      ),
    },
    models: attachTasks(mergeModels(usage.models), catalog),
    allowance: { neuronsPerDay: NEURONS_PER_DAY, pricePer1k: PRICE_PER_1K },
  };
}

async function readUsage(
  token: string,
  accountId: string,
  start: Date,
  end: Date,
  prior: Date,
  midnight: Date,
): Promise<Usage | null> {
  const key = `${accountId}:${start.toISOString().slice(0, 13)}`;
  const hit = usageCache.get(key);
  if (hit && Date.now() - hit.at < USAGE_TTL_MS) return hit.body;
  const query = `query WorkersAiPane($account: string!, $start: Time!, $end: Time!, $prior: Time!, $midnight: Time!) {
    viewer { accounts(filter: { accountTag: $account }) {
      hourly: aiInferenceAdaptiveGroups(limit: 1000, filter: { datetimeHour_geq: $start, datetimeHour_leq: $end }) {
        count
        sum { totalInputTokens totalOutputTokens totalNeurons }
        dimensions { datetimeHour }
      }
      prior: aiInferenceAdaptiveGroups(limit: 1000, filter: { datetimeHour_geq: $prior, datetimeHour_leq: $start }) {
        count
      }
      today: aiInferenceAdaptiveGroups(limit: 1000, filter: { datetimeHour_geq: $midnight, datetimeHour_leq: $end }) {
        sum { totalNeurons }
      }
      models: aiInferenceAdaptiveGroups(limit: 5000, filter: { datetimeHour_geq: $start, datetimeHour_leq: $end }) {
        count
        sum { totalNeurons }
        dimensions { modelId }
      }
    } }
  }`;
  const response = await cfStatus<GqlBody>(
    token,
    "POST",
    "/graphql",
    JSON.stringify({
      query,
      variables: {
        account: accountId,
        start: start.toISOString(),
        end: end.toISOString(),
        prior: prior.toISOString(),
        midnight: midnight.toISOString(),
      },
    }),
  );
  const account = response.body?.data?.viewer?.accounts?.[0];
  if (response.status !== 200 || hasErrors(response.body?.errors) || !account) return null;
  const body: Usage = {
    hourly: asRows(account.hourly),
    prior: asRows(account.prior),
    today: asRows(account.today),
    models: asRows(account.models),
  };
  usageCache.set(key, { at: Date.now(), body });
  return body;
}

// The public model catalog names each model's task; analytics only reports modelId.
async function readCatalog(token: string, accountId: string): Promise<Map<string, string> | null> {
  const hit = catalogCache.get(accountId);
  if (hit && Date.now() - hit.at < CATALOG_TTL_MS) return hit.rows;
  let rows: Map<string, string> | null = null;
  try {
    const body = await cfGet<{ result?: ModelRow[] }>(
      token,
      `/accounts/${accountId}/ai/models/search?per_page=1000`,
    );
    const listed = Array.isArray(body.result) ? body.result : [];
    if (listed.length > 0) {
      rows = new Map();
      for (const model of listed) {
        const name = text(model.name);
        const task = text(model.task?.name);
        if (name && task) rows.set(name, task);
      }
      if (rows.size === 0) rows = null;
    }
  } catch {
    rows = null;
  }
  catalogCache.set(accountId, { at: Date.now(), rows });
  return rows;
}

function hasErrors(errors: unknown[] | undefined): boolean {
  return Array.isArray(errors) && errors.length > 0;
}

function asRows(value: unknown): GqlRow[] {
  return Array.isArray(value) ? value.filter((item): item is GqlRow => !!item && typeof item === "object") : [];
}

function sum(rows: GqlRow[], read: (row: GqlRow) => number | undefined): number {
  return rows.reduce((total, row) => total + finite(read(row)), 0);
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
