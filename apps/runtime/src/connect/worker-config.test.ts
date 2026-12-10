import {
  applyWorkerConfig,
  bindingNameOk,
  cronOk,
  dropNamedBinding,
  flagsWithNodejs,
  mergeRateLimits,
  placementSettings,
  mergeVariable,
  nextNamespaceId,
  parseConfigRequest,
} from "./worker-config.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function throws(run: () => unknown, message: string): void {
  try {
    run();
  } catch {
    return;
  }
  throw new Error(message);
}

assert(bindingNameOk("API_URL"), "screaming name is ok");
assert(bindingNameOk("api_url"), "lowercase name is ok");
assert(!bindingNameOk("API-URL"), "dashes are not ok");
assert(cronOk("0 * * * *"), "hourly cron");
assert(!cronOk("0 * * *"), "four fields fail");
assert(!cronOk(""), "empty cron fails");

assertEqual(JSON.stringify(placementSettings(true)), JSON.stringify({ placement: { mode: "smart" } }), "smart placement on");
assertEqual(JSON.stringify(placementSettings(false)), JSON.stringify({ placement: {} }), "smart placement off is empty, not mode off");

assertEqual(flagsWithNodejs(["nodejs_compat", "other"], false).join(","), "other", "drops node flags");
assertEqual(flagsWithNodejs(["other"], true).join(","), "other,nodejs_compat", "adds nodejs_compat");
assertEqual(nextNamespaceId(["1001", "1002"]), "1003", "skips used namespaces");

const merged = mergeVariable(
  [
    { type: "secret_text", name: "API_KEY", text: "redacted" },
    { type: "plain_text", name: "OLD", text: "gone" },
  ],
  "OLD",
  "next",
);
assertEqual(merged.length, 2, "keeps secret and updated var");
assertEqual(JSON.stringify(merged[0]), JSON.stringify({ type: "secret_text", name: "API_KEY" }), "secret inherits by name");
assertEqual(JSON.stringify(merged[1]), JSON.stringify({ type: "plain_text", name: "OLD", text: "next" }), "var carries text");

const dropped = dropNamedBinding(
  [
    { type: "plain_text", name: "GONE", text: "x" },
    { type: "kv_namespace", name: "CACHE", namespace_id: "abc" },
  ],
  "GONE",
);
assertEqual(dropped.length, 1, "drops named binding");
assertEqual(JSON.stringify(dropped[0]), JSON.stringify({ type: "kv_namespace", name: "CACHE" }), "kv inherits by name");

const limits = mergeRateLimits(
  [
    { type: "plain_text", name: "ENV", text: "prod" },
    { type: "ratelimit", name: "OLD", namespace_id: "1001", simple: { limit: 1, period: 10 } },
  ],
  [{ name: "RATE", limit: 100, period: 60, namespaceId: "1001" }],
);
assertEqual(limits.length, 2, "replaces rate limits and keeps vars");
assertEqual(String(limits[0]?.name), "ENV", "non-rate binding stays first");
assertEqual(String(limits[1]?.namespace_id), "1001", "reuses namespace");
assertEqual(JSON.stringify((limits[1] as { simple?: unknown }).simple), JSON.stringify({ limit: 100, period: 60 }), "writes simple limit");

const parsed = parseConfigRequest({
  script: "acme-api",
  op: "ratelimit.set",
  limits: [{ name: "RATE", limit: 10, period: 10 }],
});
assert(parsed.op === "ratelimit.set" && parsed.limits.length === 1, "parses rate limit set");

throws(() => parseConfigRequest({ script: "acme-api", op: "cpu", cpuMs: 3 }), "cpu below 5 is invalid");
throws(() => parseConfigRequest({ script: "acme-api", op: "cron.set", crons: ["bad"] }), "bad cron is invalid");
throws(() => parseConfigRequest({ script: "acme-api", op: "secret.put", name: "KEY", value: "" }), "empty secret is invalid");
throws(() => parseConfigRequest({ script: "bad name", op: "logs", enabled: true }), "bad script is invalid");

// cron.set writes the schedules body Cloudflare documents: a top-level array of {cron}, with no wrapped fallback.
const scheduleCalls: { method: string; url: string; body: string | null }[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
  scheduleCalls.push({ method: init.method ?? "GET", url: String(input), body: init.body === undefined || init.body === null ? null : String(init.body) });
  return Response.json({ success: true, result: {} });
}) as typeof fetch;
try {
  await applyWorkerConfig("TOKEN", "account-1", { script: "acme-api", op: "cron.set", crons: ["0 * * * *", "30 2 * * *"] });
} finally {
  globalThis.fetch = realFetch;
}
assertEqual(scheduleCalls.length, 1, "one schedules PUT, no shape fallback");
assertEqual(scheduleCalls[0]!.method, "PUT", "cron.set is a PUT");
assertEqual(
  scheduleCalls[0]!.url,
  "https://api.cloudflare.com./client/v4/accounts/account-1/workers/scripts/acme-api/schedules",
  "schedules path",
);
assertEqual(scheduleCalls[0]!.body, JSON.stringify([{ cron: "0 * * * *" }, { cron: "30 2 * * *" }]), "a top-level array of {cron}");

console.log("worker-config tests passed");
