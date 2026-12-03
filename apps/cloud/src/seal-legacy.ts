// Seals project-level rows written before migration 0025 (plaintext names, labels, previews, repos, summaries, account
// names) and fills their lookup hashes. Idempotent and bounded: each run handles at most BATCH rows per table, so the
// daily cron (and `pnpm --filter flarepunk-cloud exec wrangler dev --test-scheduled` locally) converges in a few runs.
// Readers already pass legacy plaintext through, so nothing breaks between runs.
import { F, fieldHash, isSealedField, sealField } from "./project-crypto.ts";

const BATCH = 200;
const LEGACY = (column: string) => `(${column} IS NOT NULL AND ${column} NOT LIKE 'p1.%')`;

export type SealReport = Record<string, number>;

export async function sealLegacyProjectData(db: D1Database, key: string | undefined): Promise<SealReport> {
  if (!key) return {};
  const report: SealReport = {};
  const seal = (purpose: string, value: string | null) => (value === null || isSealedField(value) ? Promise.resolve(value) : sealField(key, purpose, value));
  const hash = (purpose: string, value: string | null) => (value === null ? Promise.resolve(null) : fieldHash(key, purpose, value));

  const projects =
    (
      await db
        .prepare(`SELECT id, name, primary_script FROM projects WHERE ${LEGACY("name")} OR ${LEGACY("primary_script")} OR name_hash IS NULL LIMIT ${BATCH}`)
        .all<{ id: string; name: string; primary_script: string | null }>()
    ).results ?? [];
  // Hashes are only computed from plaintext; a row already sealed but missing its hash cannot be fixed here and is skipped.
  const projectWrites = [];
  for (const row of projects) {
    if (isSealedField(row.name)) continue;
    const script = isSealedField(row.primary_script) ? null : row.primary_script;
    projectWrites.push(
      db
        .prepare("UPDATE projects SET name = ?, name_hash = ?, primary_script = ?, primary_script_hash = COALESCE(?, primary_script_hash) WHERE id = ?")
        .bind(await seal(F.projectName, row.name), await hash(F.projectName, row.name), await seal(F.primaryScript, row.primary_script), await hash(F.primaryScript, script), row.id),
    );
  }
  report.projects = projectWrites.length;

  const resources =
    (await db.prepare(`SELECT id, label FROM project_resources WHERE ${LEGACY("label")} LIMIT ${BATCH}`).all<{ id: string; label: string }>()).results ?? [];
  const resourceWrites = await Promise.all(resources.map(async (row) => db.prepare("UPDATE project_resources SET label = ? WHERE id = ?").bind(await seal(F.resourceLabel, row.label), row.id)));
  report.resources = resourceWrites.length;

  const previews =
    (
      await db
        .prepare(`SELECT id, worker, name, url FROM project_previews WHERE ${LEGACY("worker")} OR ${LEGACY("name")} OR ${LEGACY("url")} LIMIT ${BATCH}`)
        .all<{ id: string; worker: string; name: string; url: string | null }>()
    ).results ?? [];
  const previewWrites = [];
  for (const row of previews) {
    if (isSealedField(row.worker) || isSealedField(row.name)) {
      previewWrites.push(db.prepare("UPDATE project_previews SET url = ? WHERE id = ?").bind(await seal(F.previewUrl, row.url), row.id));
      continue;
    }
    previewWrites.push(
      db
        .prepare("UPDATE project_previews SET worker = ?, name = ?, worker_hash = ?, name_hash = ?, url = ? WHERE id = ?")
        .bind(
          await seal(F.previewWorker, row.worker),
          await seal(F.previewName, row.name),
          await hash(F.previewWorker, row.worker),
          await hash(F.previewName, row.name),
          await seal(F.previewUrl, row.url),
          row.id,
        ),
    );
  }
  report.previews = previewWrites.length;

  const repos =
    (
      await db
        .prepare(
          `SELECT id, namespace, repo_name, repo_full_name, production_branch FROM project_repos
            WHERE ${LEGACY("namespace")} OR ${LEGACY("repo_name")} OR ${LEGACY("repo_full_name")} OR ${LEGACY("production_branch")} LIMIT ${BATCH}`,
        )
        .all<{ id: string; namespace: string | null; repo_name: string; repo_full_name: string; production_branch: string }>()
    ).results ?? [];
  const repoWrites = await Promise.all(
    repos.map(async (row) =>
      db
        .prepare("UPDATE project_repos SET namespace = ?, repo_name = ?, repo_full_name = ?, production_branch = ? WHERE id = ?")
        .bind(
          await seal(F.repoNamespace, row.namespace),
          await seal(F.repoName, row.repo_name),
          await seal(F.repoFullName, row.repo_full_name),
          await seal(F.repoBranch, row.production_branch),
          row.id,
        ),
    ),
  );
  report.repos = repoWrites.length;

  const activity = (await db.prepare(`SELECT id, summary FROM activity WHERE ${LEGACY("summary")} LIMIT ${BATCH}`).all<{ id: string; summary: string }>()).results ?? [];
  const activityWrites = await Promise.all(activity.map(async (row) => db.prepare("UPDATE activity SET summary = ? WHERE id = ?").bind(await seal(F.activitySummary, row.summary), row.id)));
  report.activity = activityWrites.length;

  const accounts =
    (await db.prepare(`SELECT id, cf_account_name FROM cf_connections WHERE ${LEGACY("cf_account_name")} LIMIT ${BATCH}`).all<{ id: string; cf_account_name: string }>()).results ?? [];
  const accountWrites = await Promise.all(
    accounts.map(async (row) => db.prepare("UPDATE cf_connections SET cf_account_name = ? WHERE id = ?").bind(await seal(F.cfAccountName, row.cf_account_name), row.id)),
  );
  report.cf_connections = accountWrites.length;

  const writes = [...projectWrites, ...resourceWrites, ...previewWrites, ...repoWrites, ...activityWrites, ...accountWrites];
  if (writes.length) await db.batch(writes);
  return report;
}
