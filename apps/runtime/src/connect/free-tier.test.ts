import { bindingsOf, check, configBlockers, context, evaluate, FREE_LIMITS, provisionGate } from "./free-tier.ts";
import type { InfraDocument, InfraWorker } from "./infra-cache.ts";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function worker(script: string, types: string[], extra: Partial<InfraWorker> = {}): InfraWorker {
  return {
    script,
    bindings: types.map((type, i) => ({ type, variable: `B${i}`, resourceId: `${type}-${i}`, resourceName: `${type}-${i}` })),
    crons: [],
    handlers: null,
    settings: { compatibilityDate: null, nodejsCompat: null, observabilityLogs: null, smartPlacement: null, cpuMs: null, rateLimits: [] },
    health: "ok",
    healthDetail: "",
    ...extra,
  };
}

function doc(workers: InfraWorker[]): InfraDocument {
  return {
    graphVersion: 6,
    partial: false,
    primary: workers[0]?.script ?? "",
    previewOnly: false,
    modifiedOn: null,
    version: null,
    deployedOn: null,
    urls: [],
    routes: [],
    workers,
    database: null,
    databases: [],
  };
}

assertEqual(configBlockers(doc([worker("app", ["d1", "kv_namespace", "r2_bucket", "queue", "ai"])])).length, 0, "free products have no blockers");
assertEqual(configBlockers(doc([worker("app", ["dispatch_namespace"])])).length, 1, "dispatch namespace blocks");
assertEqual(configBlockers(doc([worker("app", ["container"]), worker("api", ["containers"])])).length, 2, "each paid type reported once");
assertEqual(configBlockers(doc([worker("app", ["worker_loader"]), worker("api", ["worker_loader"])])).length, 1, "same paid type deduped");

const cpu = worker("app", []);
cpu.settings.cpuMs = 50;
assertEqual(configBlockers(doc([cpu])).length, 1, "cpu_ms above 10 blocks");
const cpuOk = worker("app", []);
cpuOk.settings.cpuMs = 10;
assertEqual(configBlockers(doc([cpuOk])).length, 0, "cpu_ms at 10 is fine");

assertEqual(configBlockers(doc([worker("a", [], { crons: ["* * * * *", "0 * * * *", "1 * * * *"] }), worker("b", [], { crons: ["2 * * * *", "3 * * * *"] })])).length, 0, "5 crons fit");
assertEqual(configBlockers(doc([worker("a", [], { crons: ["1", "2", "3"] }), worker("b", [], { crons: ["4", "5", "6"] })])).length, 1, "6 crons block");

const shared = doc([worker("a", ["kv_namespace"]), worker("b", ["kv_namespace"])]);
assertEqual(bindingsOf(shared, "kv_namespace").length, 1, "shared resource counted once");
assertEqual(bindingsOf(shared, "d1").length, 0, "absent type is empty");

assertEqual(check("x", "X", FREE_LIMITS.kvWritesDay, FREE_LIMITS.kvWritesDay, "count", "day").ok, true, "at the limit is within");
assertEqual(check("x", "X", FREE_LIMITS.kvWritesDay + 1, FREE_LIMITS.kvWritesDay, "count", "day").ok, false, "over the limit fails");

const within = check("a", "A", 10, 100, "count", "day");
const over = check("b", "B", 200, 100, "count", "day");
assertEqual(evaluate([], [within], []).eligible, true, "all checks within is eligible");
assertEqual(evaluate([], [within, over], []).eligible, false, "any check over is not eligible");
assertEqual(evaluate(["paid"], [within], []).eligible, false, "blocker is not eligible");
assertEqual(evaluate([], [within], ["KV"]).eligible, true, "unmeasured service does not block");

const ctx = context("t", "acct", new Date("2026-11-23T15:30:00Z"));
assertEqual(ctx.vars.day, "2026-11-23T00:00:00.000Z", "daily window starts at UTC midnight");
assertEqual(ctx.vars.month, "2026-11-01T00:00:00.000Z", "monthly window starts on the 1st UTC");
assertEqual(ctx.vars.recent, "2026-11-22T15:30:00.000Z", "recent window is 24h");

assertEqual(provisionGate({ bindingType: "d1" }).allowed, true, "d1 is allowed; Cloudflare enforces the Free limits");
for (const bindingType of ["dispatch_namespace", "container", "worker_loader"]) {
  const verdict = provisionGate({ bindingType });
  assertEqual(!verdict.allowed && verdict.reason.includes("Paid only"), true, `${bindingType} refused`);
}

console.log("free-tier tests passed");
