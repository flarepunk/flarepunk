// Boundary rules shared by scripts/check-boundaries.mjs and the tests that keep them honest.
//
// Dashboard (apps/dashboard) — browser storage:
//   sessionStorage "fp-first-run"     the first-run UI flag (no ids, no tokens)
//   sessionStorage "fp-oauth-pending" the PKCE verifier and state of a sign-in that is in flight
//   sessionStorage "fp-form-stash"    what the user typed into a form, across the reload of an update (never a field whose
//                                     name looks like a credential; apps/dashboard/src/form-stash.ts)
//   localStorage   "fp-runtime-url"   the user's backend URL (public on the internet, not a secret)
//
// Everything else stays out of storage: the runtime bearer, OAuth codes and refresh tokens live in memory only, so a
// stolen or synced browser profile cannot replay them. Any other key, and any other storage API (clear(), key(),
// length), fails the check — widening this list is a deliberate, reviewed change.
//
// Dashboard (apps/dashboard) — IndexedDB:
//   apps/dashboard/src/device-key.ts is the only module that may name `indexedDB`. It holds "remember this device": one
//   record per backend origin with a device id and an ECDSA P-256 CryptoKey generated with `extractable: false`, so the
//   browser will not export it. No bearer and no long-lived secret is in that record; the private key never leaves the
//   browser and only its public half is registered with the runtime. Any other dashboard module naming IndexedDB fails
//   the check: a second place to keep a key is a second place to leak one.

export const dashboardSessionStorage = {
  pattern: /sessionStorage\.(?!(getItem|setItem|removeItem)\("(fp-first-run|fp-oauth-pending|fp-form-stash)")/,
  label: "sessionStorage (only the fp-first-run, fp-oauth-pending and fp-form-stash keys are allowed)",
};

export const dashboardLocalStorage = {
  pattern: /localStorage\.(?!(getItem|setItem|removeItem)\("fp-runtime-url")/,
  label: "localStorage (only the fp-runtime-url key is allowed)",
};

export const dashboardIndexedDb = {
  needle: "indexedDB",
  exemptPaths: ["apps/dashboard/src/device-key.ts"],
  label: "IndexedDB (only apps/dashboard/src/device-key.ts may use it)",
};

/** True when `path` is one of a needle rule's exempt paths: the check and the tests agree on the predicate. */
export function isExempt(path, rule) {
  return (rule.exemptPaths ?? []).some((prefix) => path.startsWith(prefix) || path.includes(`/${prefix}`));
}

// Runtime (apps/runtime) — the Worker that holds the user's Cloudflare grant.
//
// `CF_API_TOKEN` is the self-hosted escape hatch (an operator's own token in a wrangler secret), so only three files may
// name it: the env type that declares it, the module that calls the API with it, and the example dev vars file. Nothing
// else, and no browser storage at all.
export const runtimeCfApiTokenExempt = [
  "apps/runtime/src/env.ts",
  "apps/runtime/src/cloudflare.ts",
  "apps/runtime/.dev.vars.example",
];

// One path to Cloudflare tokens: the grant refresh and the returning sign-in are the only modules allowed to reach the
// token endpoint. A third caller would be a second place that can mint, rotate or leak the user's grant.
export const runtimeTokenPaths = ["apps/runtime/src/grant.ts", "apps/runtime/src/signin.ts"];
export const runtimeTokenNeedles = ["dash.cloudflare.com/oauth2/token"];

/** An INSERT into a table whose label/name columns are sealed with sealField (or the runtime's sealProjectFields). */
export const projectTableInsert = /INSERT (OR IGNORE )?INTO (projects|project_resources|project_previews|project_repos|activity)\b/;

// The /v1 operations the CLI uses write `projects` and `project_resources` unsealed, exactly as they did before the
// connect code was ported. Sealing them is a separate, product-level change; until then this is the only exemption.
export const runtimeSealExempt = ["apps/runtime/src/handlers.ts"];

// Cloud (apps/cloud) — the stateless Worker.
//
// It provisions a user's runtime, serves the two operator tables and takes feedback. It holds no user data, no grant
// and no session, so it binds one D1 database and nothing else: a KV namespace, an R2 bucket, a queue or a Durable
// Object would be a place to keep what this Worker must not keep. Invocation logs stay off because they record the
// request URL, and a provisioner URL carries a continuation.
export const cloudForbiddenBindings = ["kv_namespaces", "r2_buckets", "durable_objects", "queues"];

/** The only tables this Worker's D1 may end up with: operator data, plus what D1 and wrangler create themselves. */
export const cloudOperatorTables = ["feedback", "entitlements", "templates", "d1_migrations", "_cf_KV", "sqlite_sequence"];

/** Problems in a parsed wrangler config for apps/cloud. Empty means the config is stateless. */
export function cloudConfigProblems(config) {
  const problems = [];
  for (const key of cloudForbiddenBindings) {
    if (config[key] !== undefined) problems.push(`binds ${key} (the cloud Worker keeps no user data: no KV, R2, queue or Durable Object)`);
  }
  const databases = Array.isArray(config.d1_databases) ? config.d1_databases : [];
  if (databases.length > 1) problems.push(`binds ${databases.length} D1 databases (exactly one, holding the operator tables)`);
  if (config.observability?.logs?.invocation_logs !== false) {
    problems.push("observability.logs.invocation_logs must be false (invocation logs record request URLs)");
  }
  return problems;
}

/** Tables the replayed cloud migrations leave behind that are not operator tables. Empty means the set is a subset. */
export function cloudTableProblems(tables) {
  return tables.filter((name) => !cloudOperatorTables.includes(name));
}

// Runtime key material and client secrets never appear in this Worker's source: the runtime mints SESSION_KEY,
// FIELD_KEY and BOOTSTRAP_TOKEN itself, seals its own fields, and the public OAuth client has no secret to name.
export const cloudForbiddenNeedles = ["TOKEN_ENCRYPTION_KEY", "client_secret", "sealForSession", "SESSION_KEY", "FIELD_KEY", "BOOTSTRAP_TOKEN"];

// The provisioner and the MCP relay are stateless: they may read and write the user's Cloudflare account and forward a
// request, never this Worker's storage. Both are checked against the same needle.
export const cloudStatelessDbNeedle = "env.DB";
export const cloudStatelessPaths = ["apps/cloud/src/provisioner/", "apps/cloud/src/relay.ts"];

// Tripwire, not a parser: a console call that mentions a token, code, verifier, ticket or nonce is refused. The
// lookbehind lets a property read of an error code through (`error?.code`, `parsed?.errors?.[0]?.code`), and the match
// stops at the end of the line, so a call spread over several lines is not inspected. Logging a credential is the kind
// of mistake a reviewer catches once and a check catches every time.
export const runtimeTokenLog = {
  pattern: /console\.(?:log|error|warn|info|debug)\([^)\n]*(?<![.\w$])(?:token|refreshToken|accessToken|code|verifier|ticket|nonce)\b/,
  label: "console.* with a token, code, verifier, ticket or nonce",
};
