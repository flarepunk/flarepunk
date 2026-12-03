import { connectedWorkerNames, toWorkerSettings } from "./scan.ts";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function names(...rows: [string, object][]): Map<string, object> {
  return new Map(rows);
}

function sorted(values: string[]): string[] {
  return [...values].sort();
}

{
  const connected = connectedWorkerNames(
    "app",
    names(
      ["app", { bindings: [] }],
      ["consumer", { bindings: [{ type: "service", name: "MAIN", service: "app" }] }],
      ["cron", { bindings: [{ type: "service", name: "JOBS", service: "consumer" }] }],
      ["unrelated", { bindings: [{ type: "service", name: "OTHER", service: "elsewhere" }] }],
    ),
  );
  assertEqual(sorted(connected).join(","), "app,consumer,cron", "inbound service bindings should close transitively");
}

{
  const connected = connectedWorkerNames(
    "app",
    names(
      ["app", { queues: { producers: [{ binding: "Q", queue: "jobs" }] } }],
      ["consumer", { queues: { consumers: [{ queue: "jobs" }] } }],
    ),
  );
  assertEqual(sorted(connected).join(","), "app,consumer", "queue consumers of a member should join");
}

{
  const connected = connectedWorkerNames(
    "app",
    names(
      ["app", { bindings: [{ type: "service", name: "LOG", service: "shared-logger" }] }],
      ["shared-logger", { bindings: [] }],
      ["other-app", { bindings: [{ type: "service", name: "LOG", service: "shared-logger" }] }],
    ),
  );
  assertEqual(sorted(connected).join(","), "app,shared-logger", "outbound primary services should not pull other inbound clients");
}

{
  const connected = connectedWorkerNames(
    "app",
    names(
      ["app", { bindings: [] }],
      ["helper", { bindings: [{ type: "durable_object_namespace", name: "DO", script_name: "app" }] }],
    ),
  );
  assertEqual(sorted(connected).join(","), "app,helper", "durable object script_name should count as a worker binding");
}

{
  const connected = connectedWorkerNames(
    "app",
    names(
      ["app", { bindings: [{ type: "d1", name: "DB", database_id: "db-1" }, { type: "r2_bucket", name: "MEDIA", bucket_name: "media" }] }],
      ["cron", { bindings: [{ type: "d1", name: "DB", database_id: "db-1" }] }],
      ["ingest", { bindings: [{ type: "r2_bucket", name: "MEDIA", bucket_name: "media" }] }],
      ["other", { bindings: [{ type: "d1", name: "DB", database_id: "db-other" }] }],
    ),
  );
  assertEqual(sorted(connected).join(","), "app,cron,ingest", "shared D1 and R2 should join sibling workers");
}

{
  const connected = connectedWorkerNames(
    "app",
    names(
      ["app", { bindings: [{ type: "d1", name: "DB", database_id: "db-1" }] }],
      ["calendar-sync", { bindings: [] }],
    ),
  );
  assertEqual(sorted(connected).join(","), "app", "cron with no resource bindings should not join");
}

{
  const settings = toWorkerSettings({
    compatibility_date: "2024-09-23",
    compatibility_flags: ["nodejs_compat"],
    placement: { mode: "smart" },
    observability: { enabled: true, logs: { enabled: true } },
    limits: { cpu_ms: 30 },
    bindings: [{ type: "ratelimit", name: "RATE_LIMITER", namespace_id: "1001", simple: { limit: 100, period: 60 } }],
  });
  assertEqual(settings.compatibilityDate, "2024-09-23", "compatibility date should copy");
  assertEqual(settings.nodejsCompat, true, "nodejs_compat flag should be on");
  assertEqual(settings.observabilityLogs, true, "observability logs should be on");
  assertEqual(settings.smartPlacement, true, "smart placement should be on");
  assertEqual(settings.cpuMs, 30, "cpu limit should copy");
  assertEqual(settings.rateLimits.length, 1, "rate limit binding should copy");
  assertEqual(settings.rateLimits[0]?.name, "RATE_LIMITER", "rate limit name should copy");
  assertEqual(settings.rateLimits[0]?.namespaceId, "1001", "rate limit namespace should stringify");
  assertEqual(settings.rateLimits[0]?.limit, 100, "rate limit should copy");
  assertEqual(settings.rateLimits[0]?.period, 60, "rate limit period should copy");
}

{
  const settings = toWorkerSettings({
    ratelimits: [{ name: "RL", namespace_id: "1002", simple: { limit: 10, period: 10 } }],
    bindings: [{ type: "rate_limit", name: "RL", namespace_id: "1002", simple: { limit: 10, period: 10 } }],
  });
  assertEqual(settings.rateLimits.length, 1, "duplicate rate limits should collapse");
  assertEqual(settings.rateLimits[0]?.name, "RL", "top-level ratelimits should copy");
  assertEqual(settings.rateLimits[0]?.limit, 10, "rate limit should copy from either source");
}

{
  const settings = toWorkerSettings({ compatibility_flags: [] });
  assertEqual(settings.compatibilityDate, null, "missing date stays null");
  assertEqual(settings.nodejsCompat, false, "empty flags is off");
  assertEqual(settings.observabilityLogs, null, "missing observability stays null");
  assertEqual(settings.smartPlacement, null, "missing placement stays null");
  assertEqual(settings.rateLimits.length, 0, "no rate limits");
}

console.log("scan-graph.test.ts ok");
