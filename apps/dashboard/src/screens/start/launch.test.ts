import { isNewWorkerName, LAUNCH_SERVICE_DEFS, serviceNameFor, matchesWorkerName, relativeModified } from "./launch-model.ts";

function assertEqual<T>(actual: T, expected: T, message: string) {
  if (actual !== expected) throw new Error(`${message}: expected ${String(expected)}, got ${String(actual)}`);
}

assertEqual(isNewWorkerName("my-first-project"), true, "valid name");
assertEqual(isNewWorkerName("a"), true, "single letter");
assertEqual(isNewWorkerName("Bad_Name"), false, "uppercase and underscore");
assertEqual(isNewWorkerName("-nope"), false, "leading dash");
assertEqual(isNewWorkerName("nope-"), false, "trailing dash");
assertEqual(matchesWorkerName("api-prod", ""), true, "empty query matches");
assertEqual(matchesWorkerName("api-prod", " API "), true, "case and trim");
assertEqual(matchesWorkerName("api-prod", "stage"), false, "miss");

const d1 = LAUNCH_SERVICE_DEFS.find((row) => row.id === "d1")!;
const ai = LAUNCH_SERVICE_DEFS.find((row) => row.id === "workers_ai")!;
assertEqual(serviceNameFor("shop", d1), "shop-db", "d1 name from worker");
assertEqual(serviceNameFor("", d1), "my-project-db", "placeholder before a worker name");
assertEqual(serviceNameFor("shop", ai), "", "ai has no resource name");
assertEqual(serviceNameFor("a".repeat(63), d1).length <= 63, true, "long names trimmed");

const now = Date.parse("2026-11-10T12:00:00.000Z");
assertEqual(relativeModified("2026-11-08T12:00:00.000Z", now), "2d ago", "days");
assertEqual(relativeModified("2026-10-20T12:00:00.000Z", now), "3w ago", "weeks");
assertEqual(relativeModified(null, now), "", "missing");

console.log("launch tests passed");
