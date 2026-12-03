import { checkArtifact, type ArtifactCheck } from "./artifact.ts";

const cases: [string, () => void][] = [];
function test(name: string, fn: () => void): void {
  cases.push([name, fn]);
}
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const CHECK: ArtifactCheck = { worker: "shop", attached: [{ binding: "DB", name: "shop-db", cloudflare_id: "db-1" }] };
const b64 = (text: string) => btoa(text);
const zeroB64 = (bytes: number) => btoa("\0".repeat(bytes));
const GOOD_CONFIG = {
  name: "shop",
  previews: { d1_databases: [{ binding: "DB", database_name: "shop-db", database_id: "db-1" }] },
};

function artifact(overrides: Record<string, unknown> = {}, config: Record<string, unknown> = GOOD_CONFIG) {
  return {
    config: { path: "wrangler.jsonc", text: JSON.stringify(config) },
    main_module: "index.js",
    modules: [{ name: "index.js", type: "esm", content_b64: b64("export default {}") }],
    ...overrides,
  };
}
function problemsOf(raw: unknown): string[] {
  const verdict = checkArtifact(raw, CHECK);
  assert(!verdict.ok, "expected refusal");
  return verdict.problems;
}
function refuses(raw: unknown, needle: string): void {
  const problems = problemsOf(raw);
  assert(problems.some((problem) => problem.includes(needle)), `expected "${needle}" in ${JSON.stringify(problems)}`);
}
const withConfig = (config: Record<string, unknown>) => artifact({}, config);

test("happy path returns previews, metadata and warnings", () => {
  const verdict = checkArtifact(
    artifact(
      {},
      {
        name: "shop",
        kv_namespaces: [{ binding: "KV", id: "x" }],
        previews: {
          d1_databases: GOOD_CONFIG.previews.d1_databases,
          compatibility_date: "2026-01-01",
          compatibility_flags: ["nodejs_compat"],
          vars: { A: "1" },
          observability: { enabled: true },
          limits: { cpu_ms: 10 },
        },
      },
    ),
    CHECK,
  );
  assert(verdict.ok, JSON.stringify(verdict));
  assert(verdict.previews.d1_databases[0]!.database_id === "db-1", "d1 parsed");
  const m = verdict.previews.metadata;
  assert(m.main_module === "index.js" && m.compatibility_date === "2026-01-01", "metadata base");
  assert(JSON.stringify(m.compatibility_flags) === '["nodejs_compat"]', "flags");
  assert(JSON.stringify(m.vars) === '{"A":"1"}' && JSON.stringify(m.observability) === '{"enabled":true}' && JSON.stringify(m.limits) === '{"cpu_ms":10}', "vars/obs/limits");
  assert(verdict.warnings.length === 1 && verdict.warnings[0]!.includes("kv_namespaces"), "top-level missing warning");
});

test("JSONC comments and trailing commas parse; previews {} is enough", () => {
  const text = `{ // c\n "name": "shop", "previews": {},\n}`;
  assert(checkArtifact(artifact({ config: { path: "wrangler.json", text } }), CHECK).ok, "jsonc ok");
});

test("toml and cf are refused", () => {
  refuses(artifact({ config: { path: "wrangler.toml", text: "name='shop'" } }), "only wrangler.json(c) is supported");
  refuses(artifact({ config: { path: "cf", text: "bindings.d1(" } }), "only wrangler.json(c) is supported");
});

test("bad JSONC, wrong name, env and missing previews are refused", () => {
  refuses(artifact({ config: { path: "wrangler.jsonc", text: "{ nope" } }), "not valid JSON");
  refuses(withConfig({ name: "other", previews: {} }), "config.name");
  refuses(withConfig({ name: "shop", previews: {}, env: { staging: {} } }), "config.env");
  refuses(withConfig({ name: "shop" }), "config.previews");
});

test("d1 entries need binding, database_name and database_id, and an attached id", () => {
  const entry = (e: Record<string, unknown>) => withConfig({ name: "shop", previews: { d1_databases: [e] } });
  refuses(entry({ database_name: "n", database_id: "db-1" }), "binding is required");
  refuses(entry({ binding: "DB", database_id: "db-1" }), "database_name is required");
  refuses(entry({ binding: "DB", database_name: "n" }), "database_id is required");
  refuses(entry({ binding: "DB", database_name: "n", database_id: "zzz" }), "previews.d1_databases[0] (DB): database is not attached to this Project; run resources.provision / resources.attach");
});

test("unsupported previews kinds and assets/migrations/containers are refused", () => {
  for (const key of ["kv_namespaces", "r2_buckets", "queues", "services", "durable_objects", "assets"]) {
    refuses(withConfig({ name: "shop", previews: { [key]: [] } }), `previews.${key}: not supported yet`);
  }
  refuses(withConfig({ name: "shop", previews: {}, assets: {} }), "config.assets: not supported yet");
  refuses(withConfig({ name: "shop", previews: {}, migrations: [] }), "config.migrations: not supported yet");
  refuses(withConfig({ name: "shop", previews: {}, secrets: {} }), "config.secrets: not supported yet");
  refuses(withConfig({ name: "shop", previews: { containers: [] } }), "previews.containers: not supported yet");
});

test("paid-only top-level keys use the provision text", () => {
  refuses(withConfig({ name: "shop", previews: {}, dispatch_namespaces: [] }), "Would leave Workers Free: dispatch namespace (Paid only)");
  refuses(withConfig({ name: "shop", previews: {}, worker_loaders: [] }), "Would leave Workers Free: worker loader (Paid only)");
  refuses(withConfig({ name: "shop", previews: {}, containers: [] }), "Would leave Workers Free: container (Paid only)");
});

test("main_module and module name rules", () => {
  refuses(artifact({ main_module: "missing.js" }), "main_module");
  for (const name of ["../x.js", "a\\b.js", "/abs.js"]) {
    refuses(artifact({ main_module: name, modules: [{ name, type: "esm", content_b64: "" }] }), "name must be relative");
  }
  const dup = { name: "index.js", type: "esm", content_b64: "" };
  refuses(artifact({ modules: [dup, dup] }), "duplicate module name");
  refuses(artifact({ modules: [{ name: "index.js", type: "esm", content_b64: "@@@@" }] }), "not valid base64");
  refuses(artifact({ modules: [{ name: "index.js", type: "bogus", content_b64: "" }] }), "type must be one of");
});

test("101 modules and a bundle over 3 MB are refused", () => {
  const many = Array.from({ length: 101 }, (_, i) => ({ name: `m${i}.js`, type: "esm", content_b64: "" }));
  refuses(artifact({ main_module: "m0.js", modules: many }), "at most 100");
  const big = zeroB64(3 * 1024 * 1024 + 1);
  refuses(artifact({ modules: [{ name: "index.js", type: "esm", content_b64: big }] }), "3 MB");
  const exact = zeroB64(3 * 1024 * 1024);
  assert(checkArtifact(artifact({ modules: [{ name: "index.js", type: "esm", content_b64: exact }] }), CHECK).ok, "exactly 3 MB passes");
});

test("problems are capped at five, config first", () => {
  const bad = { name: "index.js", type: "nope", content_b64: "@" };
  const problems = problemsOf({
    config: { path: "wrangler.jsonc", text: JSON.stringify({ name: "other", env: {}, dispatch_namespaces: [], assets: {} }) },
    main_module: "zzz",
    modules: [bad, bad, bad],
  });
  assert(problems.length === 5, `five problems, got ${problems.length}`);
  assert(problems[0]!.startsWith("config.name"), "config problems first");
});

test("non-object input is refused", () => {
  assert(problemsOf(null).length === 1, "null refused");
  refuses({ config: 1, modules: [], main_module: "x" }, "config:");
});

for (const [name, fn] of cases) {
  fn();
  console.log(`ok - ${name}`);
}
console.log("artifact tests passed");
