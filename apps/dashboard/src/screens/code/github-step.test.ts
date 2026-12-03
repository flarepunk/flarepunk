import assert from "node:assert/strict";
import { test } from "node:test";
import { GithubRepoUnknownError } from "../../connect-api.ts";
import { githubRepoMatching, importFromGithub, knownGithubRepos, pickKnownRepo, unknownRepoMessage } from "./github-step.ts";
import type { RepoCandidate, RepoLink } from "./model.ts";

const gh = (full: string): RepoCandidate => ({ provider: "github", namespace: null, repoName: full.split("/")[1]!, repoFullName: full, productionBranch: "main" });
const art: RepoCandidate = { provider: "artifacts", namespace: "ns", repoName: "x", repoFullName: "ns/x", productionBranch: "main" };
const linkResult = { repoFullName: "a/b" } as unknown as RepoLink;

test("the step lists only the known GitHub repos", () => {
  const list = knownGithubRepos([gh("a/one"), art, gh("a/two")]);
  assert.deepEqual(list.map((row) => row.repoFullName), ["a/one", "a/two"]);
  assert.equal(githubRepoMatching([gh("a/one")], "two"), undefined);
});

test("picking a known repo calls link with that candidate", async () => {
  const calls: RepoCandidate[] = [];
  const api = { link: async (repo: RepoCandidate) => (calls.push(repo), linkResult), importRepo: async () => linkResult };
  const pick = gh("a/one");
  const outcome = await pickKnownRepo(api, pick);
  assert.deepEqual(calls, [pick]);
  assert.deepEqual(outcome, { repo: linkResult });
});

test("import sends owner/repo, trimmed", async () => {
  const sent: string[] = [];
  const api = { link: async () => linkResult, importRepo: async (name: string) => (sent.push(name), linkResult) };
  await importFromGithub(api, " https://github.com/acme/site.git ");
  assert.deepEqual(sent, ["acme/site"]);
});

test("a 409 github_repo_unknown shows the message and the field is left to the caller unchanged", async () => {
  const api = { link: async () => linkResult, importRepo: async (): Promise<RepoLink> => { throw new GithubRepoUnknownError("acme/site"); } };
  const outcome = await importFromGithub(api, "acme/site");
  assert.deepEqual(outcome, { error: "Could not import github.com/acme/site. Check that it is public, or connect it in Cloudflare (Workers Builds, GitHub app), then try again." });
  assert.equal(unknownRepoMessage("acme/site"), "error" in outcome ? outcome.error : "");
});

test("a malformed field does not call the server", async () => {
  let called = false;
  const api = { link: async () => linkResult, importRepo: async () => ((called = true), linkResult) };
  const outcome = await importFromGithub(api, "nonsense");
  assert.equal(called, false);
  assert.ok("error" in outcome);
});
