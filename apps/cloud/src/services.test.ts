import {
  attachCreatedBinding,
  bindingVariable,
  inheritBindings,
  isServiceId,
  parseHyperdriveOrigin,
  readServiceRequest,
  validateResourceName,
  workerBinding,
} from "./services.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

assertEqual(bindingVariable("product-images"), "PRODUCT_IMAGES", "dashes become underscores");
assertEqual(bindingVariable("  acme db  "), "ACME_DB", "spaces collapse");
assertEqual(bindingVariable("2fa-keys"), "B_2FA_KEYS", "leading digit gets a prefix");
assert(isServiceId("r2"), "r2 is a service");
assert(!isServiceId("secret"), "secrets are not in the add-service catalog");
assertEqual(validateResourceName("r2", "product-images"), null, "valid r2 name");
assert(validateResourceName("r2", "A") !== null, "short r2 name is invalid");
assertEqual(validateResourceName("d1", "orders-preview"), null, "valid d1 name");
assert(validateResourceName("d1", "Orders") !== null, "uppercase d1 name is invalid");

const origin = parseHyperdriveOrigin("postgres://app:secret@db.example.com:5432/orders");
assert(origin, "parses postgres urls");
assertEqual(origin.host, "db.example.com", "host");
assertEqual(origin.database, "orders", "database");
assertEqual(origin.user, "app", "user");
assertEqual(origin.port, 5432, "port");
assert(parseHyperdriveOrigin("https://example.com/db") === null, "rejects non-db urls");

const created = { type: "r2" as const, name: "product-images", binding: "PRODUCT_IMAGES", resourceId: "product-images" };
assertEqual(workerBinding("r2", created, {}).type, "r2_bucket", "r2 binding type");
assertEqual(String(workerBinding("d1", { ...created, type: "d1", resourceId: "abc" }, {}).database_id), "abc", "d1 id");

const request = readServiceRequest({
  type: "r2",
  name: "product-images",
  workers: ["acme-web", "acme-api"],
});
assertEqual(request.binding, "PRODUCT_IMAGES", "binding from name");
assertEqual(request.workers.length, 2, "keeps both workers");

let threw = false;
try {
  readServiceRequest({ type: "r2", name: "product-images", workers: [] });
} catch {
  threw = true;
}
assert(threw, "empty workers is invalid");

threw = false;
try {
  readServiceRequest({ type: "r2", name: "product-images", workers: ["acme-web"], previewName: "bad name" });
} catch {
  threw = true;
}
assert(threw, "preview names cannot contain spaces");

const attached = attachCreatedBinding(
  [{ script: "acme-web", bindings: [] as { type: string; variable: string; resourceId: string; resourceName: string }[] }],
  { type: "kv", name: "obsolete-kv", binding: "OBSOLETE_KV", resourceId: "ns_1" },
  ["acme-web"],
);
assertEqual(attached[0]?.bindings[0]?.type, "kv_namespace", "kv scan type");
assertEqual(attached[0]?.bindings[0]?.variable, "OBSOLETE_KV", "kv binding name");
assertEqual(
  attachCreatedBinding(attached, { type: "kv", name: "obsolete-kv", binding: "OBSOLETE_KV", resourceId: "ns_1" }, ["acme-web"])[0]?.bindings
    .length,
  1,
  "does not duplicate the binding",
);

const inherited = inheritBindings([
  { type: "secret_text", name: "API_KEY", text: "redacted" },
  { type: "kv_namespace", name: "CACHE", namespace_id: "abc" },
  { type: "plain_text" },
]);
assertEqual(inherited.length, 2, "drops bindings without a name");
assertEqual(JSON.stringify(inherited[0]), JSON.stringify({ type: "secret_text", name: "API_KEY" }), "secrets inherit by name");
assertEqual(JSON.stringify(inherited[1]), JSON.stringify({ type: "kv_namespace", name: "CACHE" }), "kv inherits by name");

console.log("services tests passed");
