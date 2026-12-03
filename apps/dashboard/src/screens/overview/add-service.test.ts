import { applyCreatedService, bindingVariable, CATALOG, categoryCount, filterCatalog } from "./add-service-catalog.ts";
import type { Worker } from "./model.ts";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${String(expected)}, got ${String(actual)}`);
}

assertEqual(CATALOG.length, 14, "catalog has 14 services");
assertEqual(categoryCount("all"), 14, "all count");
assertEqual(categoryCount("store"), 6, "store count");
assertEqual(categoryCount("background"), 2, "background count");
assertEqual(categoryCount("ai"), 3, "ai count");
assertEqual(categoryCount("web"), 3, "web count");
assertEqual(filterCatalog("sqlite", "all").map((row) => row.id).join(","), "d1", "search sqlite finds D1");
assertEqual(filterCatalog("", "web").length, 3, "web category");
assertEqual(bindingVariable("product-images"), "PRODUCT_IMAGES", "binding name");

const createDisabled = (workers: string[], name: string) => workers.length === 0 || !name.trim();
assertEqual(createDisabled([], "bucket"), true, "empty connect-to disables create");
assertEqual(createDisabled(["api"], "bucket"), false, "one worker enables create");

const worker = {
  name: "acme-web",
  script: "acme-web",
  summary: "Primary Worker",
  health: "ok",
  healthDetail: "",
  variables: 0,
  secrets: 0,
  links: [],
  bindings: [],
  resources: [],
} satisfies Worker;
const patched = applyCreatedService([worker], {
  type: "kv",
  name: "obsolete-kv",
  binding: "OBSOLETE_KV",
  resourceId: "ns_1",
  workers: ["acme-web"],
});
assertEqual(patched[0]?.resources[0]?.name, "obsolete-kv", "created kv appears on the worker");
assertEqual(patched[0]?.resources[0]?.kind, "kv", "created kv keeps kind");
assertEqual(applyCreatedService(patched, {
  type: "kv",
  name: "obsolete-kv",
  binding: "OBSOLETE_KV",
  resourceId: "ns_1",
  workers: ["acme-web"],
})[0]?.resources.length, 1, "same binding is not duplicated");

console.log("add-service tests passed");
