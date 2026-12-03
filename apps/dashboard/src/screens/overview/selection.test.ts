import assert from "node:assert/strict";
import {
  decodeSelection,
  encodeSelection,
  fallbackView,
  filterJumpItems,
  jumpItems,
  resourceKey,
  sameSelection,
  searchWithSelection,
  selectionExists,
  selectionFromSearch,
  viewForSelection,
  type CanvasSelection,
} from "./selection.ts";
import type { Resource, Route, Worker } from "./model.ts";

function worker(script: string, resources: Resource[] = []): Worker {
  return {
    name: script,
    script,
    summary: "Worker",
    health: "ok",
    healthDetail: "",
    variables: 0,
    secrets: 0,
    links: [],
    bindings: [],
    resources,
  };
}

const files: Resource = {
  name: "Customer files",
  summary: "Uploads",
  kind: "r2",
  detail: "FILES · acme-files",
  variable: "FILES",
  shared: true,
  resourceId: "acme-files",
};

const other: Resource = {
  name: "Customer files",
  summary: "Thumbnails",
  kind: "r2",
  detail: "UPLOADS · acme-files",
  variable: "UPLOADS",
  shared: true,
  resourceId: "acme-files",
};

const flags: Resource = {
  name: "Feature switches",
  summary: "Flags",
  kind: "kv",
  detail: "FLAGS",
  variable: "FLAGS",
  resourceId: "flags-preview",
};

const workers = [worker("acme-web", [files, flags]), worker("acme-api", [other])];

const routes: Route[] = [
  {
    address: "acme.com/*",
    type: "Custom domain",
    target: "acme-web",
    env: "Production",
    enabled: true,
    cdn: "Proxied",
    zone: "Active",
    zoneId: "a".repeat(32),
    zoneName: "acme.com",
    ssl: "Full",
    https: "On",
    minTls: "1.2",
    waf: "On",
    bots: "On",
  },
];

assert.equal(resourceKey(files), "acme-files", "prefers resourceId");
assert.equal(resourceKey({ name: "Solo", summary: "", kind: "kv", detail: "NS_1" }), "NS_1", "falls back to detail");
assert.equal(resourceKey({ name: "Solo", summary: "", kind: "kv", detail: "" }), "Solo", "falls back to name");
assert.equal(resourceKey(files), resourceKey(other), "shared copies share a key");

const resourceSel: CanvasSelection = { type: "resource", kind: "r2", id: "acme-files" };
assert.equal(encodeSelection(resourceSel), "resource:r2:acme-files");
assert.deepEqual(decodeSelection("resource:r2:acme-files"), resourceSel);
assert.deepEqual(decodeSelection(encodeSelection({ type: "worker", script: "acme-web" })), { type: "worker", script: "acme-web" });
assert.deepEqual(
  decodeSelection(encodeSelection({ type: "route", address: "acme.com/*", env: "Production", routeType: "Custom domain" })),
  { type: "route", address: "acme.com/*", env: "Production", routeType: "Custom domain" },
);
assert.equal(decodeSelection("nope"), null);
assert.equal(decodeSelection("resource:not-a-kind:x"), null);

assert.deepEqual(selectionFromSearch("?sel=resource:r2:acme-files"), resourceSel);
assert.equal(searchWithSelection("", resourceSel), "?sel=resource%3Ar2%3Aacme-files");
assert.equal(selectionFromSearch(searchWithSelection("", resourceSel))?.id, "acme-files");
assert.equal(searchWithSelection("?sel=resource:r2:acme-files", null), "");
assert.equal(searchWithSelection("?foo=1", resourceSel).includes("foo=1"), true, "keeps other params");

assert.equal(sameSelection(resourceSel, { type: "resource", kind: "r2", id: "acme-files" }), true);
assert.equal(sameSelection(resourceSel, { type: "resource", kind: "r2", id: "other" }), false);
assert.equal(sameSelection({ type: "worker", script: "a" }, { type: "worker", script: "a" }), true);

assert.equal(selectionExists(resourceSel, workers, routes), true);
assert.equal(selectionExists({ type: "resource", kind: "r2", id: "missing" }, workers, routes), false);
assert.equal(selectionExists({ type: "worker", script: "acme-web" }, workers, routes), true);
assert.equal(selectionExists({ type: "route", address: "acme.com/*", env: "Production", routeType: "Custom domain" }, workers, routes), true);

const view = viewForSelection(resourceSel, workers, routes);
assert.equal(view?.title, "Customer files");
assert.equal(view?.sharedCount, 2, "shared across two workers");
assert.equal(view?.icon, "r2");
assert.equal(viewForSelection({ type: "worker", script: "ghost" }, workers, routes), null);
assert.equal(fallbackView({ type: "worker", script: "ghost" }).title, "ghost");

const colon: CanvasSelection = { type: "worker", script: "acme:web" };
assert.deepEqual(decodeSelection(encodeSelection(colon)), colon, "round-trips colon in script");

const jump = jumpItems(workers, routes);
assert.equal(jump.filter((item) => item.group === "Workers").length, 2);
assert.equal(jump.filter((item) => item.group === "Services").length, 2, "shared resource listed once");
assert.equal(jump.some((item) => item.label === "Customer files" && item.selection.type === "resource"), true);
assert.equal(jump.some((item) => item.label === "acme.com/*"), true);
assert.equal(filterJumpItems(jump, "files").some((item) => item.label === "Customer files"), true);
assert.equal(filterJumpItems(jump, "FLAGS").some((item) => item.label === "Feature switches"), true);
assert.equal(filterJumpItems(jump, "worker").every((item) => item.group === "Workers"), true);
assert.equal(filterJumpItems(jump, "nope").length, 0);
assert.equal(filterJumpItems(jump, "fi").every((item) => `${item.label} ${item.hint} ${item.keywords}`.toLowerCase().includes("fi")), true);
assert.equal(filterJumpItems(jump, "fi").some((item) => item.label === "Customer files"), true);
assert.equal(filterJumpItems(jump, "acme-web").some((item) => item.selection.type === "worker" && item.selection.script === "acme-web"), true);
