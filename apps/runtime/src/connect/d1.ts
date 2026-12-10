type Column = { name: string; type: string };
type FieldType = "text" | "number" | "date";

const FILTER_OPS = ["contains", "equals", "not_equals", "starts_with", "ends_with", "gt", "lt", "gte", "lte"] as const;
export type DatabaseFilterOp = (typeof FILTER_OPS)[number];

export type DatabaseFilter = { field: string; op: DatabaseFilterOp; value: string };

export type DatabaseQuery = {
  page?: number;
  pageSize?: number;
  sort?: { field: string; dir: "asc" | "desc" };
  q?: string;
  filters?: DatabaseFilter[];
};

export type DatabaseField = { name: string; type: FieldType; json: boolean };

export type DatabaseView = {
  database: { id: string; name: string; script: string };
  tables: string[];
  table: string | null;
  fields: DatabaseField[];
  rows: { rowid: number; cells: (string | number | null)[] }[];
  total: number;
  page: number;
  pageSize: number;
};

export type CellWrite = { ok: true; value: string | null } | { ok: false; error: string };

export type WriteUpdate = { rowid: number; cells: Record<string, unknown> };

export type WriteStatement = { sql: string; params: string[] };

const PAGE_SIZES = [25, 50, 100] as const;

export function databaseQuery(body: Record<string, unknown>): DatabaseQuery {
  const sort = record(body.sort);
  const dir = sort?.dir === "desc" ? "desc" : sort?.dir === "asc" ? "asc" : undefined;
  return {
    page: finite(body.page),
    pageSize: finite(body.pageSize),
    sort: sort && typeof sort.field === "string" && dir ? { field: sort.field, dir } : undefined,
    q: typeof body.q === "string" ? body.q.slice(0, 200) : undefined,
    filters: filtersOf(body),
  };
}

function filtersOf(body: Record<string, unknown>): DatabaseFilter[] | undefined {
  const listed = Array.isArray(body.filters) ? body.filters : [];
  const single = record(body.filter);
  const filters: DatabaseFilter[] = [];
  for (const item of [...listed, ...(single ? [single] : [])].slice(0, 3)) {
    const row = record(item);
    const op = filterOp(row?.op);
    if (!row || typeof row.field !== "string" || !op || typeof row.value !== "string" || !row.value.trim()) continue;
    filters.push({ field: row.field, op, value: row.value.slice(0, 200) });
  }
  return filters.length > 0 ? filters : undefined;
}

function filterOp(value: unknown): DatabaseFilterOp | undefined {
  return typeof value === "string" && (FILTER_OPS as readonly string[]).includes(value) ? value as DatabaseFilterOp : undefined;
}

export async function readDatabaseView(
  token: string,
  accountId: string,
  database: { id: string; name: string; script: string },
  requested?: string,
  query: DatabaseQuery = {},
): Promise<DatabaseView> {
  const tables = await tableNames(token, accountId, database.id);
  const table = requested ? (tables.includes(requested) ? requested : null) : (tables[0] ?? null);
  if (requested && !table) throw new Error("table_not_found");
  const pageSize = PAGE_SIZES.includes(query.pageSize as (typeof PAGE_SIZES)[number]) ? query.pageSize! : 50;
  if (!table) return { database, tables, table, fields: [], rows: [], total: 0, page: 1, pageSize };
  const columns = (await columnsOf(token, accountId, database.id, table)).filter((column) => !isBlob(column.type));
  const fields = columns.map((column) => ({ name: column.name, type: fieldType(column.type), json: isJsonColumn(column.type) }));
  const where = whereSql(columns, query);
  const total = countOf((await queryRows(token, accountId, database.id, `SELECT COUNT(*) AS total FROM ${quote(table)}${where}`))[0]);
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(1, Math.floor(query.page ?? 1)), pages);
  const sort = sortSql(columns, query.sort);
  const rawRows = await queryRows(token, accountId, database.id, rowsSql(table, columns, where, sort, pageSize, (page - 1) * pageSize));
  return {
    database,
    tables,
    table,
    fields,
    rows: rawRows.map((raw) => ({
      rowid: Number(raw._fp_rowid),
      cells: columns.map((column) => cell(raw[column.name])),
    })),
    total,
    page,
    pageSize,
  };
}

async function tableNames(token: string, accountId: string, databaseId: string): Promise<string[]> {
  const rows = await query(token, accountId, databaseId, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name");
  return rows.map((row) => row.name).filter((name): name is string => typeof name === "string");
}

export async function tableRowCounts(token: string, accountId: string, databaseId: string): Promise<{ table: string; rows: number }[]> {
  const tables = await tableNames(token, accountId, databaseId);
  if (tables.length === 0) return [];
  const sql = tables.map((table) => `SELECT ${literal(table)} AS name, COUNT(*) AS total FROM ${quote(table)}`).join(" UNION ALL ");
  const counts = new Map((await query(token, accountId, databaseId, sql)).map((row) => [row.name, countOf(row)]));
  return tables.map((table) => ({ table, rows: counts.get(table) ?? 0 }));
}

export async function countTables(token: string, accountId: string, databaseId: string): Promise<number> {
  const rows = await query(
    token,
    accountId,
    databaseId,
    "SELECT COUNT(*) AS total FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'd1_%'",
  );
  const total = rows[0]?.total;
  if (typeof total === "number") return total;
  if (typeof total === "string" && total.trim()) return Number(total);
  return 0;
}

async function columnsOf(token: string, accountId: string, databaseId: string, table: string): Promise<Column[]> {
  const rows = await query(token, accountId, databaseId, `PRAGMA table_info(${quote(table)})`);
  return rows
    .filter((row): row is { name: string; type?: string } => typeof row.name === "string")
    .map((row) => ({ name: row.name, type: typeof row.type === "string" ? row.type : "" }));
}

function rowsSql(table: string, columns: Column[], where: string, sort: string, pageSize: number, offset: number): string {
  const listed = columns.map((column) => quote(column.name)).join(", ");
  const projection = listed ? `rowid AS "_fp_rowid", ${listed}` : `rowid AS "_fp_rowid"`;
  return `SELECT ${projection} FROM ${quote(table)}${where} ORDER BY ${sort} LIMIT ${pageSize} OFFSET ${offset}`;
}

function whereSql(columns: Column[], query: DatabaseQuery): string {
  const parts: string[] = [];
  const q = query.q?.trim();
  if (q && columns.length > 0) {
    const pattern = likePattern(q);
    parts.push(`(${columns.map((column) => `CAST(${quote(column.name)} AS TEXT) LIKE ${pattern} ${likeEscape}`).join(" OR ")})`);
  }
  for (const filter of query.filters ?? []) {
    if (!columns.some((column) => column.name === filter.field)) continue;
    const clause = filterSql(filter);
    if (clause) parts.push(clause);
  }
  return parts.length > 0 ? ` WHERE ${parts.join(" AND ")}` : "";
}

function filterSql(filter: DatabaseFilter): string {
  const column = quote(filter.field);
  const text = `CAST(${column} AS TEXT)`;
  const value = filter.value;
  if (!value.trim()) return "";
  if (filter.op === "contains" || filter.op === "starts_with" || filter.op === "ends_with") {
    const edge = filter.op === "starts_with" ? "start" : filter.op === "ends_with" ? "end" : "both";
    return `${text} LIKE ${likePattern(value, edge)} ${likeEscape}`;
  }
  if (filter.op === "equals") return `${text} = ${literal(value)}`;
  if (filter.op === "not_equals") return `(${text} != ${literal(value)} OR ${column} IS NULL)`;
  const symbol = { gt: ">", lt: "<", gte: ">=", lte: "<=" }[filter.op];
  return compareSql(column, symbol, value);
}

function compareSql(column: string, symbol: string, value: string): string {
  const numeric = numberLiteral(value);
  if (!numeric) return `CAST(${column} AS TEXT) ${symbol} ${literal(value)}`;
  return `(CASE WHEN typeof(${column}) IN ('integer', 'real') THEN ${column} ${symbol} ${numeric} ELSE CAST(${column} AS TEXT) ${symbol} ${literal(value)} END)`;
}

function numberLiteral(value: string): string | null {
  const trimmed = value.trim();
  if (!/^-?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? String(parsed) : null;
}

function sortSql(columns: Column[], sort: DatabaseQuery["sort"]): string {
  if (!sort || !columns.some((column) => column.name === sort.field)) return "rowid ASC";
  return `${quote(sort.field)} ${sort.dir === "desc" ? "DESC" : "ASC"}, rowid ASC`;
}

function countOf(raw: Record<string, unknown> | undefined): number {
  const value = Number(raw?.total);
  return Number.isFinite(value) ? value : 0;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function literal(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

const likeEscape = "ESCAPE '\\'";

function likePattern(value: string, edge: "both" | "start" | "end" = "both"): string {
  const escaped = value.replaceAll("'", "''").replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
  if (edge === "start") return `'${escaped}%'`;
  if (edge === "end") return `'%${escaped}'`;
  return `'%${escaped}%'`;
}

async function queryRows(token: string, accountId: string, databaseId: string, sql: string): Promise<Record<string, unknown>[]> {
  return query(token, accountId, databaseId, sql);
}

/** The row cap the MCP `database.query` tool enforces, whatever the statement's own LIMIT says. */
export const MAX_QUERY_ROWS = 100;

/**
 * The MCP `database.query` tool: one read-only `SELECT`, at most MAX_QUERY_ROWS rows. The statement is wrapped in a
 * subquery so an unbounded result cannot come back, and anything that is not a single SELECT is refused before it
 * reaches Cloudflare — this tool must never be a way to write to the user's database.
 */
export async function readQuery(
  token: string,
  accountId: string,
  databaseId: string,
  sql: string,
  maxRows = MAX_QUERY_ROWS,
): Promise<{ rows: Record<string, unknown>[]; limit: number }> {
  const statement = sql.trim().replace(/;$/, "").trim();
  if (!/^select\b/i.test(statement) || statement.includes(";")) throw new Error("not_select");
  const rows = await query(token, accountId, databaseId, `SELECT * FROM (${statement}) LIMIT ${maxRows}`);
  return { rows: rows.slice(0, maxRows), limit: maxRows };
}

type D1Body = {
  errors?: { code?: number; message?: string }[];
  result?: { results?: Record<string, unknown>[]; success?: boolean }[];
  success?: boolean;
} | null;

async function postQuery(token: string, accountId: string, databaseId: string, payload: unknown, denied: string): Promise<D1Body> {
  if (databaseId.includes("/") || databaseId.includes("?")) throw new Error("invalid_input");
  const path = `/client/v4/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(databaseId)}/query`;
  // A Worker subrequest to api.cloudflare.com is rewritten onto this Worker's account and D1 rejects it with 7403.
  // The trailing dot is the same host, but it misses that rewrite, so the bearer token is used as sent.
  const response = await fetch(`https://api.cloudflare.com.${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  });
  const body = (await response.json().catch(() => null)) as D1Body;
  if (!response.ok || body?.success === false) {
    const errorCode = body?.errors?.[0]?.code;
    // Status and code only: D1 error text can echo SQL fragments or cell values from the customer's database.
    console.error("d1_query_failed", response.status, errorCode ?? "");
    if (response.status === 403 || errorCode === 7403) throw new Error(denied);
    throw Object.assign(new Error("cloudflare_request_failed"), { status: response.status });
  }
  return body;
}

async function query(token: string, accountId: string, databaseId: string, sql: string): Promise<Record<string, unknown>[]> {
  const body = await postQuery(token, accountId, databaseId, { sql }, "d1_unauthorized");
  return body?.result?.[0]?.results ?? [];
}

async function queryBatch(token: string, accountId: string, databaseId: string, statements: WriteStatement[]): Promise<void> {
  const body = await postQuery(token, accountId, databaseId, { batch: statements }, "d1_write_unauthorized");
  const results = body?.result ?? [];
  if (results.length !== statements.length || results.some((item) => item?.success === false)) {
    throw new Error("cloudflare_request_failed");
  }
}

function quote(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function isBlob(type: string): boolean {
  return type.toUpperCase().includes("BLOB");
}

function fieldType(type: string): FieldType {
  const declared = type.toUpperCase();
  if (isJsonColumn(type)) return "text";
  if (declared.includes("DATE") || declared.includes("TIME")) return "date";
  if (declared.includes("INT") || declared.includes("REAL") || declared.includes("FLOA") || declared.includes("DOUB") || declared.includes("NUM") || declared.includes("BOOL")) return "number";
  return "text";
}

export function isJsonColumn(type: string): boolean {
  return type.toUpperCase().includes("JSON");
}

const MAX_WRITES = 100;
const MAX_CELLS = 50;
const MAX_CELL = 100_000;
const numberPattern = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

export function parseCellWrite(column: { type: string }, raw: unknown): CellWrite {
  const json = isJsonColumn(column.type);
  const type = fieldType(column.type);
  if (raw === null) {
    if (type === "text" && !json) return { ok: false, error: "wrong type" };
    return { ok: true, value: null };
  }
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return { ok: false, error: "wrong type" };
    raw = String(raw);
  }
  if (typeof raw !== "string" || raw.length > MAX_CELL) return { ok: false, error: "wrong type" };
  if (json) {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: true, value: null };
    try {
      JSON.parse(trimmed);
    } catch {
      return { ok: false, error: "invalid json" };
    }
    return { ok: true, value: trimmed };
  }
  if (type === "number") {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: true, value: null };
    if (!numberPattern.test(trimmed) || !Number.isFinite(Number(trimmed))) return { ok: false, error: "wrong type" };
    return { ok: true, value: trimmed };
  }
  if (type === "date") {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: true, value: null };
    if (!Number.isFinite(Date.parse(trimmed))) return { ok: false, error: "invalid date" };
    return { ok: true, value: trimmed };
  }
  return { ok: true, value: raw };
}

export function databaseWrites(body: Record<string, unknown>): { table: string; updates: WriteUpdate[]; deletes: number[] } {
  const table = typeof body.table === "string" ? body.table : "";
  if (!table) throw new Error("invalid_input");
  const updates = writeUpdates(body.updates);
  const deletes = writeDeletes(body.deletes);
  if (updates.length + deletes.length === 0 || updates.length + deletes.length > MAX_WRITES) throw new Error("invalid_input");
  return { table, updates, deletes };
}

function writeUpdates(value: unknown): WriteUpdate[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("invalid_input");
  const seen = new Set<number>();
  return value.map((item) => {
    const row = record(item);
    const rowid = rowidOf(row?.rowid);
    const cells = record(row?.cells);
    if (!cells || seen.has(rowid)) throw new Error("invalid_input");
    const names = Object.keys(cells);
    if (names.length === 0 || names.length > MAX_CELLS) throw new Error("invalid_input");
    seen.add(rowid);
    return { rowid, cells };
  });
}

function writeDeletes(value: unknown): number[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("invalid_input");
  return [...new Set(value.map((item) => rowidOf(item)))];
}

function rowidOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new Error("invalid_input");
  return value;
}

export function buildWriteBatch(table: string, columns: Column[], updates: WriteUpdate[], deletes: number[]): WriteStatement[] {
  if (!table || updates.length + deletes.length === 0 || updates.length + deletes.length > MAX_WRITES) throw new Error("invalid_input");
  const known = new Map(columns.filter((column) => !isBlob(column.type)).map((column) => [column.name, column]));
  const statements: WriteStatement[] = [];
  for (const update of updates) {
    const names = Object.keys(update.cells);
    if (names.length === 0 || names.length > MAX_CELLS) throw new Error("invalid_input");
    const sets: string[] = [];
    const params: string[] = [];
    for (const name of names) {
      const column = known.get(name);
      if (!column) throw new Error("invalid_input");
      const parsed = parseCellWrite(column, update.cells[name]);
      if (!parsed.ok) throw new Error("invalid_value");
      if (parsed.value === null) sets.push(`${quote(name)} = NULL`);
      else {
        sets.push(`${quote(name)} = ?`);
        params.push(parsed.value);
      }
    }
    params.push(String(update.rowid));
    statements.push({ sql: `UPDATE ${quote(table)} SET ${sets.join(", ")} WHERE rowid = ?`, params });
  }
  for (const rowid of deletes) {
    statements.push({ sql: `DELETE FROM ${quote(table)} WHERE rowid = ?`, params: [String(rowid)] });
  }
  return statements;
}

export async function writeDatabase(
  token: string,
  accountId: string,
  databaseId: string,
  table: string,
  updates: WriteUpdate[],
  deletes: number[],
): Promise<void> {
  const tables = await tableNames(token, accountId, databaseId);
  if (!tables.includes(table)) throw new Error("table_not_found");
  const columns = await columnsOf(token, accountId, databaseId, table);
  await queryBatch(token, accountId, databaseId, buildWriteBatch(table, columns, updates, deletes));
}

function cell(value: unknown): string | number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" || typeof value === "string") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  return null;
}
