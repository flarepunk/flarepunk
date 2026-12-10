import { accountBody, accountCall, accountJson, readCapped, utf8Text } from "./cf-account.ts";

export const KV_VALUE_CAP = 32 * 1024;
const PAGE = 25;
const WRITE_LIMIT = 25;

export type KvValueState = "text" | "binary" | "truncated" | "missing";

export type KvRow = {
  key: string;
  value: string | null;
  valueState: KvValueState;
  bytes: number | null;
  expiration: number | null;
  metadata: string | null;
};

export type KvView = {
  namespace: { id: string; name: string };
  rows: KvRow[];
  cursor: string | null;
  complete: boolean;
  prefix: string;
};

export type KvUpdate = { key: string; value: string };

export function kvKey(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  if (new TextEncoder().encode(value).byteLength > 512) return null;
  return value;
}

export function namespaceId(value: unknown): string | null {
  if (typeof value !== "string" || !value || value.length > 64) return null;
  if (/[/?#\\\s]/.test(value)) return null;
  return value;
}

export function kvWrites(body: Record<string, unknown>): { updates: KvUpdate[]; deletes: string[] } {
  const updates = Array.isArray(body.updates) ? body.updates : [];
  const deletes = Array.isArray(body.deletes) ? body.deletes : [];
  if (updates.length + deletes.length === 0 || updates.length > WRITE_LIMIT || deletes.length > WRITE_LIMIT) throw new Error("invalid_input");
  const next: KvUpdate[] = [];
  const seen = new Set<string>();
  for (const item of updates) {
    const row = item && typeof item === "object" ? item as Record<string, unknown> : null;
    const key = kvKey(row?.key);
    if (!key || typeof row?.value !== "string" || new TextEncoder().encode(row.value).byteLength > KV_VALUE_CAP) throw new Error("invalid_input");
    if (seen.has(key)) throw new Error("invalid_input");
    seen.add(key);
    next.push({ key, value: row.value });
  }
  const removed: string[] = [];
  for (const item of deletes) {
    const key = kvKey(item);
    if (!key || seen.has(`delete:${key}`)) throw new Error("invalid_input");
    seen.add(`delete:${key}`);
    removed.push(key);
  }
  return { updates: next, deletes: removed };
}

type ListedKey = { name?: string; expiration?: number; metadata?: unknown };

export async function readKvView(
  token: string,
  accountId: string,
  namespace: { id: string; name: string },
  prefix = "",
  cursor = "",
): Promise<KvView> {
  const id = namespaceId(namespace.id);
  if (!id) throw new Error("invalid_input");
  if (prefix && !kvKey(prefix)) throw new Error("invalid_input");
  const params = new URLSearchParams({ limit: String(PAGE) });
  if (prefix) params.set("prefix", prefix);
  if (cursor) params.set("cursor", cursor);
  const listed = await accountBody<{ result?: ListedKey[]; result_info?: { cursor?: string } }>(
    token,
    "GET",
    `/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(id)}/keys?${params}`,
    undefined,
    "kv_unauthorized",
    Boolean(cursor),
  );
  const keys = (listed?.result ?? []).flatMap((item) => (typeof item.name === "string" ? [item] : []));
  const values = new Map<string, { valueState: KvValueState; value: string | null; bytes: number | null }>();
  for (let i = 0; i < keys.length; i += 5) {
    const chunk = await Promise.all(keys.slice(i, i + 5).map((item) => readKvValue(token, accountId, id, item.name!)));
    keys.slice(i, i + 5).forEach((item, index) => values.set(item.name!, chunk[index]!));
  }
  const next = listed?.result_info?.cursor || null;
  return {
    namespace: { id, name: namespace.name },
    rows: keys.map((item) => {
      const value = values.get(item.name!) ?? { valueState: "missing" as const, value: null, bytes: null };
      return {
        key: item.name!,
        value: value.value,
        valueState: value.valueState,
        bytes: value.bytes,
        expiration: typeof item.expiration === "number" ? item.expiration : null,
        metadata: metadataText(item.metadata),
      };
    }),
    cursor: next,
    complete: !next,
    prefix,
  };
}

export async function writeKv(
  token: string,
  accountId: string,
  namespaceIdValue: string,
  updates: KvUpdate[],
  deletes: string[],
): Promise<void> {
  const id = namespaceId(namespaceIdValue);
  if (!id) throw new Error("invalid_input");
  for (const update of updates) {
    const current = await currentEntry(token, accountId, id, update.key);
    if (expiresSoon(current.expiration)) throw new Error("expires_soon");
    const value = await readKvValue(token, accountId, id, update.key, "kv_write_unauthorized");
    if (value.valueState !== "text") throw new Error("value_not_text");
    await putValue(token, accountId, id, update.key, update.value, current.expiration, current.metadata);
  }
  for (const key of deletes) await deleteValue(token, accountId, id, key);
}

async function currentEntry(token: string, accountId: string, id: string, key: string): Promise<{ expiration: number | null; metadata: unknown }> {
  const params = new URLSearchParams({ prefix: key, limit: "10" });
  const listed = await accountJson<ListedKey[]>(
    token,
    "GET",
    `/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(id)}/keys?${params}`,
    undefined,
    "kv_write_unauthorized",
  );
  const match = (listed ?? []).find((item) => item.name === key);
  if (!match) throw new Error("not_found");
  return { expiration: typeof match.expiration === "number" ? match.expiration : null, metadata: match.metadata ?? {} };
}

async function readKvValue(token: string, accountId: string, id: string, key: string, denied = "kv_unauthorized"): Promise<{ valueState: KvValueState; value: string | null; bytes: number | null }> {
  const response = await accountCall(
    token,
    "GET",
    `/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(id)}/values/${encodeURIComponent(key)}`,
  );
  if (response.status === 404) {
    await response.body?.cancel();
    return { valueState: "missing", value: null, bytes: null };
  }
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel();
    throw new Error(denied);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("cloudflare_request_failed");
  }
  const header = Number(response.headers.get("content-length"));
  const known = Number.isFinite(header) && header >= 0 ? header : null;
  const { bytes, truncated } = await readCapped(response, KV_VALUE_CAP);
  if (truncated) return { valueState: "truncated", value: null, bytes: known ?? bytes.byteLength };
  const text = utf8Text(bytes);
  if (text == null) return { valueState: "binary", value: null, bytes: bytes.byteLength };
  return { valueState: "text", value: text, bytes: bytes.byteLength };
}

async function putValue(token: string, accountId: string, id: string, key: string, value: string, expiration: number | null, metadata: unknown): Promise<void> {
  let metadataJson = "{}";
  try {
    metadataJson = JSON.stringify(metadata ?? {});
  } catch {
    throw new Error("cloudflare_request_failed");
  }
  const form = new FormData();
  form.set("value", value);
  form.set("metadata", metadataJson);
  const query = expiration ? `?expiration=${expiration}` : "";
  const response = await accountCall(
    token,
    "PUT",
    `/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(id)}/values/${encodeURIComponent(key)}${query}`,
    form,
  );
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel();
    throw new Error("kv_write_unauthorized");
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("cloudflare_request_failed");
  }
  await response.body?.cancel();
}

async function deleteValue(token: string, accountId: string, id: string, key: string): Promise<void> {
  const response = await accountCall(
    token,
    "DELETE",
    `/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(id)}/values/${encodeURIComponent(key)}`,
  );
  await response.body?.cancel();
  if (response.status === 404) return;
  if (response.status === 401 || response.status === 403) throw new Error("kv_write_unauthorized");
  if (!response.ok) throw new Error("cloudflare_request_failed");
}

function expiresSoon(expiration: number | null): boolean {
  if (!expiration) return false;
  return expiration * 1000 <= Date.now() + 60_000;
}

function metadataText(metadata: unknown): string | null {
  if (metadata == null) return null;
  try {
    const text = JSON.stringify(metadata);
    return text === "{}" ? null : text;
  } catch {
    return null;
  }
}

