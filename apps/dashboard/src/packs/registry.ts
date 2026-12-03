import { packs, type PackId } from "@flarepunk/core";

export function enabledPacks(entitled: string[]): PackId[] {
  return entitled.filter((id): id is PackId => id in packs);
}
