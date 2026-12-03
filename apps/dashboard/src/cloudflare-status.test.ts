import assert from "node:assert/strict";
import { connectOutages } from "./cloudflare-status.ts";

const popOnly = {
  incidents: [
    {
      id: "snth5ero95rz",
      name: "Network Performance Issues in Ashburn, IAD",
      impact: "minor",
      status: "monitoring",
      shortlink: "https://www.cloudflarestatus.com/incidents/snth5ero95rz",
      components: [{ name: "Ashburn, United States - (IAD)", status: "degraded_performance" }],
    },
  ],
};

const apiDown = {
  incidents: [
    {
      id: "api1",
      name: "API errors",
      impact: "major",
      status: "identified",
      shortlink: "https://www.cloudflarestatus.com/incidents/api1",
      components: [
        { name: "API", status: "partial_outage" },
        { name: "Ashburn, United States - (IAD)", status: "degraded_performance" },
      ],
    },
    {
      id: "old",
      name: "Resolved Workers issue",
      impact: "critical",
      status: "resolved",
      components: [{ name: "Workers" }],
    },
    {
      id: "dash",
      name: "Dashboard login failing",
      impact: "critical",
      status: "investigating",
      components: [{ name: "Dashboard" }, { name: "Blog" }],
    },
  ],
};

assert.deepEqual(connectOutages(popOnly), [], "a location-only incident is not a Connect outage");
assert.deepEqual(connectOutages({ incidents: [] }), []);
assert.deepEqual(connectOutages(null), []);

const shown = connectOutages(apiDown);
assert.equal(shown.length, 2);
assert.equal(shown[0]?.id, "dash", "critical sorts ahead of major");
assert.deepEqual(shown[0]?.components, ["Dashboard"]);
assert.deepEqual(shown[1]?.components, ["API"]);
assert.equal(shown.some((item) => item.id === "old"), false, "resolved incidents stay hidden");

console.log("cloudflare-status.test.ts ok");
