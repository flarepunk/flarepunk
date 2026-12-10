// Project-level fields at rest. Sealing and keyed lookup hashes come from the runtime's own FIELD_KEY (../seal.ts);
// this module only names the columns (the AAD purpose) and adapts the nullable column values the connect code binds.
//
// A value the key cannot open comes back as null instead of throwing: readers show it as unavailable and writers
// re-seal it, which is the same behaviour the ported cloud modules expect from project-crypto.ts.
import { fieldHash, isSealed, lookupHashes, openField as openValue, sealField as sealValue } from "../seal.ts";

export { fieldHash, isSealed as isSealedField, lookupHashes };

/** Seals one column value. A null column stays null (no seal, no plaintext empty string). */
export async function sealField(secret: string | undefined, column: string, value: string | null): Promise<string | null> {
  return value === null ? null : sealValue(secret, column, value);
}

/** Opens one column value. Plaintext passes through; a sealed value this key cannot open returns null. */
export async function openField(secret: string | undefined, column: string, value: string | null): Promise<string | null> {
  return value === null ? null : openValue(secret, column, value);
}

/** Column purposes, shared by writers and readers. Changing one makes existing rows unreadable. */
export const F = {
  projectName: "projects.name",
  primaryScript: "projects.primary_script",
  resourceLabel: "project_resources.label",
  previewWorker: "project_previews.worker",
  previewName: "project_previews.name",
  previewUrl: "project_previews.url",
  repoNamespace: "project_repos.namespace",
  repoName: "project_repos.repo_name",
  repoFullName: "project_repos.repo_full_name",
  repoBranch: "project_repos.production_branch",
  activitySummary: "activity.summary",
  accountName: "settings.account_name",
} as const;
