import { readDatabaseView, tableRowCounts, type DatabaseFilter, type DatabaseFilterOp, type DatabaseQuery } from "../d1.ts";

type Cell = string | number | null;

export type D1ReportOutcome =
  | { ok: true; result: { columns: string[]; rows: Cell[][]; truncated: boolean; elapsed_ms: number; total?: number } }
  | { ok: false; message: string; unauthorized?: true };

const PAGE_SIZES = [25, 50, 100];
const MAX_FILTERS = 3;
const FILTER_OPS = ["contains", "equals", "not_equals", "starts_with", "ends_with", "gt", "lt", "gte", "lte"];
const CELL_MAX_BYTES = 1024;
const BODY_MAX_BYTES = 200_000;

const encoder = new TextEncoder();

type Parsed = { ok: true; table: string; query: DatabaseQuery } | { ok: false; message: string };

export async function runD1Report(input: {
  token: string;
  cfAccountId: string;
  database: { id: string; name: string };
  args: Record<string, unknown>;
}): Promise<D1ReportOutcome> {
  const started = Date.now();
  const { args } = input;
  try {
    if (args.report === "tables") {
      const counts = await tableRowCounts(input.token, input.cfAccountId, input.database.id);
      return finish(["table", "rows"], counts.map((entry) => [entry.table, entry.rows]), false, started);
    }
    if (args.report !== "rows") return { ok: false, message: "report must be tables or rows" };
    const parsed = parseRows(args);
    if (!parsed.ok) return parsed;
    const view = await readDatabaseView(
      input.token,
      input.cfAccountId,
      { ...input.database, script: "" },
      parsed.table,
      parsed.query,
    );
    const columns = view.fields.map((field) => field.name);
    if (parsed.query.sort && !columns.includes(parsed.query.sort.field)) return { ok: false, message: "sort field is not a column" };
    if ((parsed.query.filters ?? []).some((filter) => !columns.includes(filter.field))) return { ok: false, message: "filter field is not a column" };
    const clamped = view.page !== (parsed.query.page ?? 1);
    return finish(columns, view.rows.map((row) => row.cells), clamped, started, view.total);
  } catch (error) {
    const unauthorized = (error as { status?: unknown } | null)?.status === 401;
    return unauthorized ? { ok: false, message: failureMessage(error), unauthorized: true } : { ok: false, message: failureMessage(error) };
  }
}

function parseRows(args: Record<string, unknown>): Parsed {
  if (typeof args.table !== "string" || !args.table) return { ok: false, message: "table is required" };
  const query: DatabaseQuery = {};
  if (args.page !== undefined) {
    if (typeof args.page !== "number" || !Number.isInteger(args.page) || args.page < 1) return { ok: false, message: "page must be a positive integer" };
    query.page = args.page;
  }
  if (args.page_size !== undefined) {
    if (typeof args.page_size !== "number" || !PAGE_SIZES.includes(args.page_size)) return { ok: false, message: "page_size must be 25, 50 or 100" };
    query.pageSize = args.page_size;
  }
  if (args.sort !== undefined) {
    const sort = plain(args.sort);
    const dir = sort?.dir === undefined ? "asc" : sort.dir;
    if (!sort || typeof sort.field !== "string" || !sort.field || (dir !== "asc" && dir !== "desc")) {
      return { ok: false, message: "sort must be { field, dir: asc or desc }" };
    }
    query.sort = { field: sort.field, dir };
  }
  if (args.filters !== undefined) {
    if (!Array.isArray(args.filters)) return { ok: false, message: "filters must be a list" };
    if (args.filters.length > MAX_FILTERS) return { ok: false, message: "at most 3 filters" };
    const filters: DatabaseFilter[] = [];
    for (const item of args.filters) {
      const filter = plain(item);
      if (!filter || typeof filter.field !== "string" || !filter.field) return { ok: false, message: "filter needs a field" };
      if (typeof filter.op !== "string" || !FILTER_OPS.includes(filter.op)) return { ok: false, message: `filter op must be one of ${FILTER_OPS.join(", ")}` };
      if (typeof filter.value !== "string" || !filter.value.trim()) return { ok: false, message: "filter needs a value" };
      filters.push({ field: filter.field, op: filter.op as DatabaseFilterOp, value: filter.value });
    }
    if (filters.length > 0) query.filters = filters;
  }
  return { ok: true, table: args.table, query };
}

function plain(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/**
 * The 200 KB cap is measured on our normalized payload, not on the raw Cloudflare response:
 * the UTF-8 byte length of JSON.stringify({ columns, rows, truncated, elapsed_ms, total }).
 * Trailing rows are dropped until it fits (BODY_MAX_BYTES = 200,000 bytes, a safe 200 KB).
 */
function finish(columns: string[], rawRows: Cell[][], clamped: boolean, started: number, total?: number): D1ReportOutcome {
  let truncated = clamped;
  const rows = rawRows.map((row) => row.map((value) => {
    if (typeof value !== "string") return value;
    const cut = cutBytes(value, CELL_MAX_BYTES);
    if (cut !== value) truncated = true;
    return cut;
  }));
  // Worst-case envelope: truncated true and a 13-digit elapsed_ms stand in for the final values.
  const envelope: Record<string, unknown> = { columns, rows: [], truncated: true, elapsed_ms: 9_999_999_999_999 };
  if (total !== undefined) envelope.total = total;
  let size = encoder.encode(JSON.stringify(envelope)).length;
  const kept: Cell[][] = [];
  for (const row of rows) {
    const rowSize = encoder.encode(JSON.stringify(row)).length + 1;
    if (size + rowSize > BODY_MAX_BYTES) {
      truncated = true;
      break;
    }
    size += rowSize;
    kept.push(row);
  }
  const result: { columns: string[]; rows: Cell[][]; truncated: boolean; elapsed_ms: number; total?: number } = {
    columns,
    rows: kept,
    truncated,
    elapsed_ms: Date.now() - started,
  };
  if (total !== undefined) result.total = total;
  return { ok: true, result };
}

function cutBytes(value: string, max: number): string {
  if (value.length * 3 <= max) return value;
  let bytes = 0;
  let end = 0;
  for (const char of value) {
    const width = encoder.encode(char).length;
    if (bytes + width > max) return value.slice(0, end);
    bytes += width;
    end += char.length;
  }
  return value;
}

function failureMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  const status = (error as { status?: unknown } | null)?.status;
  if (message === "table_not_found") return "table not found";
  if (message === "d1_unauthorized" || status === 401 || status === 403) return "Cloudflare refused the request";
  const name = (error as { name?: unknown } | null)?.name;
  if (name === "TimeoutError" || name === "AbortError") return "Cloudflare timed out";
  if (error instanceof TypeError) return "Cloudflare unavailable, retry";
  return "Cloudflare request failed";
}
