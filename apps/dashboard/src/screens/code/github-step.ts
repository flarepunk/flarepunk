import { GithubRepoUnknownError } from "../../connect-api.ts";
import type { RepoCandidate, RepoLink } from "./model.ts";

type RepoApi = {
  link: (repo: RepoCandidate) => Promise<RepoLink>;
  importRepo: (repoFullName: string) => Promise<RepoLink>;
};

export const GITHUB_STEP_TEXT = "Cloudflare has no GitHub repository for this Worker yet.";

export function githubRepoMatching(candidates: readonly RepoCandidate[], scriptName: string): RepoCandidate | undefined {
  return candidates.find((row) => row.provider === "github" && (row.repoName === scriptName || row.repoFullName.endsWith(`/${scriptName}`)));
}

/** GitHub repos Cloudflare already knows, offered as buttons in the step. */
export function knownGithubRepos(candidates: readonly RepoCandidate[], linked?: string | null): RepoCandidate[] {
  return candidates.filter((row) => row.provider === "github" && row.repoFullName !== linked);
}

export function unknownRepoMessage(repo: string): string {
  return `Could not import github.com/${repo}. Check that it is public, or connect it in Cloudflare (Workers Builds, GitHub app), then try again.`;
}

export type StepOutcome = { repo: RepoLink } | { error: string };

export async function pickKnownRepo(api: RepoApi, candidate: RepoCandidate): Promise<StepOutcome> {
  try {
    return { repo: await api.link(candidate) };
  } catch (error) {
    return { error: stepError(error, candidate.repoFullName) };
  }
}

/** The field keeps its value on `{ error }`; the caller only clears it by leaving the step. */
export async function importFromGithub(api: RepoApi, input: string): Promise<StepOutcome> {
  const repoFullName = input.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/, "").replace(/\/$/, "");
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repoFullName)) return { error: "Enter the repository as owner/repo." };
  try {
    return { repo: await api.importRepo(repoFullName) };
  } catch (error) {
    if (error instanceof GithubRepoUnknownError) return { error: unknownRepoMessage(error.repo || repoFullName) };
    return { error: stepError(error, repoFullName) };
  }
}

function stepError(error: unknown, repo: string): string {
  const code = error instanceof Error ? error.message : "request_failed";
  if (code === "reconnect") return "Reconnect Cloudflare to grant Artifacts and Workers Builds access.";
  return `Could not link ${repo}.`;
}
