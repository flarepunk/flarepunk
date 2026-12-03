// Builds the wrangler.jsonc a user pastes into their repo so the first deploy keeps the bindings
// Flarepunk attached. Wrangler replaces a Worker's bindings with whatever the config lists.

export type SnippetResource = { type: string; name: string; binding: string; resourceId: string };

export const SNIPPET_TYPES = ["d1", "r2", "kv", "queues", "workers_ai"] as const;

// Cached overview bindings use Cloudflare binding types; the create response uses service ids.
const ALIASES: Record<string, (typeof SNIPPET_TYPES)[number]> = {
  d1: "d1",
  r2: "r2",
  r2_bucket: "r2",
  kv: "kv",
  kv_namespace: "kv",
  queues: "queues",
  queue: "queues",
  workers_ai: "workers_ai",
  ai: "workers_ai",
};

export function snippetType(type: string): (typeof SNIPPET_TYPES)[number] | null {
  return ALIASES[type] ?? null;
}

export function wranglerSnippet(input: { scriptName: string; compatibilityDate: string; resources: SnippetResource[] }): string {
  const config: Record<string, unknown> = {
    $schema: "node_modules/wrangler/config-schema.json",
    name: input.scriptName,
    main: "src/index.ts",
    compatibility_date: input.compatibilityDate,
  };
  const d1: unknown[] = [];
  const r2: unknown[] = [];
  const kv: unknown[] = [];
  const producers: unknown[] = [];
  let ai: { binding: string } | null = null;
  for (const row of input.resources) {
    switch (snippetType(row.type)) {
      case "d1":
        d1.push({ binding: row.binding, database_name: row.name, database_id: row.resourceId });
        break;
      case "r2":
        r2.push({ binding: row.binding, bucket_name: row.resourceId || row.name });
        break;
      case "kv":
        kv.push({ binding: row.binding, id: row.resourceId });
        break;
      case "queues":
        producers.push({ binding: row.binding, queue: row.resourceId || row.name });
        break;
      case "workers_ai":
        ai = { binding: row.binding };
        break;
      default:
        break;
    }
  }
  if (d1.length) config.d1_databases = d1;
  if (r2.length) config.r2_buckets = r2;
  if (kv.length) config.kv_namespaces = kv;
  if (producers.length) config.queues = { producers };
  if (ai) config.ai = ai;
  return `${JSON.stringify(config, null, 2)}\n`;
}
