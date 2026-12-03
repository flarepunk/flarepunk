import { getNodeValue, parseTree, type ParseError } from "jsonc-parser";
import { PAID_ONLY_BINDING_TYPES } from "../free-tier.ts";

/**
 * Pure validation of the built Worker an agent sends to `workers.update_from_artifact`. No fetch, no DB, no Env:
 * a bad artifact is refused before any Cloudflare call. The tool acts on the verdict.
 */

export type ArtifactModuleType = "esm" | "cjs" | "text" | "data" | "wasm" | "sourcemap";
export type ArtifactModule = { name: string; type: ArtifactModuleType; content_b64: string };
export type Artifact = { config: { path: string; text: string }; main_module: string; modules: ArtifactModule[] };
/** The Project's Worker and its attached D1 Resources; the caller already has both. */
export type ArtifactCheck = { worker: string; attached: { binding: string; name: string; cloudflare_id: string }[] };
export type ArtifactVerdict =
  | {
      ok: true;
      artifact: Artifact;
      previews: { d1_databases: { binding: string; database_name: string; database_id: string }[]; metadata: Record<string, unknown> };
      warnings: string[];
    }
  | { ok: false; problems: string[] };

export const MAX_PROBLEMS = 5;
export const MAX_MODULES = 100;
/** Workers Free script size limit. Unverified whether it counts compressed size; the decoded total is the stricter reading. */
export const MAX_BUNDLE_BYTES = 3 * 1024 * 1024;

const MODULE_TYPES: ReadonlySet<string> = new Set(["esm", "cjs", "text", "data", "wasm", "sourcemap"]);
const PREVIEW_ALLOWED_KEYS: ReadonlySet<string> = new Set(["d1_databases", "vars", "observability", "limits", "compatibility_date", "compatibility_flags"]);
/** Refused wherever they appear (spec: "assets, migrations, containers and secrets are refused"). */
const REFUSED_EVERYWHERE = ["assets", "migrations", "containers", "secrets"];
/**
 * Top-level keys that bind something. When one is absent from `previews` the preview runs without it, which is what
 * wrangler's "missing preview bindings" note warns about.
 */
const TOP_LEVEL_BINDING_KEYS = [
  "d1_databases",
  "kv_namespaces",
  "r2_buckets",
  "queues",
  "services",
  "durable_objects",
  "vectorize",
  "hyperdrive",
  "analytics_engine_datasets",
  "ai",
  "browser",
  "send_email",
  "vars",
];
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Decoded size of a base64 string, or null when it is not valid base64. */
function decodedSize(b64: string): number | null {
  if (b64.length % 4 !== 0 || !BASE64.test(b64)) return null;
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return (b64.length / 4) * 3 - padding;
}

/** The kind as resources.provision words it: the singular binding type, underscores as spaces. */
function paidKind(key: string): string | null {
  // Config keys are plural (dispatch_namespaces); the set holds the singular binding types (dispatch_namespace).
  const singular = key.replace(/s$/, "");
  if (PAID_ONLY_BINDING_TYPES.has(key) || PAID_ONLY_BINDING_TYPES.has(singular)) return singular.replace(/_/g, " ");
  return null;
}

export function checkArtifact(raw: unknown, check: ArtifactCheck): ArtifactVerdict {
  const problems: string[] = [];
  const warnings: string[] = [];
  const full = () => problems.length >= MAX_PROBLEMS;
  const problem = (text: string) => {
    if (!full()) problems.push(text);
  };

  if (!isObject(raw)) return { ok: false, problems: ["artifact: must be an object"] };
  const config = raw.config;
  const modulesRaw = raw.modules;
  const mainModule = raw.main_module;

  let previews: { d1_databases: { binding: string; database_name: string; database_id: string }[]; metadata: Record<string, unknown> } = { d1_databases: [], metadata: {} };

  // --- config ---
  if (!isObject(config) || typeof config.path !== "string" || typeof config.text !== "string") {
    problem("config: must be { path, text } strings");
  } else if (config.path !== "wrangler.jsonc" && config.path !== "wrangler.json") {
    problem(`config.path (${config.path.slice(0, 60)}): only wrangler.json(c) is supported`);
  } else {
    const errors: ParseError[] = [];
    const root = parseTree(config.text, errors, { allowTrailingComma: true });
    if (!root || errors.length > 0 || root.type !== "object") {
      problem(`config.text (${config.path}): not valid JSON or JSONC`);
    } else {
      const value = getNodeValue(root) as Record<string, unknown>;
      if (value.name !== check.worker) {
        problem(`config.name: must equal this Project's Worker "${check.worker}" (--env Workers are not supported)`);
      }
      // Spec: "--env Workers are refused". A top-level env block defines environments whose names differ from the
      // Worker; a preview deploy reads only the top level and `previews`, so honoring it would silently ignore it.
      if ("env" in value) problem("config.env: environments are not supported yet; deploy the top-level Worker config");
      for (const key of Object.keys(value)) {
        if (full()) break;
        const kind = paidKind(key);
        if (kind) problem(`Would leave Workers Free: ${kind} (Paid only)`);
        else if (REFUSED_EVERYWHERE.includes(key)) problem(`config.${key}: not supported yet`);
      }

      const block = value.previews;
      if (!isObject(block)) {
        problem("config.previews: a previews object is required; add `\"previews\": {}` at minimum");
      } else {
        for (const key of Object.keys(block)) {
          if (full()) break;
          if (!PREVIEW_ALLOWED_KEYS.has(key)) problem(`previews.${key}: not supported yet`);
        }
        for (const key of TOP_LEVEL_BINDING_KEYS) {
          if (key in value && !(key in block)) warnings.push(`Top-level ${key} is missing from previews, so the preview will not have it`);
        }
        const d1 = block.d1_databases;
        if (d1 !== undefined && !Array.isArray(d1)) {
          problem("previews.d1_databases: must be an array");
        } else if (Array.isArray(d1)) {
          d1.forEach((entry, index) => {
            if (full()) return;
            if (!isObject(entry)) {
              problem(`previews.d1_databases[${index}]: must be an object`);
              return;
            }
            const binding = typeof entry.binding === "string" && entry.binding ? entry.binding : null;
            const name = typeof entry.database_name === "string" && entry.database_name ? entry.database_name : null;
            const id = typeof entry.database_id === "string" && entry.database_id ? entry.database_id : null;
            const where = `previews.d1_databases[${index}]${binding ? ` (${binding})` : ""}`;
            if (!binding) problem(`${where}: binding is required`);
            if (!name) problem(`${where}: database_name is required`);
            if (!id) {
              // Cloudflare fails a deployment with a D1 binding that has no id with code 10021.
              problem(`${where}: database_id is required`);
            } else if (!check.attached.some((resource) => resource.cloudflare_id === id)) {
              problem(`${where}: database is not attached to this Project; run resources.provision / resources.attach`);
            } else if (binding && name) {
              previews.d1_databases.push({ binding, database_name: name, database_id: id });
            }
          });
        }
        const metadata: Record<string, unknown> = {};
        if (typeof mainModule === "string") metadata.main_module = mainModule;
        // Guess: compatibility settings fall back to the top level, as wrangler inherits them for non-binding fields.
        for (const key of ["compatibility_date", "compatibility_flags"]) {
          const found = block[key] ?? value[key];
          if (found !== undefined) metadata[key] = found;
        }
        for (const key of ["vars", "observability", "limits"]) if (block[key] !== undefined) metadata[key] = block[key];
        previews = { d1_databases: previews.d1_databases, metadata };
      }
    }
  }

  // --- modules ---
  const modules: ArtifactModule[] = [];
  if (!Array.isArray(modulesRaw) || modulesRaw.length === 0) {
    problem("modules: must be a non-empty array");
  } else {
    if (modulesRaw.length > MAX_MODULES) problem(`modules: ${modulesRaw.length} modules, at most ${MAX_MODULES} allowed`);
    const seen = new Set<string>();
    let total = 0;
    modulesRaw.forEach((entry, index) => {
      if (full()) return;
      if (!isObject(entry) || typeof entry.name !== "string" || typeof entry.type !== "string" || typeof entry.content_b64 !== "string") {
        problem(`modules[${index}]: must be { name, type, content_b64 } strings`);
        return;
      }
      const where = `modules[${index}] (${entry.name.slice(0, 80)})`;
      let valid = true;
      if (!entry.name || entry.name.startsWith("/") || entry.name.includes("\\") || entry.name.split("/").includes("..")) {
        problem(`${where}: name must be relative, with no "..", "\\" or leading "/"`);
        valid = false;
      } else if (seen.has(entry.name)) {
        problem(`${where}: duplicate module name`);
        valid = false;
      }
      seen.add(entry.name);
      if (!MODULE_TYPES.has(entry.type)) {
        problem(`${where}: type must be one of esm, cjs, text, data, wasm, sourcemap`);
        valid = false;
      }
      const size = decodedSize(entry.content_b64);
      if (size === null) {
        problem(`${where}: content_b64 is not valid base64`);
        valid = false;
      } else {
        total += size;
      }
      if (valid) modules.push(entry as ArtifactModule);
    });
    if (total > MAX_BUNDLE_BYTES) problem(`modules: decoded total ${total} bytes exceeds the 3 MB Workers Free limit`);
    if (typeof mainModule !== "string" || !modulesRaw.some((entry) => isObject(entry) && entry.name === mainModule)) {
      problem("main_module: must name one of modules");
    }
  }
  if (!Array.isArray(modulesRaw) || modulesRaw.length === 0) {
    if (typeof mainModule !== "string") problem("main_module: must name one of modules");
  }

  if (problems.length > 0) return { ok: false, problems };
  const artifactConfig = config as { path: string; text: string };
  return { ok: true, artifact: { config: { path: artifactConfig.path, text: artifactConfig.text }, main_module: mainModule as string, modules }, previews, warnings };
}
