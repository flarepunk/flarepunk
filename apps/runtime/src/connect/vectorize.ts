import { accountJson } from "./cf-account.ts";

const PAGE = 25;
const BATCH = 20;

export type VectorRow = { id: string; dimensions: number | null; metadata: string | null };

export type VectorView = {
  index: { id: string; name: string };
  rows: VectorRow[];
  cursor: string | null;
  total: number | null;
  cursorExpires: string | null;
};

type Listed = {
  vectors?: { id?: string }[];
  nextCursor?: string;
  totalCount?: number;
  cursorExpirationTimestamp?: string;
};

type Fetched = { id?: string; values?: unknown; metadata?: unknown; vector?: { values?: unknown } };

export function indexName(value: unknown): string | null {
  if (typeof value !== "string" || !value || value.length > 128) return null;
  if (/[/?#\\\s]/.test(value)) return null;
  return value;
}

export function vectorRows(ids: string[], fetched: unknown): VectorRow[] {
  const list = Array.isArray(fetched) ? fetched : [];
  const byId = new Map<string, Fetched>();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const row = item as Fetched;
    if (typeof row.id === "string") byId.set(row.id, row);
  }
  return ids.map((id) => {
    const row = byId.get(id);
    return { id, dimensions: row ? dimensionsOf(row) : null, metadata: row ? metadataText(row.metadata) : null };
  });
}

export async function readVectorView(
  token: string,
  accountId: string,
  index: { id: string; name: string },
  cursor = "",
): Promise<VectorView> {
  const name = indexName(index.id);
  if (!name) throw new Error("invalid_input");
  const params = new URLSearchParams({ count: String(PAGE) });
  if (cursor) params.set("cursor", cursor);
  const listed = await accountJson<Listed>(
    token,
    "GET",
    `/accounts/${encodeURIComponent(accountId)}/vectorize/v2/indexes/${encodeURIComponent(name)}/list?${params}`,
    undefined,
    "vectorize_unauthorized",
    Boolean(cursor),
  );
  const ids = (listed?.vectors ?? []).flatMap((item) => (typeof item.id === "string" ? [item.id] : []));
  const fetched: Fetched[] = [];
  for (let i = 0; i < ids.length; i += BATCH) {
    const chunk = ids.slice(i, i + BATCH);
    const result = await accountJson<Fetched[] | { vectors?: Fetched[] }>(
      token,
      "POST",
      `/accounts/${encodeURIComponent(accountId)}/vectorize/v2/indexes/${encodeURIComponent(name)}/get_by_ids`,
      { ids: chunk },
      "vectorize_unauthorized",
    );
    fetched.push(...(Array.isArray(result) ? result : result?.vectors ?? []));
  }
  return {
    index: { id: name, name: index.name || name },
    rows: vectorRows(ids, fetched),
    cursor: listed?.nextCursor || null,
    total: typeof listed?.totalCount === "number" ? listed.totalCount : null,
    cursorExpires: listed?.cursorExpirationTimestamp || null,
  };
}

function dimensionsOf(row: Fetched): number | null {
  const values = Array.isArray(row.values) ? row.values : Array.isArray(row.vector?.values) ? row.vector.values : null;
  return values ? values.length : null;
}

function metadataText(metadata: unknown): string | null {
  if (metadata == null) return null;
  try {
    const text = JSON.stringify(metadata);
    if (text === "{}") return null;
    return text.length > 4000 ? `${text.slice(0, 4000)}…` : text;
  } catch {
    return null;
  }
}
