import { operations } from "./operations.ts";

export type Pack = {
  id: string;
  minContractVersion: number;
  operations: readonly string[];
};

export const packs = {
  core: {
    id: "core",
    minContractVersion: 1,
    operations: operations.map((operation) => operation.name),
  },
} as const satisfies Record<string, Pack>;

export type PackId = keyof typeof packs;
