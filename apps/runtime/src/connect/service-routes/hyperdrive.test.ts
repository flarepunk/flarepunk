import { cacheClass, hyperdriveId, patchBody, readPool, readQueries, shapeConfig } from "./hyperdrive.ts";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const end = new Date("2026-11-23T12:30:00Z");
const now = "2026-11-23T12:00:00Z";
const earlier = "2026-11-23T09:00:00Z";

assertEqual(hyperdriveId("8f3c2a914be7"), "8f3c2a914be7", "valid id");
assertEqual(hyperdriveId("a/b"), null, "slash rejected");
assertEqual(hyperdriveId("a?b"), null, "query rejected");
assertEqual(hyperdriveId(""), null, "empty rejected");

assertEqual(cacheClass("hit"), "hit", "hit");
assertEqual(cacheClass("MISS"), "miss", "miss");
assertEqual(cacheClass("volatile"), "uncached", "volatile");
assertEqual(cacheClass("transaction"), "uncached", "transaction");

const config = shapeConfig(
  {
    name: "test-db",
    origin: { scheme: "postgres", host: "ep.neon.tech", port: 5432, database: "neondb", user: "owner" },
    caching: { disabled: false, max_age: 60, stale_while_revalidate: 15 },
    origin_connection_limit: 60,
  },
  { id: "abc", name: "fallback" },
);
assertEqual(config.origin.kind, "public", "public origin");
assertEqual(config.caching.maxAge, 60, "max age");
assertEqual(config.connectionLimit, 60, "limit");
assertEqual(shapeConfig(null, { id: "abc", name: "fallback" }).name, "fallback", "fallback name");
assertEqual(shapeConfig({ origin: { service_id: "s" } }, { id: "a", name: "a" }).origin.kind, "vpc", "vpc origin");

assertEqual(patchBody({}), null, "empty patch");
assertEqual(patchBody({ connectionLimit: 4 }), null, "limit below 5");
assertEqual(patchBody({ connectionLimit: 101 }), null, "limit above 100");
assertEqual(JSON.stringify(patchBody({ connectionLimit: "40" })), '{"origin_connection_limit":40}', "limit string");
assertEqual(JSON.stringify(patchBody({ caching: { disabled: true } })), '{"caching":{"disabled":true}}', "disable cache");
assertEqual(
  JSON.stringify(patchBody({ caching: { disabled: false, maxAge: 30, staleWhileRevalidate: 5 } })),
  '{"caching":{"disabled":false,"max_age":30,"stale_while_revalidate":5}}',
  "cache ttl",
);
assertEqual(patchBody({ caching: { disabled: false, maxAge: 0, staleWhileRevalidate: 5 } }), null, "max age 0 rejected");
assertEqual(patchBody({ origin: { host: "a b", port: 5432, database: "d", user: "u" } }), null, "bad host");
const origin = patchBody({ origin: { host: "db.example.com", port: 5432, database: "d", user: "u", password: "" } }) as { origin: Record<string, unknown> };
assertEqual(origin.origin.password, undefined, "blank password omitted");
assertEqual(patchBody({ name: "  " }), null, "blank name rejected");

const q = readQueries(
  {
    hourly: [
      { count: 80, sum: { queryLatency: 800, connectionLatency: 80, resultBytes: 4000 }, dimensions: { datetimeHour: now, cacheStatus: "hit", eventStatus: "complete" } },
      { count: 20, sum: { queryLatency: 1200, connectionLatency: 400, resultBytes: 1000 }, dimensions: { datetimeHour: now, cacheStatus: "miss", eventStatus: "complete" } },
      { count: 10, sum: { queryLatency: 500, connectionLatency: 20, resultBytes: 500 }, dimensions: { datetimeHour: earlier, cacheStatus: "transaction", eventStatus: "complete" } },
      { count: 3, dimensions: { datetimeHour: earlier, cacheStatus: "miss", eventStatus: "error" } },
    ],
    prior: [
      { count: 90, dimensions: { eventStatus: "complete" } },
      { count: 5, dimensions: { eventStatus: "error" } },
    ],
  },
  end,
);
assertEqual(q.queries24h?.total, 113, "total");
assertEqual(q.queries24h?.prior, 95, "prior");
assertEqual(q.queries24h?.hitRate, 0.8, "hit rate");
assertEqual(q.queries24h?.resultBytes, 5500, "result bytes");
assertEqual(q.errors24h?.total, 3, "errors");
assertEqual(q.errors24h?.prior, 5, "errors prior");
assertEqual(q.errors24h?.bars[20], 3, "error bucket");
assertEqual(Math.round((q.latency24h?.queryMs ?? 0) * 10) / 10, 22.7, "avg query latency");
assertEqual(Math.round(q.latency24h?.connectionMs ?? 0), 5, "avg conn latency");
assertEqual(q.latency24h?.bars[23], 20, "hour latency");
assertEqual(q.latency24h?.bars[0], null, "gap null");
assertEqual(readQueries(null, end).queries24h, null, "missing stays null");

const p = readPool(
  {
    pool: [
      { max: { currentPoolSize: 12, maxPoolSize: 60, waitingClients: 0 }, avg: { currentPoolSize: 6 }, dimensions: { datetimeHour: now, coloCode: "IAD" } },
      { max: { currentPoolSize: 20, maxPoolSize: 60, waitingClients: 2 }, avg: { currentPoolSize: 10 }, dimensions: { datetimeHour: now, coloCode: "LHR" } },
      { max: { currentPoolSize: 5, maxPoolSize: 60, waitingClients: 0 }, avg: { currentPoolSize: 2 }, dimensions: { datetimeHour: earlier, coloCode: "IAD" } },
    ],
  },
  end,
);
assertEqual(p?.peakOpen, 20, "peak open");
assertEqual(p?.maxPool, 60, "max pool");
assertEqual(p?.peakWaiting, 2, "waiting");
assertEqual(p?.locations, 2, "locations");
assertEqual(p?.bars[23], 20, "hour peak");
assertEqual(p?.avgOpen, 6, "avg open");

console.log("hyperdrive tests ok");
