import assert from "node:assert/strict";
import { branchStatus, productionStatus, type StatusMap } from "./status.ts";

const liveMap: StatusMap = {
  description: "1 Workers, 0 bindings.",
  facts: [{ label: "Live version", value: "abc1234" }],
  urls: [{ env: "Production", enabled: true, href: "https://example.com" }],
};

const undeployed: StatusMap = {
  description: "1 Workers, 0 bindings.",
  facts: [{ label: "Live version", value: "Unavailable" }],
  urls: [],
};

assert.deepEqual(
  productionStatus(liveMap, undefined, true, "unknown"),
  { tone: "unknown", label: "Checking status" },
  "first load stays on checking",
);
assert.deepEqual(
  productionStatus(liveMap, null, true, "unknown"),
  { tone: "unknown", label: "Checking status" },
  "null probe while loading is still checking",
);
assert.deepEqual(
  productionStatus(liveMap, 200, false, "unknown"),
  { tone: "ok", label: "Live in production" },
  "a 200 is live even if analytics health is still unknown",
);
assert.deepEqual(
  productionStatus(liveMap, null, false, "ok"),
  { tone: "ok", label: "Live in production" },
  "ok health is live when the public probe fails",
);
assert.deepEqual(
  productionStatus(liveMap, 200, true, "ok"),
  { tone: "ok", label: "Live in production" },
  "refresh keeps live instead of flashing checking",
);
assert.deepEqual(
  productionStatus(liveMap, null, false, "unknown"),
  { tone: "unknown", label: "Status unknown" },
  "settled live with no probe and no health is unknown",
);
assert.deepEqual(
  productionStatus(liveMap, 503, false, "ok"),
  { tone: "bad", label: "Not serving" },
  "5xx wins over ok health",
);
assert.deepEqual(
  productionStatus(liveMap, 401, false, "ok"),
  { tone: "warn", label: "Sign-in required" },
  "401 is sign-in",
);
assert.deepEqual(
  productionStatus(liveMap, 200, false, "stale"),
  { tone: "warn", label: "Serving, with a warning" },
  "stale health is a warning even when the site answers",
);
assert.deepEqual(
  productionStatus(undeployed, undefined, false, "unknown"),
  { tone: "bad", label: "Not serving" },
  "no version and no URL is not serving",
);
assert.deepEqual(
  branchStatus({ siteStatus: null, health: { health: "ok" } }, ""),
  { tone: "preview", label: "Preview" },
  "preview with ok health does not stay unknown when probe is null",
);
assert.deepEqual(
  branchStatus(null, ""),
  { tone: "unknown", label: "Checking preview" },
  "missing preview detail is checking",
);

console.log("status.test.ts ok");
