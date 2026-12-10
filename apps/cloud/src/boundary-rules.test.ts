import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
// The cloud Worker's statelessness rules live in scripts/boundary-rules.mjs so the boundary check and this test agree.
import {
  cloudConfigProblems,
  cloudForbiddenNeedles,
  cloudOperatorTables,
  cloudStatelessDbNeedle,
  cloudStatelessPaths,
  cloudTableProblems,
} from "../../../scripts/boundary-rules.mjs";
import { cloudTables, isCloudRoute, relayTarget } from "./allowlist.ts";

function wrangler(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8")) as Record<string, unknown>;
}

// The two configs that ship. The gitignored local one is not checked: it carries an operator's own ids.
const shipped = ["wrangler.json", "wrangler.production.example.json"];

test("the shipped cloud configs are stateless", () => {
  for (const path of shipped) assert.deepEqual(cloudConfigProblems(wrangler(path)), [], path);
});

test("any KV, R2, queue or Durable Object binding fails the config rule", () => {
  for (const key of ["kv_namespaces", "r2_buckets", "durable_objects", "queues"]) {
    const problems = cloudConfigProblems({ ...wrangler("wrangler.json"), [key]: [{}] });
    assert.equal(problems.length, 1, key);
    assert.match(problems[0]!, new RegExp(key));
  }
});

test("a second D1 binding fails the config rule", () => {
  const base = wrangler("wrangler.json");
  const one = base.d1_databases as unknown[];
  assert.deepEqual(cloudConfigProblems({ ...base, d1_databases: [...one, ...one] }).length, 1);
  assert.deepEqual(cloudConfigProblems({ ...base, d1_databases: one }), []);
});

test("invocation logs must be explicitly off", () => {
  const base = wrangler("wrangler.json");
  const off = { enabled: true, logs: { enabled: true, invocation_logs: false } };
  assert.deepEqual(cloudConfigProblems({ ...base, observability: off }), []);
  for (const observability of [{ enabled: true }, { enabled: true, logs: { enabled: true } }, { enabled: true, logs: { enabled: true, invocation_logs: true } }]) {
    assert.equal(cloudConfigProblems({ ...base, observability }).length, 1, JSON.stringify(observability));
  }
});

test("only the operator tables may survive the cloud migrations", () => {
  assert.deepEqual(cloudTableProblems([...cloudOperatorTables]), []);
  assert.deepEqual(cloudTableProblems(["feedback"]), []);
  for (const table of ["connections", "projects", "accounts", "organizations", "access_tokens", "oauth_codes", "activity"]) {
    assert.deepEqual(cloudTableProblems(["feedback", table]), [table]);
  }
  assert.deepEqual(cloudOperatorTables, ["feedback", "entitlements", "templates", "d1_migrations", "_cf_KV", "sqlite_sequence"]);
});

// The Worker's own allowlist and the boundary rule are two lists of one concept; this keeps them from drifting.
test("the route allowlist and the boundary rule agree on the operator tables", () => {
  const infrastructure = ["d1_migrations", "_cf_KV", "sqlite_sequence"];
  assert.deepEqual(cloudOperatorTables.filter((table) => !infrastructure.includes(table)), [...cloudTables]);
});

test("the legacy hosted routes are gone", () => {
  for (const path of ["/cloud/v1/connect/status", "/cloud/v1/connect/feedback", "/cloud/v1/accounts", "/cloud/v1/ai-consent", "/mcp", "/oauth/token"]) {
    assert.equal(isCloudRoute("GET", path), false, path);
    assert.equal(isCloudRoute("POST", path), false, path);
  }
});

test("the forbidden needles cover runtime key material and client secrets", () => {
  assert.deepEqual(cloudForbiddenNeedles, ["TOKEN_ENCRYPTION_KEY", "client_secret", "sealForSession", "SESSION_KEY", "FIELD_KEY", "BOOTSTRAP_TOKEN"]);
  assert.equal(cloudStatelessDbNeedle, "env.DB");
  assert.deepEqual(cloudStatelessPaths, ["apps/cloud/src/provisioner/", "apps/cloud/src/relay.ts"]);
});

// The relay is the second stateless module: it forwards a request and touches nothing here.
test("the relay neither reads this Worker's storage nor claims a front door", () => {
  const source = readFileSync(new URL("./relay.ts", import.meta.url), "utf8");
  assert.equal(source.includes(cloudStatelessDbNeedle), false);
  assert.equal(/\benv\b\s*:/.test(source), false, "relay.ts takes no env");
  assert.equal(source.includes("x-flarepunk-front-door"), true, "it strips the claim, so the name is there to strip");
});

// The relay is part of the surface the allowlist describes, but it is a shape, not a fixed path.
test("the allowlist knows the relay's shape and nothing wider", () => {
  assert.deepEqual(relayTarget("/acme/mcp"), { label: "acme", path: "/mcp" });
  assert.equal(isCloudRoute("POST", "/acme/mcp"), true);
  assert.equal(isCloudRoute("GET", "/acme/oauth/token"), true);
  assert.equal(isCloudRoute("GET", "/SHOP/mcp"), false);
  assert.equal(isCloudRoute("GET", "/acme/connect/status"), false);
});
