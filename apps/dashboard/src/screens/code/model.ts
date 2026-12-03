export type RepoProvider = "artifacts" | "github";

export type RepoLink = {
  id: string;
  scriptName: string;
  provider: RepoProvider;
  namespace: string | null;
  repoName: string;
  repoFullName: string;
  productionBranch: string;
  buildsConnected: boolean;
  createdAt: string;
  updatedAt: string;
  origin?: "flarepunk" | "cloudflare";
};

export type RepoCandidate = {
  provider: RepoProvider;
  namespace: string | null;
  repoName: string;
  repoFullName: string;
  productionBranch: string;
};

export type Branch = {
  name: string;
  worker: string | null;
  url: string | null;
  lastDeployed: string | null;
  connected: boolean;
  production: boolean;
};

export type Deployment = {
  branch: string;
  worker: string | null;
  url: string | null;
  lastDeployed: string | null;
};

export type RepoLatestCommit = {
  sha: string;
  message: string;
};

export type RepoSync = {
  status: "ok" | "stale" | "unknown";
  detail: string;
};

export type RepoReadme = {
  branch: string;
  updatedAt: string | null;
  updatedBy: string | null;
  markdown: string;
  editUrl: string | null;
};
