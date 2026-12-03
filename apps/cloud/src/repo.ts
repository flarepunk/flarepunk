import { listBuildBranches, listWorkerGitRepositories, listWorkerTriggers, readWorkerGitRepository, workerTag, type WorkerGitBinding, type WorkerTrigger } from "./builds.ts";
import { accountCall } from "./cf-account.ts";
import { cfStatus } from "./cf.ts";
import type { Env } from "./env.ts";
import { F, lookupHashes, openField, sealField } from "./project-crypto.ts";
import { projectNameTaken, sealProjectFields } from "./mcp/tools.ts";
import type { Waiter } from "./mcp/live-notify.ts";
import { notifyLive } from "./mcp/live-notify.ts";
import { BUILDS_CANNOT_BIND_D1_R2, planPreviewResources } from "./provision.ts";

const BRANCH_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const REPO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const REPO_FULL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const NAMESPACE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PREVIEW_PATH = /^\/cloud\/v1\/connect\/repo\/branches\/([^/]+)\/preview$/;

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

export type OccupiedRepo = RepoCandidate & { worker: string | null };

export type RepoBranch = {
  name: string;
  worker: string | null;
  url: string | null;
  lastDeployed: string | null;
  connected: boolean;
  production: boolean;
};

export type RepoReadme = {
  branch: string;
  updatedAt: string | null;
  updatedBy: string | null;
  markdown: string;
  editUrl: string | null;
};

export type RepoLatestCommit = {
  sha: string;
  message: string;
};

type ProjectRepoRow = {
  id: string;
  project_id: string;
  provider: string;
  namespace: string | null;
  repo_name: string;
  repo_full_name: string;
  production_branch: string;
  builds_connected: number;
  created_at: string;
  updated_at: string;
};

type OpenRepo = {
  token: string;
  /** Cloudflare account of the selected Worker; equals the session's linked Connection account. */
  accountId: string;
  scriptName: string;
  orgId: string;
  cfConnectionId: string;
  ownerAccountId: string;
  /** Sibling Projects of the selected Worker (`siblingProjects`); empty when the Worker has no Project yet. */
  projectIds: string[];
  waiter?: Waiter;
};

const REPO_COLUMNS = "id, project_id, provider, namespace, repo_name, repo_full_name, production_branch, builds_connected, created_at, updated_at";
const MAX_NAME_SUFFIX = 5;
const SEQ_ATTEMPTS = 5;

/** Projects of the org whose `primary_script` is the Worker and whose Connection is on the Cloudflare account. */
export async function siblingProjects(db: D1Database, key: string | undefined, orgId: string, cfAccountId: string, scriptName: string): Promise<string[]> {
  const [hash, unkeyed] = await lookupHashes(key, F.primaryScript, scriptName);
  const result = await db
    .prepare(
      `SELECT p.id FROM projects p JOIN cf_connections c ON c.id = p.connection_id
        WHERE p.org_id = ? AND (p.primary_script_hash IN (?, ?) OR (p.primary_script_hash IS NULL AND p.primary_script = ?)) AND c.cf_account_id = ?
        ORDER BY p.created_at, p.id`,
    )
    .bind(orgId, hash, unkeyed, scriptName, cfAccountId)
    .all<{ id: string }>();
  return (result.results ?? []).map((row) => row.id);
}

export async function handleRepo(
  request: Request,
  path: string,
  env: Env,
  body: Record<string, unknown>,
  open: OpenRepo,
): Promise<Response> {
  const method = request.method;
  if (method === "GET" && path === "/cloud/v1/connect/repo") return readLinked(env, open);
  if (method === "GET" && path === "/cloud/v1/connect/repo/candidates") return candidates(open);
  if (method === "POST" && path === "/cloud/v1/connect/repo/import") return importRepo(env, body, open);
  if (method === "POST" && path === "/cloud/v1/connect/repo/link") return linkRepo(env, body, open);
  if (method === "POST" && path === "/cloud/v1/connect/repo/unlink") return unlinkRepo(env, open);
  if (method === "POST" && path === "/cloud/v1/connect/repo/builds") return connectBuilds(env, open);
  if (method === "GET" && path === "/cloud/v1/connect/repo/branches") return branches(env, open);
  if (method === "GET" && path === "/cloud/v1/connect/repo/readme") return readme(env, open);
  const preview = PREVIEW_PATH.exec(path);
  if (method === "POST" && preview) {
    const name = decodeURIComponent(preview[1] ?? "");
    return previewBranch(env, open, name, body);
  }
  return Response.json({ error: "not_found" }, { status: 404 });
}

async function readLinked(env: Env, open: OpenRepo): Promise<Response> {
  const row = await loadRepo(env, open);
  const cloudflare = await readCloudflareRepo(open);
  return Response.json({
    repo: row ? stripRepo(row, open.scriptName) : null,
    cloudflareRepo: cloudflare && cloudflare !== "reconnect" && cloudflare !== "unavailable" ? cloudflare : null,
  });
}

async function readCloudflareRepo(open: OpenRepo): Promise<RepoLink | "reconnect" | "unavailable" | null> {
  const git = await readWorkerGitRepository(open.token, open.accountId, open.scriptName);
  if (git === "reconnect" || git === "unavailable" || !git) return git ?? null;
  return {
    id: "cloudflare-builds",
    scriptName: open.scriptName,
    provider: git.provider,
    namespace: git.namespace,
    repoName: git.repoName,
    repoFullName: git.repoFullName,
    productionBranch: git.productionBranch,
    buildsConnected: true,
    createdAt: "",
    updatedAt: "",
    origin: "cloudflare",
  };
}

async function candidates(open: OpenRepo): Promise<Response> {
  const listed = await listArtifactRepos(open.token, open.accountId);
  if (listed === "reconnect") return Response.json({ status: "reconnect", candidates: [] });
  if (listed === "unavailable") return Response.json({ status: "unavailable", candidates: [] });
  return Response.json({ status: "ok", candidates: listed.map(stripCandidate) });
}

export async function listAccountRepos(token: string, accountId: string): Promise<OccupiedRepo[] | "reconnect" | "unavailable"> {
  const [artifacts, bindings] = await Promise.all([listArtifactRepos(token, accountId), listWorkerGitRepositories(token, accountId)]);
  if (artifacts === "reconnect" || bindings === "reconnect") return "reconnect";
  if (artifacts === "unavailable" && bindings === "unavailable") return "unavailable";
  return attachRepoWorkers(artifacts === "unavailable" ? [] : artifacts, bindings === "unavailable" ? [] : bindings);
}

export function attachRepoWorkers(candidates: RepoCandidate[], bindings: WorkerGitBinding[]): OccupiedRepo[] {
  const byKey = new Map<string, string>();
  for (const row of bindings) {
    const key = row.repo.repoFullName.toLowerCase();
    if (!byKey.has(key)) byKey.set(key, row.scriptName);
  }
  const out = new Map<string, OccupiedRepo>();
  for (const row of candidates) {
    const key = row.repoFullName.toLowerCase();
    out.set(key, { ...row, worker: byKey.get(key) ?? null });
  }
  for (const row of bindings) {
    const key = row.repo.repoFullName.toLowerCase();
    if (out.has(key)) continue;
    out.set(key, {
      provider: row.repo.provider,
      namespace: row.repo.namespace,
      repoName: row.repo.repoName,
      repoFullName: row.repo.repoFullName,
      productionBranch: row.repo.productionBranch,
      worker: row.scriptName,
    });
  }
  return [...out.values()];
}

async function importRepo(env: Env, body: Record<string, unknown>, open: OpenRepo): Promise<Response> {
  const source = String(body.source ?? "");
  if (source !== "github" && source !== "empty") return Response.json({ error: "invalid_input" }, { status: 400 });
  // Zip upload is not wired: Artifacts has no raw zip import endpoint.
  const productionBranch = branchName(String(body.productionBranch ?? "main")) ?? "main";
  if (source === "github") {
    const imported = await importGithubRepo(open.token, open.accountId, open.scriptName, body);
    if (imported === "reconnect") return Response.json({ error: "reconnect" }, { status: 403 });
    // Never save a GitHub placeholder: an unreadable repo writes nothing (no link, no auto-created Project).
    if (imported === "unavailable") return Response.json({ error: "github_repo_unknown", repo: githubRepoTried(open.scriptName, body) }, { status: 409 });
    const row = await upsertRepo(env, open, { ...imported, productionBranch, buildsConnected: 0 });
    if (row === "project_name_taken") return nameTaken();
    return Response.json({ repo: stripRepo(row, open.scriptName) });
  }
  // Creating an empty repo is a visible Cloudflare side effect: the caller must confirm explicitly.
  if (body.confirm !== true) return Response.json({ error: "confirmation_required" }, { status: 400 });
  const created = await createArtifactRepo(open.token, open.accountId, open.scriptName, body);
  if (created === "reconnect") return Response.json({ error: "reconnect" }, { status: 403 });
  // Never save a placeholder: if Cloudflare did not create the repo, write nothing (no link, no auto-created Project).
  if (created === "unavailable") return Response.json({ error: "unavailable" }, { status: 502 });
  const row = await upsertRepo(env, open, { ...created, productionBranch, buildsConnected: 0 });
  if (row === "project_name_taken") return nameTaken();
  return Response.json({ repo: stripRepo(row, open.scriptName) });
}

function nameTaken(): Response {
  return Response.json({ error: "project_name_taken" }, { status: 409 });
}

async function linkRepo(env: Env, body: Record<string, unknown>, open: OpenRepo): Promise<Response> {
  const fields = parseLinkBody(body, open.scriptName);
  if (!fields) return Response.json({ error: "invalid_input" }, { status: 400 });
  const row = await upsertRepo(env, open, { ...fields, buildsConnected: 0 });
  if (row === "project_name_taken") return nameTaken();
  return Response.json({ repo: stripRepo(row, open.scriptName) });
}

async function unlinkRepo(env: Env, open: OpenRepo): Promise<Response> {
  if (open.projectIds.length) {
    await env.DB.batch(open.projectIds.map((projectId) => env.DB.prepare("DELETE FROM project_repos WHERE project_id = ? AND org_id = ?").bind(projectId, open.orgId)));
  }
  return Response.json({ repo: null });
}

async function connectBuilds(env: Env, open: OpenRepo): Promise<Response> {
  const row = await loadRepo(env, open);
  if (!row) return Response.json({ error: "not_found" }, { status: 404 });
  const result = await enableWorkerBuilds(open.token, open.accountId, open.scriptName, stripRepo(row, open.scriptName));
  if (result === "reconnect") return Response.json({ error: "reconnect" }, { status: 403 });
  if (result === "unavailable") return Response.json({ error: "unavailable" }, { status: 502 });
  const updated = await setBuildsConnected(env, open, 1);
  return Response.json({ repo: stripRepo(updated, open.scriptName) });
}

async function branches(env: Env, open: OpenRepo): Promise<Response> {
  const row = await loadRepo(env, open);
  if (!row) return Response.json({ error: "not_found" }, { status: 404 });
  const linked = stripRepo(row, open.scriptName);
  const listed = await listRepoBranches(open.token, open.accountId, linked, open.scriptName);
  if (listed === "reconnect") return Response.json({ status: "reconnect", branches: [], latestCommit: null, sync: { status: "unknown", detail: "Reconnect to read branches." }, workers: [open.scriptName] });
  if (listed === "unavailable") {
    return Response.json({
      status: "unavailable",
      branches: [],
      latestCommit: null,
      sync: { status: "unknown", detail: "Could not read git branches." },
      workers: [open.scriptName],
    });
  }
  return Response.json({
    status: "ok",
    branches: listed.branches.map((branch) => stripBranch(branch, linked, open.scriptName)),
    latestCommit: listed.latestCommit ? stripCommit(listed.latestCommit) : null,
    sync: stripSync(listed.sync),
    workers: listed.workers.length ? listed.workers.filter((name) => SCRIPT_NAME.test(name)) : [open.scriptName],
  });
}

async function previewBranch(env: Env, open: OpenRepo, name: string, body: Record<string, unknown>): Promise<Response> {
  const branch = branchName(name);
  if (!branch) return Response.json({ error: "invalid_input" }, { status: 400 });
  const plan = planPreviewResources(body);
  if (!plan.ok) {
    const status = plan.error === BUILDS_CANNOT_BIND_D1_R2 ? 409 : 400;
    return Response.json({ error: plan.error, detail: plan.detail }, { status });
  }
  const row = await loadRepo(env, open);
  if (!row) return Response.json({ error: "not_found" }, { status: 404 });
  const result = await triggerPreviewBuild(open.token, open.accountId, open.scriptName, stripRepo(row, open.scriptName), branch);
  if (result === "reconnect") return Response.json({ error: "reconnect" }, { status: 403 });
  if (result === "unavailable") return Response.json({ error: "unavailable" }, { status: 502 });
  return Response.json({ ok: true, branch, url: result.url }, { status: 202 });
}

async function readme(env: Env, open: OpenRepo): Promise<Response> {
  const row = await loadRepo(env, open);
  if (!row) return Response.json({ error: "not_found" }, { status: 404 });
  const linked = stripRepo(row, open.scriptName);
  const read = await readRepoReadme(open.token, open.accountId, linked);
  if (read === "reconnect") return Response.json({ error: "reconnect" }, { status: 403 });
  if (read === "unavailable") {
    return Response.json({
      branch: linked.productionBranch,
      updatedAt: null,
      updatedBy: null,
      markdown: "",
      editUrl: editUrl(linked),
    } satisfies RepoReadme);
  }
  return Response.json(stripReadme(read, linked));
}

async function loadRepo(env: Env, open: OpenRepo): Promise<ProjectRepoRow | null> {
  if (!open.projectIds.length) return null;
  const row = await env.DB.prepare(
    `SELECT ${REPO_COLUMNS} FROM project_repos WHERE org_id = ? AND project_id IN (${open.projectIds.map(() => "?").join(",")})
     ORDER BY updated_at DESC LIMIT 1`,
  )
    .bind(open.orgId, ...open.projectIds)
    .first<ProjectRepoRow>();
  if (!row) return null;
  // Repo identity is sealed at rest (project-crypto.ts).
  const key = env.TOKEN_ENCRYPTION_KEY;
  return {
    ...row,
    namespace: await openField(key, F.repoNamespace, row.namespace),
    repo_name: await openField(key, F.repoName, row.repo_name),
    repo_full_name: await openField(key, F.repoFullName, row.repo_full_name),
    production_branch: await openField(key, F.repoBranch, row.production_branch),
  };
}

function isUnique(error: unknown): boolean {
  return /UNIQUE constraint failed/i.test(error instanceof Error ? error.message : String(error));
}

async function upsertRepo(
  env: Env,
  open: OpenRepo,
  fields: {
    provider: RepoProvider;
    namespace: string | null;
    repoName: string;
    repoFullName: string;
    productionBranch: string;
    buildsConnected: number;
  },
): Promise<ProjectRepoRow | "project_name_taken"> {
  const now = new Date().toISOString();
  const db = env.DB;
  const key = env.TOKEN_ENCRYPTION_KEY;
  const sealed = {
    namespace: await sealField(key, F.repoNamespace, fields.namespace),
    repoName: await sealField(key, F.repoName, fields.repoName),
    repoFullName: await sealField(key, F.repoFullName, fields.repoFullName),
    productionBranch: await sealField(key, F.repoBranch, fields.productionBranch),
  };
  const linkRow = (projectId: string) =>
    db
      .prepare(
        `INSERT INTO project_repos (id, org_id, project_id, provider, namespace, repo_name, repo_full_name, production_branch, builds_connected, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           provider = excluded.provider,
           namespace = excluded.namespace,
           repo_name = excluded.repo_name,
           repo_full_name = excluded.repo_full_name,
           production_branch = excluded.production_branch,
           builds_connected = excluded.builds_connected,
           updated_at = excluded.updated_at`,
      )
      .bind(crypto.randomUUID(), open.orgId, projectId, fields.provider, sealed.namespace, sealed.repoName, sealed.repoFullName, sealed.productionBranch, fields.buildsConnected, now, now);

  if (open.projectIds.length) {
    await db.batch(open.projectIds.map(linkRow));
    const row = await loadRepo(env, open);
    if (!row) throw new Error("request_failed");
    return row;
  }

  // No Project for this Worker: create it, its activity row and the link in one batch (decision 15).
  for (let attempt = 1; ; attempt++) {
    const name = await freeProjectName(db, key, open.orgId, open.scriptName);
    if (!name) return "project_name_taken";
    const project = await sealProjectFields(key, name, open.scriptName);
    const summary = await sealField(key, F.activitySummary, `Created project ${name} for repo link`);
    const seqRow = await db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM activity WHERE org_id = ?").bind(open.orgId).first<{ seq: number }>();
    const seq = Number(seqRow?.seq ?? 0) + 1;
    const projectId = crypto.randomUUID();
    try {
      await db.batch([
        db
          .prepare(
            `INSERT INTO projects (id, org_id, connection_id, name, name_hash, mode, primary_script, primary_script_hash, created_by_account_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'production', ?, ?, ?, ?, ?)`,
          )
          .bind(projectId, open.orgId, open.cfConnectionId, project.name, project.nameHash, project.primaryScript, project.primaryScriptHash, open.ownerAccountId, now, now),
        db
          .prepare(
            `INSERT INTO activity (id, org_id, seq, project_id, actor_kind, actor_account_id, actor_client_id, actor_label, event, tool, summary, payload, created_at)
             VALUES (?, ?, ?, ?, 'user', ?, NULL, 'Dashboard', 'ui.project.create', NULL, ?, ?, ?)`,
          )
          .bind(crypto.randomUUID(), open.orgId, seq, projectId, open.ownerAccountId, summary, JSON.stringify({ changes: [{ kind: "project", op: "create", id: projectId }] }), now),
        linkRow(projectId),
      ]);
    } catch (error) {
      if (isUnique(error) && attempt < SEQ_ATTEMPTS) continue;
      throw error;
    }
    notifyLive(open.waiter, env, open.orgId, { seq });
    const created = await loadRepo(env, { ...open, projectIds: [projectId] });
    if (!created) throw new Error("request_failed");
    return created;
  }
}

/** The Worker's name, else `<script>-2`..`<script>-5`, whichever is not a Project name in the org yet. */
async function freeProjectName(db: D1Database, key: string | undefined, orgId: string, scriptName: string): Promise<string | null> {
  const candidates = [scriptName, ...Array.from({ length: MAX_NAME_SUFFIX - 1 }, (_, index) => `${scriptName}-${index + 2}`)];
  for (const name of candidates) {
    if (!(await projectNameTaken(db, key, orgId, name))) return name;
  }
  return null;
}

async function setBuildsConnected(env: Env, open: OpenRepo, value: number): Promise<ProjectRepoRow> {
  const now = new Date().toISOString();
  await env.DB.batch(
    open.projectIds.map((projectId) =>
      env.DB.prepare("UPDATE project_repos SET builds_connected = ?, updated_at = ? WHERE project_id = ? AND org_id = ?").bind(value, now, projectId, open.orgId),
    ),
  );
  const row = await loadRepo(env, open);
  if (!row) throw new Error("request_failed");
  return row;
}

function stripRepo(row: ProjectRepoRow, scriptName: string): RepoLink {
  return {
    id: row.id,
    scriptName,
    provider: row.provider === "github" ? "github" : "artifacts",
    namespace: row.namespace,
    repoName: row.repo_name,
    repoFullName: row.repo_full_name,
    productionBranch: row.production_branch || "main",
    buildsConnected: row.builds_connected === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    origin: "flarepunk",
  };
}

function stripCandidate(row: RepoCandidate): RepoCandidate {
  return {
    provider: row.provider === "github" ? "github" : "artifacts",
    namespace: row.namespace,
    repoName: row.repoName,
    repoFullName: row.repoFullName,
    productionBranch: row.productionBranch || "main",
  };
}

function stripBranch(row: RepoBranch, linked: RepoLink, scriptName: string): RepoBranch {
  const production = row.name === linked.productionBranch;
  return {
    name: row.name,
    worker: row.worker && SCRIPT_NAME.test(row.worker) ? row.worker : production ? scriptName : null,
    url: publicHttps(row.url),
    lastDeployed: row.lastDeployed,
    connected: Boolean(row.connected || production),
    production,
  };
}

function stripCommit(row: RepoLatestCommit): RepoLatestCommit {
  return { sha: row.sha.slice(0, 40), message: row.message.slice(0, 200) };
}

function stripSync(row: { status?: string; detail?: string } | null | undefined): { status: "ok" | "stale" | "unknown"; detail: string } {
  const status = row?.status === "ok" || row?.status === "stale" ? row.status : "unknown";
  return { status, detail: (row?.detail || "").slice(0, 200) };
}

function stripReadme(row: RepoReadme, linked: RepoLink): RepoReadme {
  return {
    branch: branchName(row.branch) ?? linked.productionBranch,
    updatedAt: row.updatedAt,
    updatedBy: row.updatedBy ? row.updatedBy.slice(0, 80) : null,
    markdown: row.markdown.slice(0, 100_000),
    editUrl: publicHttps(row.editUrl) ?? editUrl(linked),
  };
}

function parseLinkBody(body: Record<string, unknown>, scriptName: string): {
  provider: RepoProvider;
  namespace: string | null;
  repoName: string;
  repoFullName: string;
  productionBranch: string;
} | null {
  const provider = String(body.provider ?? "");
  if (provider !== "artifacts" && provider !== "github") return null;
  const repoName = repoNameOf(String(body.repoName ?? scriptName));
  const repoFullName = repoFullNameOf(String(body.repoFullName ?? "")) ?? (provider === "github" ? null : repoName);
  if (!repoName || !repoFullName) return null;
  const namespaceValue = String(body.namespace ?? "");
  const namespace = namespaceValue ? namespaceOf(namespaceValue) : null;
  if (namespaceValue && !namespace) return null;
  return {
    provider,
    namespace,
    repoName,
    repoFullName,
    productionBranch: branchName(String(body.productionBranch ?? "main")) ?? "main",
  };
}

function emptyFallback(scriptName: string, body: Record<string, unknown>): {
  provider: RepoProvider;
  namespace: string | null;
  repoName: string;
  repoFullName: string;
} {
  const repoName = repoNameOf(String(body.repoName ?? scriptName)) ?? scriptName;
  const namespace = namespaceOf(String(body.namespace ?? ARTIFACTS_NAMESPACE)) ?? ARTIFACTS_NAMESPACE;
  const repoFullName = repoFullNameOf(String(body.repoFullName ?? `${namespace}/${repoName}`)) ?? `${namespace}/${repoName}`;
  return { provider: "artifacts", namespace, repoName, repoFullName };
}

function withNamespace(candidate: RepoCandidate): RepoCandidate {
  const namespace = candidate.namespace ?? ARTIFACTS_NAMESPACE;
  const repoFullName = candidate.repoFullName.includes("/") ? candidate.repoFullName : `${namespace}/${candidate.repoName}`;
  return { ...candidate, namespace, repoFullName };
}

function editUrl(linked: RepoLink): string | null {
  if (linked.provider === "github") return `https://github.com/${linked.repoFullName}/edit/${encodeURIComponent(linked.productionBranch)}/README.md`;
  return null;
}

function branchName(value: string): string | null {
  const name = value.trim();
  return BRANCH_NAME.test(name) ? name : null;
}

function repoNameOf(value: string): string | null {
  const name = value.trim();
  return REPO_NAME.test(name) ? name : null;
}

function repoFullNameOf(value: string): string | null {
  const name = value.trim();
  if (REPO_FULL.test(name)) return name;
  return REPO_NAME.test(name) ? name : null;
}

function namespaceOf(value: string): string | null {
  const name = value.trim();
  return NAMESPACE.test(name) ? name : null;
}

const SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;

type CfOutcome<T> = T | "reconnect" | "unavailable";

type ArtifactRepoBody = {
  name?: string;
  repo_name?: string;
  full_name?: string;
  repo_full_name?: string;
  namespace?: string;
  provider?: string;
  production_branch?: string;
  default_branch?: string;
};

type BranchBody = {
  name?: string;
  worker?: string;
  script_name?: string;
  url?: string;
  preview_url?: string;
  last_deployed?: string;
  deployed_on?: string;
  connected?: boolean;
};

type CommitBody = { sha?: string; hash?: string; message?: string; title?: string };

type ReadmeBody = {
  branch?: string;
  updated_at?: string;
  updated_on?: string;
  updated_by?: string;
  author?: string;
  content?: string;
  markdown?: string;
  html_url?: string;
  edit_url?: string;
};

const ARTIFACTS_NAMESPACE = "flarepunk";

function artifactsBase(accountId: string, namespace: string | null): string {
  return `/accounts/${accountId}/artifacts/namespaces/${encodeURIComponent(namespace || ARTIFACTS_NAMESPACE)}`;
}

// Confirmed shape: REST API · https://developers.cloudflare.com/artifacts/api/rest-api/
// GET /accounts/{account_id}/artifacts/namespaces/{namespace}/repos
// Still unverified: exact list-repos response fields (assumed { result: [{ name, full_name, provider, production_branch }] }).
async function listArtifactRepos(token: string, accountId: string): Promise<CfOutcome<RepoCandidate[]>> {
  const response = await cfStatus<{ result?: unknown }>(token, "GET", `${artifactsBase(accountId, null)}/repos`);
  if (response.status === 401 || response.status === 403) return "reconnect";
  if (response.status !== 200) return "unavailable";
  return rows(response.body?.result).map(toCandidate).filter((row): row is RepoCandidate => Boolean(row));
}

// Confirmed shape: REST API · https://developers.cloudflare.com/artifacts/api/rest-api/
// POST /accounts/{account_id}/artifacts/namespaces/{namespace}/repos  { name, default_branch }
// The name is a body field, not a path segment. A missing namespace is created with the repo.
async function createArtifactRepo(
  token: string,
  accountId: string,
  scriptName: string,
  body: Record<string, unknown>,
): Promise<CfOutcome<{ provider: RepoProvider; namespace: string | null; repoName: string; repoFullName: string }>> {
  const name = repoNameOf(String(body.repoName ?? scriptName)) ?? scriptName;
  const branch = branchName(String(body.productionBranch ?? "main")) ?? "main";
  const response = await cfWrite<{ result?: ArtifactRepoBody }>(
    token,
    "POST",
    `${artifactsBase(accountId, null)}/repos`,
    JSON.stringify({ name, default_branch: branch }),
  );
  if (response.status === 401 || response.status === 403) return "reconnect";
  if (response.status !== 200 && response.status !== 201) return "unavailable";
  const candidate = toCandidate(response.body?.result ?? { name, namespace: ARTIFACTS_NAMESPACE, default_branch: branch });
  return candidate ? withNamespace(candidate) : emptyFallback(scriptName, body);
}

// Confirmed shape: Import repositories · https://developers.cloudflare.com/artifacts/guides/import-repositories/
// POST /accounts/{account_id}/artifacts/namespaces/{namespace}/repos/{repo}/import  { url, branch, depth }
// Caller must pass a public HTTPS clone URL in body.cloneUrl (e.g. https://github.com/{repoFullName}); a private GitHub repo
// needs a GitHub App/OAuth token exchange that is not implemented here.
async function importGithubRepo(
  token: string,
  accountId: string,
  scriptName: string,
  body: Record<string, unknown>,
): Promise<CfOutcome<{ provider: RepoProvider; namespace: string | null; repoName: string; repoFullName: string }>> {
  const repo = githubRepoTried(scriptName, body);
  const name = repoNameOf(String(body.repoName ?? scriptName)) ?? scriptName;
  const cloneUrl = typeof body.cloneUrl === "string" && body.cloneUrl ? body.cloneUrl : `https://github.com/${repo}`;
  const response = await cfWrite<{ result?: ArtifactRepoBody }>(
    token,
    "POST",
    `${artifactsBase(accountId, null)}/repos/${encodeURIComponent(name)}/import`,
    JSON.stringify({ url: cloneUrl, branch: "main", depth: 1 }),
  );
  if (response.status === 401 || response.status === 403) return "reconnect";
  if (response.status !== 200 && response.status !== 201) return "unavailable";
  const candidate = toCandidate(response.body?.result ?? { full_name: repo, provider: "github" });
  return candidate ?? "unavailable";
}

/** The GitHub repo an import attempts: body.repoFullName, else body.repoName, else the Worker name. */
function githubRepoTried(scriptName: string, body: Record<string, unknown>): string {
  return repoFullNameOf(String(body.repoFullName ?? "")) ?? repoNameOf(String(body.repoName ?? scriptName)) ?? scriptName;
}

// Confirmed shape: Create/update repository connection · https://developers.cloudflare.com/api/resources/workers_builds/subresources/repos/subresources/connections/methods/upsert/
// PUT /accounts/{account_id}/builds/repos/connections  { provider_account_id, provider_account_name, provider_type, repo_id, repo_name }
// NOTE: this only saves the repo connection. A real connection still needs a trigger (see Builds API reference), which
// requires a build_token_uuid and the Worker's tag (external_script_id, from GET /accounts/{id}/workers/scripts), not the
// Worker name. Creating that trigger is the remaining piece before pushes actually deploy — flagged here, not implemented.
// TODO: custom CI Workflow and multiple Workers per branch are not wired; that needs the separate
// cf.artifacts.repo.pushed -> Workflow path, not Workers Builds.
async function enableWorkerBuilds(token: string, accountId: string, scriptName: string, repo: RepoLink): Promise<CfOutcome<true>> {
  const response = await cfWrite(
    token,
    "PUT",
    `/accounts/${accountId}/builds/repos/connections`,
    JSON.stringify({
      provider_account_id: repo.namespace || ARTIFACTS_NAMESPACE,
      provider_account_name: repo.namespace || ARTIFACTS_NAMESPACE,
      provider_type: "origin",
      repo_id: repo.repoFullName,
      repo_name: repo.repoFullName,
    }),
  );
  if (response.status === 401 || response.status === 403) return "reconnect";
  if (response.status !== 200 && response.status !== 201 && response.status !== 204) return "unavailable";
  void scriptName;
  return true;
}

// Artifacts REST has no confirmed list-branches route. Try /branches, then /refs, then the repo default_branch,
// and stitch Workers Builds history. A 404 must not invent branches. Still unverified on a live account.
async function listRepoBranches(
  token: string,
  accountId: string,
  repo: RepoLink,
  scriptName: string,
): Promise<CfOutcome<{ branches: RepoBranch[]; latestCommit: RepoLatestCommit | null; sync: { status: string; detail: string }; workers: string[] }>> {
  const artifact = await readArtifactBranches(token, accountId, repo);
  if (artifact === "reconnect") return "reconnect";
  const history = await listBuildBranches(token, accountId, scriptName);
  if (history === "reconnect") return "reconnect";
  const branches = new Map<string, RepoBranch>();
  if (artifact && artifact !== "unavailable") {
    for (const branch of artifact.branches) branches.set(branch.name, branch);
  }
  if (history !== "unavailable") {
    for (const branch of history) {
      const name = branchName(branch.name);
      if (!name) continue;
      const current = branches.get(name);
      branches.set(name, {
        name,
        worker: current?.worker ?? null,
        url: current?.url || branch.url,
        lastDeployed: current?.lastDeployed || branch.updatedAt,
        connected: Boolean(current?.connected || branch.url),
        production: false,
      });
    }
  }
  if (branches.size === 0) {
    if (artifact === "unavailable" && history === "unavailable") return "unavailable";
    return "unavailable";
  }
  const names = [...branches.values()];
  const onlyProduction = names.length === 1 && names[0]?.name === repo.productionBranch;
  const artifactRows = artifact === "unavailable" || !artifact ? null : artifact;
  const fromHistory = !artifactRows || artifactRows.branches.length === 0;
  return {
    branches: names,
    latestCommit: artifactRows?.latestCommit ?? null,
    sync: {
      status: onlyProduction ? "unknown" : "ok",
      detail: onlyProduction ? "Only the production branch was confirmed." : fromHistory ? "Branches from Workers Builds history." : artifactRows?.sync.detail || "Synced",
    },
    workers: artifactRows && artifactRows.workers.length ? artifactRows.workers : [scriptName],
  };
}

async function readArtifactBranches(
  token: string,
  accountId: string,
  repo: RepoLink,
): Promise<CfOutcome<{ branches: RepoBranch[]; latestCommit: RepoLatestCommit | null; sync: { status: string; detail: string }; workers: string[] }>> {
  const base = `${artifactsBase(accountId, repo.namespace)}/repos/${encodeURIComponent(repo.repoName)}`;
  const listed = await cfStatus<{
    result?: unknown;
    latest_commit?: CommitBody;
    sync?: { status?: string; detail?: string; message?: string };
    workers?: string[];
  }>(token, "GET", `${base}/branches`);
  if (listed.status === 401 || listed.status === 403) return "reconnect";
  if (listed.status === 200) {
    const branches = branchRows(listed.body?.result);
    if (branches.length) {
      const sync = listed.body?.sync;
      return {
        branches,
        latestCommit: toCommit(listed.body?.latest_commit ?? null),
        sync: { status: sync?.status || "ok", detail: sync?.detail || sync?.message || "Synced" },
        workers: Array.isArray(listed.body?.workers) ? listed.body.workers.filter((name) => typeof name === "string") : [],
      };
    }
  }
  const refs = await cfStatus<{ result?: unknown }>(token, "GET", `${base}/refs`);
  if (refs.status === 401 || refs.status === 403) return "reconnect";
  if (refs.status === 200) {
    const branches = branchRows(refs.body?.result);
    if (branches.length) {
      return { branches, latestCommit: null, sync: { status: "ok", detail: "Synced from Artifacts refs." }, workers: [] };
    }
  }
  const record = await cfStatus<{ result?: ArtifactRepoBody }>(token, "GET", base);
  if (record.status === 401 || record.status === 403) return "reconnect";
  if (record.status === 200) {
    const name = branchName(record.body?.result?.default_branch || record.body?.result?.production_branch || "");
    if (name) {
      return {
        branches: [{ name, worker: null, url: null, lastDeployed: null, connected: false, production: false }],
        latestCommit: null,
        sync: { status: "unknown", detail: "Only the production branch was confirmed." },
        workers: [],
      };
    }
  }
  return "unavailable";
}

function branchRows(result: unknown): RepoBranch[] {
  const found = new Map<string, RepoBranch>();
  const visit = (value: unknown) => {
    if (typeof value === "string") {
      const name = branchName(value.replace(/^refs\/heads\//, ""));
      if (name) found.set(name, { name, worker: null, url: null, lastDeployed: null, connected: false, production: false });
      return;
    }
    if (!value || typeof value !== "object") return;
    const row = value as BranchBody & { ref?: string; type?: string };
    if (row.type && row.type !== "branch" && row.type !== "heads") return;
    const parsed = toBranch({ ...row, name: row.name || row.ref?.replace(/^refs\/heads\//, "") });
    if (parsed) found.set(parsed.name, parsed);
  };
  if (Array.isArray(result)) {
    for (const row of result) visit(row);
    return [...found.values()];
  }
  for (const row of rows(result)) visit(row);
  if (result && typeof result === "object") {
    const record = result as { refs?: unknown; heads?: unknown };
    if (Array.isArray(record.refs)) for (const row of record.refs) visit(row);
    if (Array.isArray(record.heads)) for (const row of record.heads) visit(row);
  }
  return [...found.values()];
}

// Trigger chain (unverified live): worker tag -> preview trigger (branch_includes, previews enabled) ->
// POST /accounts/{id}/builds/triggers/{trigger_uuid}/builds. Not POST /workers/scripts/{name}/builds.
async function triggerPreviewBuild(
  token: string,
  accountId: string,
  scriptName: string,
  repo: RepoLink,
  branch: string,
): Promise<CfOutcome<{ url: string | null }>> {
  const tag = await workerTag(token, accountId, scriptName);
  if (tag === "reconnect" || tag === "unavailable") return tag;
  const listed = await listWorkerTriggers(token, accountId, tag);
  if (listed === "reconnect" || listed === "unavailable") return listed;
  let trigger = pickPreviewTrigger(listed, branch, repo.productionBranch);
  if (!trigger) {
    const created = await createPreviewTrigger(token, accountId, tag, repo, listed, branch);
    if (created === "reconnect" || created === "unavailable") return created;
    trigger = created;
  }
  if (!triggerIncludes(trigger, branch)) {
    const updated = await widenPreviewTrigger(token, accountId, trigger, repo.productionBranch);
    if (updated === "reconnect" || updated === "unavailable") return updated;
    trigger = updated;
  }
  const enabled = await enablePreviewBuilds(token, accountId, tag);
  if (enabled === "reconnect") return "reconnect";
  const response = await cfWrite<{ result?: { url?: string; preview_url?: string } }>(
    token,
    "POST",
    `/accounts/${accountId}/builds/triggers/${encodeURIComponent(trigger.uuid)}/builds`,
    JSON.stringify({ branch }),
  );
  if (response.status === 401 || response.status === 403) return "reconnect";
  if (response.status !== 200 && response.status !== 201 && response.status !== 202) return "unavailable";
  return { url: publicHttps(response.body?.result?.url || response.body?.result?.preview_url || null) };
}

function pickPreviewTrigger(triggers: WorkerTrigger[], branch: string, production: string): WorkerTrigger | null {
  const previews = triggers.filter((trigger) => isPreviewTrigger(trigger, production) && triggerIncludes(trigger, branch));
  return previews[0] ?? triggers.find((trigger) => isPreviewTrigger(trigger, production)) ?? null;
}

function isPreviewTrigger(trigger: WorkerTrigger, production: string): boolean {
  if (trigger.deployCommand.toLowerCase().includes("preview")) return true;
  if (trigger.name.toLowerCase().includes("preview")) return true;
  const prod = production.toLowerCase();
  const excludes = trigger.branchExcludes.map((pattern) => pattern.toLowerCase());
  // A catch-all production trigger is not a preview trigger. Require the production branch to be excluded.
  return excludes.includes(prod) && trigger.branchIncludes.length > 0;
}

function triggerIncludes(trigger: WorkerTrigger, branch: string): boolean {
  if (trigger.branchExcludes.some((pattern) => patternMatches(pattern, branch))) return false;
  if (trigger.branchIncludes.length === 0) return false;
  return trigger.branchIncludes.some((pattern) => patternMatches(pattern, branch));
}

function patternMatches(pattern: string, branch: string): boolean {
  if (pattern === "*" || pattern === "**") return true;
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i").test(branch);
}

async function createPreviewTrigger(
  token: string,
  accountId: string,
  tag: string,
  repo: RepoLink,
  existing: WorkerTrigger[],
  branch: string,
): Promise<CfOutcome<WorkerTrigger>> {
  const buildToken = existing.find((trigger) => trigger.buildTokenUuid)?.buildTokenUuid ?? (await firstBuildToken(token, accountId));
  if (buildToken === "reconnect" || buildToken === "unavailable") return buildToken;
  let connection = existing.find((trigger) => trigger.repoConnectionUuid)?.repoConnectionUuid ?? null;
  if (!connection) {
    const upserted = await upsertRepoConnection(token, accountId, repo);
    if (upserted === "reconnect" || upserted === "unavailable") return upserted;
    connection = upserted;
  }
  if (!connection) return "unavailable";
  const sample = existing.find((trigger) => trigger.buildCommand);
  const response = await cfWrite<{ result?: Record<string, unknown> }>(
    token,
    "POST",
    `/accounts/${accountId}/builds/triggers`,
    JSON.stringify({
      branch_includes: ["*"],
      branch_excludes: [repo.productionBranch],
      build_command: sample?.buildCommand || "npm run build",
      deploy_command: "npx wrangler preview",
      build_token_uuid: buildToken,
      external_script_id: tag,
      path_includes: ["*"],
      path_excludes: [],
      repo_connection_uuid: connection,
      root_directory: "/",
      trigger_name: "Preview branches",
    }),
  );
  if (response.status === 401 || response.status === 403) return "reconnect";
  const created = response.body?.result ? toCreatedTrigger(response.body.result) : null;
  if (created && (response.status === 200 || response.status === 201)) return created;
  if (response.status === 409) {
    const again = await listWorkerTriggers(token, accountId, tag);
    if (again === "reconnect" || again === "unavailable") return again;
    return pickPreviewTrigger(again, branch, repo.productionBranch) ?? "unavailable";
  }
  return "unavailable";
}

async function widenPreviewTrigger(token: string, accountId: string, trigger: WorkerTrigger, production: string): Promise<CfOutcome<WorkerTrigger>> {
  const includes = trigger.branchIncludes.includes("*") ? trigger.branchIncludes : ["*", ...trigger.branchIncludes];
  const excludes = trigger.branchExcludes.some((pattern) => pattern.toLowerCase() === production.toLowerCase())
    ? trigger.branchExcludes
    : [...trigger.branchExcludes, production];
  const response = await cfWrite<{ result?: Record<string, unknown> }>(
    token,
    "PATCH",
    `/accounts/${accountId}/builds/triggers/${encodeURIComponent(trigger.uuid)}`,
    JSON.stringify({ branch_includes: includes, branch_excludes: excludes, trigger_name: trigger.name || "Preview branches" }),
  );
  if (response.status === 401 || response.status === 403) return "reconnect";
  if (response.status !== 200 && response.status !== 201) return "unavailable";
  return response.body?.result ? toCreatedTrigger(response.body.result) ?? { ...trigger, branchIncludes: includes, branchExcludes: excludes } : { ...trigger, branchIncludes: includes, branchExcludes: excludes };
}

async function enablePreviewBuilds(token: string, accountId: string, tag: string): Promise<CfOutcome<true>> {
  const current = await cfStatus<{ result?: { previews_enabled?: boolean } }>(token, "GET", `/accounts/${accountId}/builds/workers/${encodeURIComponent(tag)}`);
  if (current.status === 401 || current.status === 403) return "reconnect";
  if (current.status === 404 || current.body?.result?.previews_enabled === true) return true;
  if (current.status !== 200) return "unavailable";
  const response = await cfWrite(token, "PATCH", `/accounts/${accountId}/builds/workers/${encodeURIComponent(tag)}`, JSON.stringify({ previews_enabled: true }));
  if (response.status === 401 || response.status === 403) return "reconnect";
  if (response.status !== 200 && response.status !== 201 && response.status !== 204) return "unavailable";
  return true;
}

async function firstBuildToken(token: string, accountId: string): Promise<CfOutcome<string>> {
  const response = await cfStatus<{ result?: unknown }>(token, "GET", `/accounts/${accountId}/builds/tokens`);
  if (response.status === 401 || response.status === 403) return "reconnect";
  if (response.status !== 200) return "unavailable";
  const rows = Array.isArray(response.body?.result) ? response.body.result : [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const uuid = String((row as { build_token_uuid?: string }).build_token_uuid || "");
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uuid)) return uuid;
  }
  return "unavailable";
}

async function upsertRepoConnection(token: string, accountId: string, repo: RepoLink): Promise<CfOutcome<string | null>> {
  const response = await cfWrite<{ result?: Record<string, unknown> }>(
    token,
    "PUT",
    `/accounts/${accountId}/builds/repos/connections`,
    JSON.stringify({
      provider_account_id: repo.namespace || ARTIFACTS_NAMESPACE,
      provider_account_name: repo.namespace || ARTIFACTS_NAMESPACE,
      provider_type: "origin",
      repo_id: repo.repoFullName,
      repo_name: repo.repoFullName,
    }),
  );
  if (response.status === 401 || response.status === 403) return "reconnect";
  if (response.status !== 200 && response.status !== 201 && response.status !== 204) return "unavailable";
  return connectionUuid(response.body?.result ?? null);
}

function connectionUuid(row: Record<string, unknown> | null): string | null {
  if (!row) return null;
  const uuid = String(row.repo_connection_uuid || row.uuid || "");
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uuid) ? uuid : null;
}

function toCreatedTrigger(row: Record<string, unknown>): WorkerTrigger | null {
  const uuid = String(row.trigger_uuid || row.uuid || "");
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(uuid)) return null;
  const connection = row.repo_connection;
  const connectionUuidValue = connection && typeof connection === "object" ? String((connection as { repo_connection_uuid?: string }).repo_connection_uuid || "") : String(row.repo_connection_uuid || "");
  return {
    uuid,
    name: String(row.trigger_name || "Preview branches"),
    branchIncludes: Array.isArray(row.branch_includes) ? row.branch_includes.filter((item): item is string => typeof item === "string") : ["*"],
    branchExcludes: Array.isArray(row.branch_excludes) ? row.branch_excludes.filter((item): item is string => typeof item === "string") : [],
    deployCommand: String(row.deploy_command || "npx wrangler preview"),
    buildCommand: String(row.build_command || ""),
    buildTokenUuid: typeof row.build_token_uuid === "string" ? row.build_token_uuid : null,
    repoConnectionUuid: /^[0-9a-f-]{36}$/i.test(connectionUuidValue) ? connectionUuidValue : null,
  };
}

// Unverified: no "read file contents" REST endpoint was confirmed in the Artifacts REST API docs. README read more likely
// goes through the Git protocol (https://developers.cloudflare.com/artifacts/api/git-protocol/) or ArtifactFS
// (https://developers.cloudflare.com/artifacts/guides/artifact-fs/) via a repo-scoped token, not a flat contents path.
async function readRepoReadme(token: string, accountId: string, repo: RepoLink): Promise<CfOutcome<RepoReadme>> {
  const path = `${artifactsBase(accountId, repo.namespace)}/repos/${encodeURIComponent(repo.repoName)}/contents/README.md`;
  const response = await cfStatus<{ result?: ReadmeBody }>(token, "GET", path);
  if (response.status === 401 || response.status === 403) return "reconnect";
  if (response.status === 404) {
    return { branch: repo.productionBranch, updatedAt: null, updatedBy: null, markdown: "", editUrl: editUrl(repo) };
  }
  if (response.status !== 200) return "unavailable";
  const body = response.body?.result ?? {};
  return {
    branch: body.branch || repo.productionBranch,
    updatedAt: body.updated_at || body.updated_on || null,
    updatedBy: body.updated_by || body.author || null,
    markdown: body.markdown || body.content || "",
    editUrl: body.edit_url || body.html_url || editUrl(repo),
  };
}

const WRITE_PATH = /^\/accounts\/[^/]+\/(artifacts\/|builds\/|workers\/scripts\/[^/]+\/builds)/;

async function cfWrite<T>(token: string, method: "POST" | "PUT" | "PATCH", path: string, body?: string): Promise<{ status: number; body: T | null }> {
  const pathname = path.split("?")[0] ?? path;
  if (!WRITE_PATH.test(pathname)) throw new Error("method_not_allowed");
  // accountCall uses api.cloudflare.com. so the Worker account rewrite does not replace the user bearer.
  const response = await accountCall(token, method, path, body, body === undefined ? undefined : "application/json");
  const parsed = (await response.json().catch(() => null)) as (T & { errors?: { code?: number; message?: string }[] }) | null;
  if (response.status === 401 || response.status === 403) {
    const error = parsed?.errors?.[0];
    console.error("artifacts_write_denied", response.status, error?.code ?? "", pathname, error?.message ?? "");
  }
  return { status: response.status, body: parsed };
}

function rows(result: unknown): ArtifactRepoBody[] {
  if (Array.isArray(result)) return result as ArtifactRepoBody[];
  if (result && typeof result === "object") {
    const record = result as { repos?: unknown; branches?: unknown };
    if (Array.isArray(record.repos)) return record.repos as ArtifactRepoBody[];
    if (Array.isArray(record.branches)) return record.branches as ArtifactRepoBody[];
  }
  return [];
}

function toCandidate(row: ArtifactRepoBody): RepoCandidate | null {
  const repoFullName = repoFullNameOf(row.repo_full_name || row.full_name || row.name || "");
  const fromFull = repoFullName?.includes("/") ? (repoFullName.split("/")[1] ?? "") : repoFullName ?? "";
  const repoName = repoNameOf(row.repo_name || "") ?? repoNameOf(fromFull) ?? repoNameOf(row.name || "");
  if (!repoName || !repoFullName) return null;
  const provider = row.provider === "github" ? "github" : "artifacts";
  const namespace = row.namespace ? namespaceOf(row.namespace) : null;
  return {
    provider,
    namespace,
    repoName,
    repoFullName,
    productionBranch: branchName(row.production_branch || row.default_branch || "main") ?? "main",
  };
}

function toBranch(row: BranchBody): RepoBranch | null {
  const name = branchName(row.name || "");
  if (!name) return null;
  return {
    name,
    worker: row.worker || row.script_name || null,
    url: row.url || row.preview_url || null,
    lastDeployed: row.last_deployed || row.deployed_on || null,
    connected: row.connected === true,
    production: false,
  };
}

function toCommit(row: CommitBody | null): RepoLatestCommit | null {
  if (!row) return null;
  const sha = String(row.sha || row.hash || "").trim();
  const message = String(row.message || row.title || "").trim();
  if (!sha) return null;
  return { sha, message };
}

function publicHttps(value: string | null | undefined): string | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return null;
  const host = url.hostname.toLowerCase();
  if (!host || host.includes("*") || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return null;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return null;
  url.hash = "";
  return url.toString();
}
