// Workers Builds cannot bind custom D1/R2 onto a preview it creates.
// Confirmed 2026-11-03 against public docs (no live account token in this repo):
// - POST /accounts/{id}/builds/triggers/{uuid}/builds accepts branch, commit_hash, and an optional
//   seed_repo file override (max 2 files). It has no bindings field.
//   https://developers.cloudflare.com/api/resources/workers_builds/subresources/triggers/methods/create_build/
// - Builds preview settings (previews_base_config) are build_command, deploy_command, root_directory,
//   and build-time environment_variables only. Runtime bindings are the Wrangler `previews` block.
//   https://developers.cloudflare.com/workers/ci-cd/builds/api-reference/
//   https://developers.cloudflare.com/workers/previews/configuration/
// - `npx wrangler preview` has no binding override. D1/R2 isolate only by a different database_id or
//   bucket_name in that block. Cloudflare auto-isolates Durable Objects and Containers only.
//   https://developers.cloudflare.com/workers/previews/resources/
// seed_repo could rewrite wrangler.json for one build. That is still the `previews` block, and a bad
// rewrite would either fail the build or leave databases we created unbound. Do not create them.

export const BUILDS_CANNOT_BIND_D1_R2 = "builds_cannot_bind_d1_r2";

// Required before any future isolate/copy. Not added to OAUTH_SCOPES or DEFAULT_SCOPES.
// Client first, then OAUTH_SCOPES, then reconnect. GET /client/v4/oauth/scopes was not called:
// no API token is stored locally (only OAUTH_CLIENT_ID / OAUTH_CLIENT_SECRET).
export const ISOLATION_SCOPES = {
  // Confirmed as an id in this repo (docs/cloudflare-connect.md, d1.ts). Not in the current grant.
  d1Write: "d1.write",
  // Same *.read / *.write shape as workers-r2.read and workers-kv-storage.write. Not catalog-confirmed.
  r2Write: "workers-r2.write",
  // Dashboard label "Workers Edit". Not workers-scripts.write (API token name, missing from the OAuth picker).
  // This client already rejects workers-scripts.read; read is workers-scripts.metadata_read.
  scriptsWrite: "workers-scripts.edit",
} as const;

export type PreviewResourceRequest = {
  mode: "default" | "isolated";
  copyFromProduction: boolean;
};

export type PreviewResourcePlan =
  | { ok: true; mode: "default"; copyFromProduction: false }
  | { ok: false; error: "invalid_input" | typeof BUILDS_CANNOT_BIND_D1_R2; detail: string };

const BIND_DETAIL =
  "Workers Builds cannot attach custom D1 or R2 to a preview. Bindings come only from the branch Wrangler previews block. No databases or buckets were created.";

export function planPreviewResources(body: Record<string, unknown>): PreviewResourcePlan {
  const mode = body.mode;
  if (mode !== undefined && mode !== "default" && mode !== "isolated") {
    return { ok: false, error: "invalid_input", detail: "mode must be default or isolated." };
  }
  const copy = body.copyFromProduction;
  if (copy !== undefined && typeof copy !== "boolean") {
    return { ok: false, error: "invalid_input", detail: "copyFromProduction must be a boolean." };
  }
  if (mode === "isolated") {
    return { ok: false, error: BUILDS_CANNOT_BIND_D1_R2, detail: BIND_DETAIL };
  }
  // Default does not copy. A true flag on default is not a seed job.
  return { ok: true, mode: "default", copyFromProduction: false };
}
