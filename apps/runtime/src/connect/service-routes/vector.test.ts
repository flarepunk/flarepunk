import { hourBars, latencyBars, readLatency, readQueries, readStorage, readWrites, statusClass, vectorIndexId } from "./vector.ts";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const end = new Date("2026-11-23T12:30:00Z");
const now = "2026-11-23T12:00:00Z";
const earlier = "2026-11-23T10:00:00Z";
const stale = "2026-11-22T11:00:00Z";

assertEqual(vectorIndexId("docs-index"), "docs-index", "valid index");
assertEqual(vectorIndexId("a/b"), null, "slash rejected");
assertEqual(vectorIndexId("a?b"), null, "query rejected");
assertEqual(vectorIndexId(""), null, "empty rejected");
assertEqual(vectorIndexId(7), null, "non-string rejected");

assertEqual(statusClass("2xx"), "ok", "2xx");
assertEqual(statusClass("4xx"), "client", "4xx");
assertEqual(statusClass("5xx"), "server", "5xx");
assertEqual(statusClass("unknown"), "other", "unknown");
assertEqual(statusClass(undefined), "other", "missing");

const bars = hourBars(
  [
    { hour: now, value: 3 },
    { hour: earlier, value: 2 },
    { hour: stale, value: 99 },
  ],
  end,
);
assertEqual(bars.length, 24, "24 buckets");
assertEqual(bars[23], 3, "current hour last");
assertEqual(bars[21], 2, "two hours ago");
assertEqual(bars.reduce((a, b) => a + b, 0), 5, "stale dropped");

const lat = latencyBars([{ hour: now, value: 12 }], end);
assertEqual(lat[23], 12, "latency current hour");
assertEqual(lat[0], null, "latency gap null");

const q = readQueries(
  {
    hourly: [
      { count: 10, sum: { servedVectorCount: 50, queriedVectorDimensions: 7680 }, dimensions: { datetimeHour: now, requestStatus: "2xx" } },
      { count: 2, dimensions: { datetimeHour: now, requestStatus: "4xx" } },
      { count: 1, dimensions: { datetimeHour: earlier, requestStatus: "5xx" } },
    ],
    prior: [
      { count: 4, dimensions: { requestStatus: "2xx" } },
      { count: 3, dimensions: { requestStatus: "4xx" } },
    ],
  },
  end,
);
assertEqual(q.queries24h?.total, 13, "query total");
assertEqual(q.queries24h?.prior, 7, "query prior");
assertEqual(q.queries24h?.servedVectors, 50, "served vectors");
assertEqual(q.errors24h?.client.total, 2, "client errors");
assertEqual(q.errors24h?.client.prior, 3, "client prior");
assertEqual(q.errors24h?.server.total, 1, "server errors");
assertEqual(q.errors24h?.server.bars[21], 1, "server bucket");
assertEqual(readQueries(null, end).queries24h, null, "missing analytics stays null");

const l = readLatency(
  {
    total: [{ count: 13, quantiles: { requestDurationMsP50: 18, requestDurationMsP75: 26, requestDurationMsP95: 61 } }],
    hourly: [{ count: 13, quantiles: { requestDurationMsP50: 18, requestDurationMsP75: 26, requestDurationMsP95: 61 }, dimensions: { datetimeHour: now } }],
  },
  end,
);
assertEqual(l?.p75, 26, "p75");
assertEqual(l?.bars.p95[23], 61, "p95 bar");
assertEqual(readLatency({ total: [{ count: 0 }], hourly: [] }, end)?.p50, null, "no queries -> null latency");

const w = readWrites(
  {
    hourly: [
      { count: 4, sum: { addedVectorCount: 400, deletedVectorCount: 5 }, dimensions: { datetimeHour: now, requestStatus: "2xx" } },
      { count: 1, dimensions: { datetimeHour: now, requestStatus: "4xx" } },
    ],
  },
  end,
);
assertEqual(w?.total, 5, "write ops");
assertEqual(w?.added, 400, "added");
assertEqual(w?.failed, 1, "failed writes");

const s = readStorage(
  {
    hourly: [
      { max: { vectorCount: 900, storedVectorDimensions: 691200 }, dimensions: { datetimeHour: earlier } },
      { max: { vectorCount: 1000, storedVectorDimensions: 768000 }, dimensions: { datetimeHour: now } },
    ],
  },
  end,
);
assertEqual(s?.vectors, 1000, "latest vectors");
assertEqual(s?.storedDimensions, 768000, "latest dimensions");

console.log("vector tests ok");
