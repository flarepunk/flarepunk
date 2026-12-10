import { connectPost } from "./transport.ts";

export type HyperdriveConfig = {
  name: string;
  id: string;
  createdAt: string | null;
  modifiedAt: string | null;
  origin: {
    kind: "public" | "access" | "vpc" | "unknown";
    scheme: string | null;
    host: string | null;
    port: number | null;
    database: string | null;
    user: string | null;
  };
  caching: { disabled: boolean; maxAge: number | null; staleWhileRevalidate: number | null };
  connectionLimit: number | null;
};

export type HyperdriveHealth = HyperdriveConfig & {
  queries24h: {
    hits: number[];
    misses: number[];
    uncached: number[];
    errors: number[];
    total: number;
    prior: number | null;
    resultBytes: number;
    hitRate: number | null;
  } | null;
  errors24h: { total: number; bars: number[]; prior: number | null } | null;
  latency24h: { queryMs: number | null; connectionMs: number | null; bars: (number | null)[] } | null;
  pool24h: {
    peakOpen: number;
    maxPool: number | null;
    avgOpen: number | null;
    peakWaiting: number;
    locations: number;
    bars: number[];
  } | null;
};

export type HyperdrivePatch = {
  name?: string;
  caching?: { disabled: true } | { disabled: false; maxAge: number; staleWhileRevalidate: number };
  connectionLimit?: number;
  origin?: { host: string; port: number; database: string; user: string; password?: string; scheme?: string };
};

function post<T>(body: unknown, signal?: AbortSignal): Promise<T> {
  return connectPost<T>("/connect/services/hyperdrive", body, signal);
}

export function connectHyperdriveHealth(id: string, signal?: AbortSignal): Promise<HyperdriveHealth> {
  return post<HyperdriveHealth>({ action: "health", id }, signal);
}

export function connectHyperdriveUpdate(id: string, patch: HyperdrivePatch): Promise<HyperdriveConfig> {
  return post<HyperdriveConfig>({ action: "update", id, patch });
}
