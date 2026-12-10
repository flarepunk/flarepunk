import { cfStatus } from "./cf.ts";

export type WorkerMetrics = {
  status: "ok" | "unavailable";
  requests: number;
  errors: number;
  requestsPrior: number;
  cpuP50Ms: number | null;
  cpuP99Ms: number | null;
  requestBars: number[];
  errorBars: number[];
};

const SCRIPT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
const HOURS = 24;
const cache = new Map<string, { at: number; body: WorkerMetrics }>();
const TTL_MS = 60_000;

type AdaptiveRow = {
  sum?: { requests?: number; errors?: number };
  quantiles?: { cpuTimeP50?: number; cpuTimeP99?: number };
  dimensions?: { datetime?: string; datetimeHour?: string };
};

type GqlBody = {
  errors?: unknown[];
  data?: { viewer?: { accounts?: { totals?: AdaptiveRow[]; hourly?: AdaptiveRow[]; prior?: AdaptiveRow[] }[] } };
};

export async function readWorkerMetrics(token: string, accountId: string, scriptName: string): Promise<WorkerMetrics> {
  const empty = unavailable();
  if (!SCRIPT.test(scriptName)) return empty;
  const key = `${accountId}:${scriptName}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.body;
  const end = new Date();
  const start = new Date(end.getTime() - HOURS * 3600 * 1000);
  const prior = new Date(end.getTime() - 2 * HOURS * 3600 * 1000);
  const safe = scriptName.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const query = `query WorkerMetrics($account: string!, $start: Time!, $end: Time!, $prior: Time!) {
    viewer { accounts(filter: { accountTag: $account }) {
      totals: workersInvocationsAdaptive(limit: 100, filter: { datetime_geq: $start, datetime_leq: $end, scriptName: "${safe}" }) {
        sum { requests errors }
        quantiles { cpuTimeP50 cpuTimeP99 }
      }
      hourly: workersInvocationsAdaptive(limit: 1000, filter: { datetime_geq: $start, datetime_leq: $end, scriptName: "${safe}" }) {
        sum { requests errors }
        dimensions { datetime }
      }
      prior: workersInvocationsAdaptive(limit: 100, filter: { datetime_geq: $prior, datetime_leq: $start, scriptName: "${safe}" }) {
        sum { requests }
      }
    } }
  }`;
  const response = await cfStatus<GqlBody>(
    token,
    "POST",
    "/graphql",
    JSON.stringify({ query, variables: { account: accountId, start: start.toISOString(), end: end.toISOString(), prior: prior.toISOString() } }),
  );
  const account = response.body?.data?.viewer?.accounts?.[0];
  if (response.status !== 200 || response.body?.errors || !account) return empty;
  const totals = asRows(account.totals);
  const hourly = asRows(account.hourly);
  const priorRows = asRows(account.prior);
  const requests = sumField(totals, (row) => row.sum?.requests);
  const errors = sumField(totals, (row) => row.sum?.errors);
  const body: WorkerMetrics = {
    status: "ok",
    requests,
    errors,
    requestsPrior: sumField(priorRows, (row) => row.sum?.requests),
    cpuP50Ms: quantileMs(totals, "cpuTimeP50"),
    cpuP99Ms: quantileMs(totals, "cpuTimeP99"),
    requestBars: hourBars(hourly, end, (row) => num(row.sum?.requests)),
    errorBars: hourBars(hourly, end, (row) => num(row.sum?.errors)),
  };
  cache.set(key, { at: Date.now(), body });
  return body;
}

function unavailable(): WorkerMetrics {
  return {
    status: "unavailable",
    requests: 0,
    errors: 0,
    requestsPrior: 0,
    cpuP50Ms: null,
    cpuP99Ms: null,
    requestBars: Array(HOURS).fill(0),
    errorBars: Array(HOURS).fill(0),
  };
}

function asRows(value: AdaptiveRow[] | undefined): AdaptiveRow[] {
  return Array.isArray(value) ? value : [];
}

function num(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function sumField(rows: AdaptiveRow[], read: (row: AdaptiveRow) => number | undefined): number {
  return rows.reduce((sum, row) => sum + num(read(row)), 0);
}

function quantileMs(rows: AdaptiveRow[], key: "cpuTimeP50" | "cpuTimeP99"): number | null {
  let max = 0;
  let found = false;
  for (const row of rows) {
    const value = row.quantiles?.[key];
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    found = true;
    if (value > max) max = value;
  }
  if (!found) return null;
  return max / 1000;
}

function hourBars(rows: AdaptiveRow[], end: Date, read: (row: AdaptiveRow) => number): number[] {
  const bars = Array(HOURS).fill(0);
  const endHour = Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate(), end.getUTCHours());
  for (const row of rows) {
    const stamp = row.dimensions?.datetimeHour || row.dimensions?.datetime;
    if (!stamp) continue;
    const ms = Date.parse(stamp);
    if (Number.isNaN(ms)) continue;
    const index = HOURS - 1 - Math.floor((endHour - Date.UTC(
      new Date(ms).getUTCFullYear(),
      new Date(ms).getUTCMonth(),
      new Date(ms).getUTCDate(),
      new Date(ms).getUTCHours(),
    )) / 3600000);
    if (index < 0 || index >= HOURS) continue;
    bars[index] += read(row);
  }
  return bars;
}
