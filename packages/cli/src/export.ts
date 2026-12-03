import { chmodSync, writeFileSync } from "node:fs";
import { createClient } from "@flarepunk/sdk";
import { readConfig, type Config } from "./config.ts";

type ExportCall = (
  name: "projects.list" | "projects.get" | "resources.list",
  input: Record<string, never> | { id: string },
) => Promise<unknown>;

export type ExportClient = { call: ExportCall };

type RuntimeProject = { id: string; name: string; workers: string[] };
type RuntimeResource = { kind: string; cloudflareId: string; label: string | null };

export type RuntimeProjectManifest = {
  format: "flarepunk.runtime-project";
  version: 1;
  exported_at: string;
  project: { runtime_id: string; name: string };
  workers: string[];
  resources: { kind: string; cloudflare_id: string; label: string | null }[];
};

export async function exportManifest(
  client: ExportClient,
  projectRef: string,
  now: Date = new Date(),
): Promise<RuntimeProjectManifest> {
  const { projects } = (await client.call("projects.list", {})) as { projects: RuntimeProject[] };
  const byId = projects.filter((p) => p.id === projectRef);
  const matches = byId.length ? byId : projects.filter((p) => p.name === projectRef);
  if (matches.length === 0) throw new Error("not_found");
  if (matches.length > 1) throw new Error("ambiguous_project");
  const id = matches[0]!.id;
  const { project } = (await client.call("projects.get", { id })) as { project: RuntimeProject };
  const { resources } = (await client.call("resources.list", { id })) as { resources: RuntimeResource[] };
  return {
    format: "flarepunk.runtime-project",
    version: 1,
    exported_at: now.toISOString(),
    project: { runtime_id: project.id, name: project.name },
    workers: [...project.workers],
    resources: resources
      .filter((r) => r.kind !== "worker")
      .map((r) => ({ kind: r.kind, cloudflare_id: r.cloudflareId, label: r.label ?? null })),
  };
}

export async function runExport(flags: Map<string, string>, load: () => Config = readConfig): Promise<void> {
  const projectRef = flags.get("project");
  if (!projectRef) throw new Error("not_found");
  let config: Config;
  try {
    config = load();
  } catch {
    throw new Error("missing_config");
  }
  const client = createClient({ baseUrl: config.runtimeOrigin, token: () => config.token }) as unknown as ExportClient;
  const manifest = await exportManifest(client, projectRef);
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  const out = flags.get("out");
  if (out) {
    writeFileSync(out, text, { mode: 0o600 });
    chmodSync(out, 0o600);
  } else {
    process.stdout.write(text);
  }
}
