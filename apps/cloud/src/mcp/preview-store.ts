import { publicHttps } from "../previews.ts";
import { newId } from "./identity.ts";
import { F, fieldHash, lookupHashes, openField, sealField } from "../project-crypto.ts";

// Owns preview names, slugs, `project_previews` rows and the Workers path allowlist for the preview tools.
// It never writes `activity`; callers do that in their own `writeWithActivity`.

const NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const DNS_LABEL_LIMIT = 63;

export type PreviewRow = {
  id: string;
  org_id: string;
  project_id: string;
  connection_id: string;
  worker: string;
  name: string;
  cloudflare_id: string | null;
  url: string | null;
  last_deployment_id: string | null;
  created_at: string;
  updated_at: string;
};

export function maxPreviewNameLength(worker: string): number {
  return DNS_LABEL_LIMIT - (worker.length + 1);
}

/** Never normalises: a name that is not already in slug form is refused. */
export function previewNameProblem(worker: string, name: string): string | null {
  const max = maxPreviewNameLength(worker);
  if (max < 1 || name.length < 1 || name.length > max || !NAME_PATTERN.test(name)) {
    return `preview must be lowercase letters, digits and dashes, at most ${Math.max(max, 0)} characters for this Worker`;
  }
  return null;
}

/** Only for comparing a Cloudflare preview name against the wanted slug; never used to rewrite a name. */
export function previewSlug(worker: string, name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .slice(0, Math.max(maxPreviewNameLength(worker), 0))
    .replace(/-+$/, "");
}

/** A different existing preview whose slug equals the wanted one; null when free or held by the same name. */
export function slugHolder(previews: { name: string }[], worker: string, name: string): string | null {
  const wanted = previewSlug(worker, name);
  for (const preview of previews) {
    if (preview.name !== name && previewSlug(worker, preview.name) === wanted) return preview.name;
  }
  return null;
}

/**
 * First entry of Cloudflare's preview `urls[]` that `publicHttps` accepts. The real shape is unverified, so both
 * `string[]` and `{ href }[]` are read.
 */
export function previewUrl(urls: unknown): string | null {
  if (!Array.isArray(urls)) return null;
  for (const entry of urls) {
    const href = typeof entry === "string" ? entry : entry && typeof entry === "object" && typeof (entry as { href?: unknown }).href === "string" ? (entry as { href: string }).href : null;
    const safe = href ? publicHttps(href) : null;
    if (safe) return safe;
  }
  return null;
}

const SELECT_PREVIEW = "SELECT id, org_id, project_id, connection_id, worker, name, cloudflare_id, url, last_deployment_id, created_at, updated_at FROM project_previews";

// worker, name and url are sealed at rest (project-crypto.ts). Lookups use worker_hash/name_hash; a row written before
// migration 0025 (no hashes yet) still matches on its plaintext until the daily seal job rewrites it.
async function openPreview(key: string | undefined, row: PreviewRow): Promise<PreviewRow> {
  const [worker, name, url] = await Promise.all([openField(key, F.previewWorker, row.worker), openField(key, F.previewName, row.name), openField(key, F.previewUrl, row.url)]);
  return { ...row, worker, name, url };
}

export async function findPreviewRow(db: D1Database, key: string | undefined, connectionId: string, worker: string, name: string): Promise<PreviewRow | null> {
  const [[workerHash, workerUnkeyed], [nameHash, nameUnkeyed]] = await Promise.all([lookupHashes(key, F.previewWorker, worker), lookupHashes(key, F.previewName, name)]);
  const row = await db
    .prepare(
      `${SELECT_PREVIEW} WHERE connection_id = ? AND ((worker_hash = ? AND name_hash = ?) OR (worker_hash = ? AND name_hash = ?) OR (worker_hash IS NULL AND worker = ? AND name = ?))`,
    )
    .bind(connectionId, workerHash, nameHash, workerUnkeyed, nameUnkeyed, worker, name)
    .first<PreviewRow>();
  return row ? openPreview(key, row) : null;
}

export async function listPreviewRows(db: D1Database, key: string | undefined, connectionId: string, worker: string): Promise<PreviewRow[]> {
  const [workerHash, workerUnkeyed] = await lookupHashes(key, F.previewWorker, worker);
  const rows = await db
    .prepare(`${SELECT_PREVIEW} WHERE connection_id = ? AND (worker_hash IN (?, ?) OR (worker_hash IS NULL AND worker = ?))`)
    .bind(connectionId, workerHash, workerUnkeyed, worker)
    .all<PreviewRow>();
  const opened = await Promise.all((rows.results ?? []).map((row) => openPreview(key, row)));
  return opened.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function isPreviewUniqueViolation(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed/i.test(message) && message.includes("project_previews.");
}

/** Inserts the row when absent and re-reads after a UNIQUE race. A row of another Project is reported, never adopted. */
export async function claimPreviewRow(
  db: D1Database,
  key: string | undefined,
  project: { id: string; org_id: string; connection_id: string },
  worker: string,
  name: string,
): Promise<{ row: PreviewRow; inserted: boolean } | { heldBy: { project_id: string } }> {
  const outcome = (row: PreviewRow, inserted: boolean) => (row.project_id === project.id ? { row, inserted } : { heldBy: { project_id: row.project_id } });
  const existing = await findPreviewRow(db, key, project.connection_id, worker, name);
  if (existing) return outcome(existing, false);
  const now = new Date().toISOString();
  let inserted = true;
  try {
    const [sealedWorker, sealedName, workerHash, nameHash] = await Promise.all([
      sealField(key, F.previewWorker, worker),
      sealField(key, F.previewName, name),
      fieldHash(key, F.previewWorker, worker),
      fieldHash(key, F.previewName, name),
    ]);
    await db
      .prepare("INSERT INTO project_previews (id, org_id, project_id, connection_id, worker, name, worker_hash, name_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(newId(), project.org_id, project.id, project.connection_id, sealedWorker, sealedName, workerHash, nameHash, now, now)
      .run();
  } catch (error) {
    if (!isPreviewUniqueViolation(error)) throw error;
    inserted = false;
  }
  const row = await findPreviewRow(db, key, project.connection_id, worker, name);
  if (!row) throw new Error("preview row missing after claim");
  return outcome(row, inserted);
}

export async function recordPreview(
  db: D1Database,
  key: string | undefined,
  row: Pick<PreviewRow, "id">,
  recorded: { cloudflareId: string; url: string | null; deploymentId: string },
): Promise<void> {
  await db
    .prepare("UPDATE project_previews SET cloudflare_id = ?, url = ?, last_deployment_id = ?, updated_at = ? WHERE id = ?")
    .bind(recorded.cloudflareId, await sealField(key, F.previewUrl, recorded.url), recorded.deploymentId, new Date().toISOString(), row.id)
    .run();
}

/** Records the Cloudflare preview right after it is created, before any upload, so a failed upload leaves a managed preview. */
export async function stampPreview(db: D1Database, key: string | undefined, row: Pick<PreviewRow, "id">, stamped: { cloudflareId: string; url: string | null }): Promise<void> {
  await db
    .prepare("UPDATE project_previews SET cloudflare_id = ?, url = ?, updated_at = ? WHERE id = ?")
    .bind(stamped.cloudflareId, await sealField(key, F.previewUrl, stamped.url), new Date().toISOString(), row.id)
    .run();
}

export async function forgetPreview(db: D1Database, id: string): Promise<void> {
  await db.prepare("DELETE FROM project_previews WHERE id = ?").bind(id).run();
}

const SEGMENT = "[A-Za-z0-9_-]+";
const PREVIEWS = `^/accounts/[a-f0-9]{32}/workers/workers/${SEGMENT}/previews`;
const PARENT_WORKER = new RegExp(`^/accounts/[a-f0-9]{32}/workers/workers/${SEGMENT}$`, "i");
const PREVIEW_LIST = new RegExp(`${PREVIEWS}$`, "i");
const PREVIEW_ONE = new RegExp(`${PREVIEWS}/${SEGMENT}$`, "i");
const PREVIEW_DEPLOYMENTS = new RegExp(`${PREVIEWS}/${SEGMENT}/deployments$`, "i");

/**
 * Only the preview endpoints are reachable: list/create, one preview, and its deployments. Production deployments,
 * `/workers/scripts/*` and Worker creation are all rejected. A query string is allowed (list paging); trailing
 * slashes and percent-encoding are not.
 */
export function assertPreviewPath(method: string, path: string): void {
  const pathname = path.split("?")[0] ?? path;
  // The one non-preview path: a read that exists only to prove the parent Worker exists. Worker creation stays rejected.
  if (method === "GET" && PARENT_WORKER.test(pathname)) return;
  if (method === "GET" && (PREVIEW_LIST.test(pathname) || PREVIEW_ONE.test(pathname))) return;
  if (method === "POST" && (PREVIEW_LIST.test(pathname) || PREVIEW_DEPLOYMENTS.test(pathname))) return;
  if (method === "DELETE" && PREVIEW_ONE.test(pathname)) return;
  throw new Error("invalid_path");
}
