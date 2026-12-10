import { cfStatus } from "./cf.ts";

const PAGE = 100;
const PAGE_CAP = 5;
const SERVICE_PREFIX = "cf:service=";
const ENVIRONMENT_PREFIX = "cf:environment=";

export type EnvironmentRow = {
  scriptName: string;
  environmentName: string;
  isDefault: boolean;
};

export type EnvironmentList = {
  status: "ok" | "unavailable" | "reconnect";
  environments: EnvironmentRow[];
};

type ScriptSettingsBody = {
  tags?: string[] | null;
  result?: { tags?: string[] | null };
};

type ScriptListRow = {
  id?: string;
  name?: string;
  tags?: string[] | null;
};

function reconnect(): EnvironmentList {
  return { status: "reconnect", environments: [] };
}

function unavailable(): EnvironmentList {
  return { status: "unavailable", environments: [] };
}

function emptyOk(): EnvironmentList {
  return { status: "ok", environments: [] };
}

function asTags(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((tag): tag is string => typeof tag === "string") : [];
}

function readTags(body: ScriptSettingsBody | ScriptListRow | null | undefined): string[] {
  if (!body) return [];
  if ("result" in body && body.result && "tags" in body.result) return asTags(body.result.tags);
  return asTags(body.tags);
}

function tagValue(tags: string[], prefix: string): string | undefined {
  for (const tag of tags) {
    if (!tag.startsWith(prefix)) continue;
    const value = tag.slice(prefix.length);
    if (value) return value;
  }
  return undefined;
}

function rowFromTags(scriptName: string, tags: string[]): EnvironmentRow {
  const environmentName = tagValue(tags, ENVIRONMENT_PREFIX);
  return {
    scriptName,
    environmentName: environmentName ?? "production",
    isDefault: environmentName === undefined,
  };
}

async function listSiblings(token: string, accountId: string, baseName: string): Promise<{ status: "ok" | "reconnect" | "unavailable"; rows: ScriptListRow[] }> {
  const rows: ScriptListRow[] = [];
  const tags = encodeURIComponent(`cf:service=${baseName}:yes`);
  for (let page = 1; page <= PAGE_CAP; page += 1) {
    const response = await cfStatus<{ result?: ScriptListRow[] }>(
      token,
      "GET",
      `/accounts/${accountId}/workers/scripts?per_page=${PAGE}&page=${page}&tags=${tags}`,
    );
    if (response.status === 401 || response.status === 403) return { status: "reconnect", rows: [] };
    if (response.status !== 200) return { status: "unavailable", rows: [] };
    const result = response.body?.result ?? [];
    rows.push(...result);
    if (result.length === 0 || result.length < PAGE) break;
  }
  return { status: "ok", rows };
}

export async function listEnvironments(token: string, accountId: string, scriptName: string): Promise<EnvironmentList> {
  const own = await cfStatus<ScriptSettingsBody>(
    token,
    "GET",
    `/accounts/${accountId}/workers/scripts/${encodeURIComponent(scriptName)}/script-settings`,
  );
  if (own.status === 401 || own.status === 403) return reconnect();
  if (own.status !== 200) return unavailable();

  const ownTags = readTags(own.body);
  const baseName = tagValue(ownTags, SERVICE_PREFIX) ?? scriptName;
  const ownRow = rowFromTags(scriptName, ownTags);

  const siblings = await listSiblings(token, accountId, baseName);
  if (siblings.status === "reconnect") return reconnect();
  if (siblings.status === "unavailable") return unavailable();

  const byScript = new Map<string, EnvironmentRow>();
  byScript.set(ownRow.scriptName, ownRow);

  for (const row of siblings.rows) {
    const name = row.id || row.name;
    if (!name || byScript.has(name)) continue;
    byScript.set(name, rowFromTags(name, asTags(row.tags)));
  }

  if (baseName !== scriptName && !byScript.has(baseName)) {
    const base = await cfStatus<ScriptSettingsBody>(
      token,
      "GET",
      `/accounts/${accountId}/workers/scripts/${encodeURIComponent(baseName)}/script-settings`,
    );
    if (base.status === 401 || base.status === 403) return reconnect();
    if (base.status === 200) {
      byScript.set(baseName, { scriptName: baseName, environmentName: "production", isDefault: true });
    }
  }

  if (byScript.size <= 1) return emptyOk();

  const environments = [...byScript.values()];
  environments.sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    return a.environmentName.localeCompare(b.environmentName);
  });
  return { status: "ok", environments };
}

// Sibling Wrangler environment Workers, identified only by Cloudflare's cf:service / cf:environment tags.
// These show in the Previews picker and never in the primary Worker's graph.
export function environmentSiblings(list: EnvironmentList | null | undefined, primary: string): Set<string> {
  const siblings = new Set<string>();
  if (!list || list.status !== "ok") return siblings;
  for (const row of list.environments) {
    if (row.scriptName !== primary) siblings.add(row.scriptName);
  }
  return siblings;
}
