import { isFreeTierEligible } from "./free-tier.ts";

function assertEqual<T>(actual: T, expected: T, message: string) {
  if (actual !== expected) throw new Error(`${message}: expected ${String(expected)}, got ${String(actual)}`);
}

assertEqual(isFreeTierEligible([]), true, "no bindings is eligible");
assertEqual(isFreeTierEligible(["d1", "kv_namespace", "r2_bucket", "queue", "durable_object_namespace"]), true, "common free-plan products stay eligible");
assertEqual(isFreeTierEligible(["ai", "vectorize", "workflow", "hyperdrive"]), true, "capped free products stay eligible");
assertEqual(isFreeTierEligible(["dispatch_namespace"]), false, "Workers for Platforms requires Paid");
assertEqual(isFreeTierEligible(["d1", "worker_loader"]), false, "Dynamic Workers loader requires Paid");
assertEqual(isFreeTierEligible(["containers"]), false, "Containers require Paid");
assertEqual(isFreeTierEligible(["container"]), false, "container binding requires Paid");

console.log("free-tier tests passed");
