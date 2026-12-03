import { CONTRACT_VERSION, packs } from "@flarepunk/core";
import type { DashboardConfig } from "./config.ts";

export async function entitledPacks(config: DashboardConfig): Promise<string[]> {
  if (!config.cloudOrigin) return [packs.core.id];
  const url = new URL("/cloud/v1/entitlements", config.cloudOrigin);
  if (config.accountId) url.searchParams.set("accountId", config.accountId);
  const response = await fetch(url);
  if (!response.ok) return [packs.core.id];
  const body = (await response.json()) as { packs?: string[] };
  const ids = new Set([packs.core.id, ...(body.packs ?? [])]);
  return [...ids].filter((id) => id in packs && packs[id as keyof typeof packs].minContractVersion <= CONTRACT_VERSION);
}
