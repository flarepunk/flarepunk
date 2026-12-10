import type { Env } from "./env.ts";

type Script = { id?: string; name?: string };

export type ColumnInfo = { name: string; type: string };

type Account = { id: string; name: string };
type Zone = { id: string; name: string };
type TokenVerifyResult = { id: string; status: string };

export async function cloudflareUserId(token: string): Promise<string | null> {
  const body = await cloudflareWithToken<{ result?: { id?: string } }>(token, "/user", { method: "GET" });
  return body.result?.id ?? null;
}

export async function verifyCloudflareToken(token: string): Promise<boolean> {
  const body = await cloudflareWithToken<{ result?: TokenVerifyResult }>(token, "/user/tokens/verify", {
    method: "GET",
  });
  return body.result?.status === "active";
}

export async function listCloudflareAccounts(
  token: string,
): Promise<Array<{ id: string; name: string }>> {
  const body = await cloudflareWithToken<{ result?: Account[] }>(token, "/accounts");
  return (body.result ?? []).map(({ id, name }) => ({ id, name }));
}

export async function listCloudflareZones(
  token: string,
): Promise<Array<{ id: string; name: string }>> {
  const body = await cloudflareWithToken<{ result?: Zone[] }>(token, "/zones");
  return (body.result ?? []).map(({ id, name }) => ({ id, name }));
}

export async function createCloudflareZone(
  token: string,
  name: string,
  accountId: string,
): Promise<{ id: string; name: string }> {
  const body = await cloudflareWithToken<{ result?: Zone }>(token, "/zones", {
    method: "POST",
    body: JSON.stringify({ name, account: { id: accountId } }),
  });
  if (!body.result) throw new Error("cloudflare_request_failed");
  return { id: body.result.id, name: body.result.name };
}

export async function listWorkerIds(env: Env): Promise<string[]> {
  const body = await cloudflare<{ result?: Script[] }>(env, `/accounts/${env.CF_ACCOUNT_ID}/workers/scripts`);
  return (body.result ?? []).map((script) => script.id || script.name).filter((id): id is string => Boolean(id));
}

export async function listD1Tables(env: Env, databaseId: string): Promise<string[]> {
  const body = await cloudflare<{ result?: { results?: { name?: string }[] }[] }>(
    env,
    `/accounts/${env.CF_ACCOUNT_ID}/d1/database/${databaseId}/query`,
    {
      method: "POST",
      body: JSON.stringify({
        sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
      }),
    },
  );
  const rows = body.result?.[0]?.results ?? [];
  return rows.map((row) => row.name).filter((name): name is string => Boolean(name));
}

export function quoteD1Identifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

export async function getD1TableColumns(env: Env, databaseId: string, tableName: string): Promise<ColumnInfo[]> {
  const body = await cloudflare<{ result?: { results?: { name?: string; type?: string }[] }[] }>(
    env,
    `/accounts/${env.CF_ACCOUNT_ID}/d1/database/${databaseId}/query`,
    {
      method: "POST",
      body: JSON.stringify({ sql: `PRAGMA table_info(${quoteD1Identifier(tableName)})` }),
    },
  );
  const raw = body.result?.[0]?.results ?? [];
  return raw
    .filter((row): row is { name: string; type: string } => typeof row.name === "string")
    .map((row) => ({ name: row.name, type: typeof row.type === "string" ? row.type : "" }));
}

export async function queryD1Rows(
  env: Env,
  databaseId: string,
  tableName: string,
  columns: ColumnInfo[],
): Promise<Array<Record<string, unknown>>> {
  const columnSql = columns.map((column) => quoteD1Identifier(column.name)).join(", ");
  const sql = columnSql
    ? `SELECT rowid, ${columnSql} FROM ${quoteD1Identifier(tableName)} ORDER BY rowid LIMIT 50`
    : `SELECT rowid FROM ${quoteD1Identifier(tableName)} ORDER BY rowid LIMIT 50`;
  const body = await cloudflare<{ result?: { results?: Record<string, unknown>[] }[] }>(
    env,
    `/accounts/${env.CF_ACCOUNT_ID}/d1/database/${databaseId}/query`,
    {
      method: "POST",
      body: JSON.stringify({ sql }),
    },
  );
  return body.result?.[0]?.results ?? [];
}

async function cloudflareWithToken<T>(token: string, path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error("cloudflare_request_failed");
  return response.json() as Promise<T>;
}

async function cloudflare<T>(env: Env, path: string, init?: RequestInit): Promise<T> {
  if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID) throw new Error("cloudflare_not_configured");
  const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${env.CF_API_TOKEN}`,
      "content-type": "application/json",
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error("cloudflare_request_failed");
  return response.json() as Promise<T>;
}
