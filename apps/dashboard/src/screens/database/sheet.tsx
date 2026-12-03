import {
  CalendarBlankIcon,
  CaretDownIcon,
  CaretLeftIcon,
  CaretRightIcon,
  CaretUpDownIcon,
  CaretUpIcon,
  HashIcon,
  MagnifyingGlassIcon,
  MinusIcon,
  PlusIcon,
  TextAaIcon,
  XIcon,
  type Icon,
} from "@phosphor-icons/react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { DatabaseFilter, DatabaseFilterOp, DatabaseQuery, DatabaseUpdate } from "../../connect-api.ts";

type Field = { name: string; type: "text" | "number" | "date"; json?: boolean };
type Row = { rowid: number; cells: (string | number | null)[] };
type MenuId = "size";
type Drafts = Record<number, Record<string, string>>;
type Editing = { rowid: number; field: string };

const fieldIcon: Record<Field["type"], Icon> = {
  text: TextAaIcon,
  number: HashIcon,
  date: CalendarBlankIcon,
};

const conditions: { op: DatabaseFilterOp; label: string }[] = [
  { op: "contains", label: "contains" },
  { op: "equals", label: "equals" },
  { op: "not_equals", label: "not equals" },
  { op: "starts_with", label: "starts with" },
  { op: "ends_with", label: "ends with" },
  { op: "lt", label: "<" },
  { op: "gt", label: ">" },
  { op: "lte", label: "<=" },
  { op: "gte", label: ">=" },
];

const controlClass = "h-[34px] bg-hyper-canvas px-2.5 text-[13px] text-hyper-ink outline outline-1 -outline-offset-[0.5px] outline-hyper-ring focus:outline-hyper-primary";

function SelectControl({ label, value, className = "", onChange, children }: { label: string; value: string; className?: string; onChange: (value: string) => void; children: ReactNode }) {
  return (
    <span className={`relative ${className}`}>
      <select aria-label={label} value={value} onChange={(event) => onChange(event.target.value)} className={`${controlClass} w-full appearance-none pr-8`}>
        {children}
      </select>
      <CaretDownIcon className="pointer-events-none absolute top-1/2 right-2.5 size-3.5 -translate-y-1/2 text-kumo-subtle" aria-hidden />
    </span>
  );
}
const columnWidth = 220;

export function DatabaseSheet({
  label,
  tables,
  table,
  fields,
  rows,
  total,
  page,
  pageSize,
  query,
  loading,
  error,
  onQuery,
  onCommit,
  onDelete,
}: {
  label: string;
  tables: string[];
  table: string | null;
  fields: Field[];
  rows: Row[];
  total: number;
  page: number;
  pageSize: number;
  query: DatabaseQuery;
  loading: boolean;
  error: string;
  onQuery: (query: DatabaseQuery) => void;
  onCommit: (updates: DatabaseUpdate[]) => Promise<void>;
  onDelete: (rowids: number[]) => Promise<void>;
}) {
  const [menu, setMenu] = useState<MenuId | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [drafts, setDrafts] = useState<Drafts>({});
  const [selectedRows, setSelectedRows] = useState<number[]>([]);
  const [anchor, setAnchor] = useState<number | null>(null);
  const [deleteArmed, setDeleteArmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState("");
  const [currentDraft, setCurrentDraft] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [viewSort, setViewSort] = useState<{ field: string; dir: "asc" | "desc" } | null>(null);
  const [notice, setNotice] = useState("");
  const [searchTable, setSearchTable] = useState(table);
  const start = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const end = Math.min(page * pageSize, total);
  const pageNeedle = currentDraft.trim().toLowerCase();
  const ordered = viewSort ? [...rows].sort((a, b) => compareRows(a, b, viewSort, fields)) : rows;
  const shown = pageNeedle
    ? ordered.filter((row) => fields.some((field) => String(drafts[row.rowid]?.[field.name] ?? cellOf(row, fields, field.name) ?? "").toLowerCase().includes(pageNeedle)))
    : ordered;

  if (searchTable !== table) {
    setSearchTable(table);
    setCurrentDraft("");
    setAdvancedOpen(false);
    setViewSort(null);
    setEditing(null);
    setDrafts({});
    setSelectedRows([]);
    setAnchor(null);
    setDeleteArmed(false);
    setActionError("");
    setNotice("");
  }

  const pending = pendingCells(fields, drafts);
  const invalid = pending.find((item) => item.issue);
  const status = actionError || (invalid ? `${invalid.field}: ${invalid.issue}` : "");

  function selectRow(rowid: number, shift: boolean) {
    setDeleteArmed(false);
    setSelectedRows((current) => {
      if (shift && anchor != null) {
        const ids = shown.map((row) => row.rowid);
        const from = ids.indexOf(anchor);
        const to = ids.indexOf(rowid);
        if (from >= 0 && to >= 0) {
          const [startAt, endAt] = from < to ? [from, to] : [to, from];
          return ids.slice(startAt, endAt + 1);
        }
      }
      return current.includes(rowid) ? current.filter((id) => id !== rowid) : [...current, rowid];
    });
    setAnchor(rowid);
  }

  function editCell(rowid: number, field: string, original: string | number | null, next: string) {
    setDeleteArmed(false);
    setActionError("");
    const column = fields.find((item) => item.name === field);
    setDrafts((current) => {
      const row = { ...(current[rowid] ?? {}) };
      if (!column || sameAsOriginal(column, next, original)) delete row[field];
      else row[field] = next;
      const nextDrafts = { ...current };
      if (Object.keys(row).length === 0) delete nextDrafts[rowid];
      else nextDrafts[rowid] = row;
      return nextDrafts;
    });
  }

  async function applyEdits() {
    if (invalid || pending.length === 0 || saving) return;
    setSaving(true);
    setActionError("");
    const sent = groupUpdates(pending);
    const snapshot = drafts;
    try {
      await onCommit(sent);
      setDrafts((current) => {
        const next = { ...current };
        for (const update of sent) {
          const row = { ...(next[update.rowid] ?? {}) };
          for (const name of Object.keys(update.cells)) {
            if (current[update.rowid]?.[name] === snapshot[update.rowid]?.[name]) delete row[name];
          }
          if (Object.keys(row).length === 0) delete next[update.rowid];
          else next[update.rowid] = row;
        }
        return next;
      });
      setEditing(null);
    } catch (reason: unknown) {
      setActionError(reason instanceof Error ? reason.message : "Update failed.");
    } finally {
      setSaving(false);
    }
  }

  async function deleteRows() {
    if (selectedRows.length === 0 || saving) return;
    if (!deleteArmed) {
      setDeleteArmed(true);
      return;
    }
    setSaving(true);
    setActionError("");
    const ids = selectedRows;
    try {
      await onDelete(ids);
      setDrafts((current) => {
        const next = { ...current };
        for (const id of ids) delete next[id];
        return next;
      });
      setSelectedRows([]);
      setAnchor(null);
      setDeleteArmed(false);
      if (editing && ids.includes(editing.rowid)) setEditing(null);
    } catch (reason: unknown) {
      setActionError(reason instanceof Error ? reason.message : "Delete failed.");
      setDeleteArmed(false);
    } finally {
      setSaving(false);
    }
  }

  function toggle(id: MenuId) {
    setMenu((current) => (current === id ? null : id));
  }

  function sortBy(field: string) {
    setViewSort((current) => {
      if (current?.field !== field) return { field, dir: "asc" };
      if (current.dir === "asc") return { field, dir: "desc" };
      return null;
    });
  }

  function clearFilter() {
    onQuery({ ...query, q: undefined, filters: undefined, page: 1 });
  }

  function removeFilter(index: number) {
    const filters = query.filters?.filter((_, item) => item !== index);
    onQuery({ ...query, q: undefined, filters: filters?.length ? filters : undefined, page: 1 });
  }

  function submitAdvanced(filters: DatabaseFilter[]) {
    setCurrentDraft("");
    setAdvancedOpen(false);
    onQuery({ ...query, q: undefined, filters, page: 1 });
  }

  function exportView(format: "csv" | "json") {
    setMenu(null);
    if (!table || fields.length === 0) {
      setNotice("Nothing to export.");
      return;
    }
    const body = format === "csv" ? toCsv(fields, shown, drafts) : toJson(fields, shown, drafts);
    downloadText(exportFilename(table, format), format === "csv" ? "text/csv;charset=utf-8" : "application/json;charset=utf-8", body);
    const count = shown.length.toLocaleString();
    setNotice(`Exported ${count} ${shown.length === 1 ? "row" : "rows"}.`);
  }

  const tableWidth = fields.length === 0 ? "100%" : 88 + fields.length * columnWidth;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-kumo-base text-kumo-default">
      <div className="relative z-40 flex h-12 shrink-0 items-center justify-between gap-3 border-b border-kumo-line px-3">
        <SelectControl
          label="Table"
          value={table ?? ""}
          className="w-48"
          onChange={(value) => {
            if (!value || value === table) return;
            onQuery({ page: 1, pageSize: query.pageSize ?? 50, table: value });
          }}
        >
          {table ? null : <option value="" disabled hidden>{tables.length === 0 ? "No tables" : label || "Database"}</option>}
          {tables.map((name) => <option key={name} value={name}>{name}</option>)}
        </SelectControl>
        <SelectControl label="Options" value="" className="w-32" onChange={(value) => { if (value === "csv" || value === "json") exportView(value); }}>
          <option value="" disabled hidden>Options</option>
          <option value="csv">Export CSV</option>
          <option value="json">Export JSON</option>
        </SelectControl>
      </div>

      <div className="relative z-30 flex min-h-12 shrink-0 flex-wrap items-center gap-2 border-b border-kumo-line px-2 py-1">
        <label className="relative">
          <MagnifyingGlassIcon className="pointer-events-none absolute top-2 left-2 size-4 text-kumo-subtle" />
          <input
            value={currentDraft}
            onChange={(event) => setCurrentDraft(event.target.value)}
            placeholder="Search"
            aria-label="Search text on this page"
            className={`${controlClass} w-44 pl-7`}
          />
        </label>
        <button type="button" className={`h-8 rounded-md border px-3 text-sm hover:bg-kumo-fill ${advancedOpen ? "border-kumo-brand bg-kumo-brand/15 text-kumo-brand" : "border-kumo-line bg-kumo-control"}`} onClick={() => setAdvancedOpen(true)}>
          Advanced
        </button>
        {query.filters?.length ? (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5" aria-label="Active filters">
            {query.filters.map((filter, index) => (
              <span key={`${filter.field}-${filter.op}-${index}`} className="contents">
                {index > 0 ? <span className="text-[10px] font-semibold tracking-wide text-kumo-subtle uppercase">and</span> : null}
                <span className="inline-flex h-8 max-w-full items-center gap-1.5 rounded-md border border-kumo-line bg-kumo-base pr-1 pl-2 text-sm">
                  <span className="truncate font-medium leading-none">{filter.field}</span>
                  <span className="inline-flex h-4 shrink-0 translate-y-px items-center text-[10px] font-semibold leading-none tracking-wide text-kumo-subtle uppercase">{opLabel(filter.op)}</span>
                  <span className="inline-flex h-5 max-w-40 items-center truncate rounded bg-kumo-fill px-1.5 font-medium leading-none">{filter.value}</span>
                  <button type="button" aria-label={`Remove ${filter.field} filter`} title="Remove condition" className="inline-flex size-6 shrink-0 items-center justify-center rounded hover:bg-kumo-fill" onClick={() => removeFilter(index)}>
                    <XIcon className="size-3.5" />
                  </button>
                </span>
              </span>
            ))}
            {query.filters.length > 1 ? (
              <button type="button" className="h-8 px-2 text-sm text-kumo-subtle hover:text-kumo-default" onClick={clearFilter}>Clear all</button>
            ) : null}
          </div>
        ) : null}
        {pending.length > 0 || (selectedRows.length > 0 && !editing) ? (
          <div className="ml-auto flex min-w-0 items-center gap-2">
            {status ? <p className="max-w-72 truncate text-sm text-kumo-danger" title={status} role="status">{status}</p> : null}
            {pending.length > 0 ? (
              <>
                <button type="button" className="h-8 rounded-md px-2 text-sm hover:bg-kumo-fill disabled:opacity-40" disabled={saving} onClick={() => { setDrafts({}); setEditing(null); setActionError(""); setDeleteArmed(false); }}>Reset</button>
                <button type="button" className="h-[34px] bg-hyper-primary px-3 text-[13px] font-medium text-hyper-on-primary disabled:opacity-40" disabled={Boolean(invalid) || saving} onClick={() => void applyEdits()}>Apply</button>
              </>
            ) : (
              <button type="button" className="h-[34px] bg-hyper-danger px-3 text-[13px] font-medium text-hyper-on-primary disabled:opacity-40" disabled={saving} onClick={() => void deleteRows()}>
                {deleteArmed ? `Confirm delete (${selectedRows.length})` : `Delete (${selectedRows.length})`}
              </button>
            )}
          </div>
        ) : null}
      </div>

      {error ? <p className="shrink-0 border-b border-kumo-line px-4 py-2 text-sm text-kumo-danger">{error}</p> : null}
      {notice ? <p className="shrink-0 border-b border-kumo-line px-4 py-2 text-sm text-kumo-subtle" role="status">{notice}</p> : null}

      <div className={`min-h-0 min-w-0 flex-1 overflow-auto ${loading ? "opacity-70" : ""}`}>
        <table className="db-grid border-separate border-spacing-0 text-[13px]" style={{ width: tableWidth }}>
          <colgroup>
            <col style={{ width: 48 }} />
            {fields.map((field) => <col key={field.name} style={{ width: columnWidth }} />)}
            <col style={{ width: 40 }} />
          </colgroup>
          <thead className="sticky top-0 z-10">
            <tr>
              <th className="sticky top-0 left-0 z-20 bg-kumo-recessed text-center font-normal text-kumo-subtle">#</th>
              {fields.map((field) => {
                const TypeIcon = fieldIcon[field.type];
                const dir = viewSort?.field === field.name ? viewSort.dir : null;
                return (
                  <th key={field.name} className="bg-kumo-recessed font-medium">
                    <div className="flex h-9 items-center gap-1.5 px-2">
                      <TypeIcon className="size-3.5 shrink-0 text-kumo-subtle" />
                      <span className="truncate">{field.name}</span>
                      <button type="button" aria-label={dir === "asc" ? `Sort ${field.name} descending` : dir === "desc" ? `Clear sort on ${field.name}` : `Sort ${field.name} ascending`} title={dir === "asc" ? "Sort descending" : dir === "desc" ? "Clear sort" : "Sort ascending"} className={`ml-auto inline-flex size-6 shrink-0 items-center justify-center rounded hover:bg-kumo-fill ${dir ? "text-kumo-brand" : "text-kumo-subtle"}`} onClick={() => sortBy(field.name)}>
                        {dir === "desc" ? <CaretDownIcon className="size-3.5" /> : dir === "asc" ? <CaretUpIcon className="size-3.5" /> : <CaretUpDownIcon className="size-3.5" />}
                      </button>
                    </div>
                  </th>
                );
              })}
              <th className="bg-kumo-recessed">
                <span className="flex h-9 items-center justify-center text-kumo-inactive" title="Read only">
                  <PlusIcon className="size-3.5" />
                </span>
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 ? (
              <tr>
                <td className="sticky left-0 bg-kumo-base" />
                <td colSpan={Math.max(fields.length, 1)} className="bg-kumo-base px-3 text-kumo-subtle">
                  {loading ? "Loading..." : rows.length > 0 ? "No matching text on this page." : table ? "No rows in this table." : "No tables in this database."}
                </td>
              </tr>
            ) : shown.map((row, index) => {
              const rowSelected = selectedRows.includes(row.rowid);
              const rowTone = rowSelected ? "bg-kumo-tint" : "bg-kumo-base group-hover:bg-kumo-fill";
              return (
                <tr key={row.rowid} className={rowSelected ? "db-row-selected" : "group"}>
                  <td className={`sticky left-0 z-[2] h-9 p-0 text-center text-xs ${rowTone}`}>
                    <button type="button" aria-label={`Select row ${start + index}`} aria-pressed={rowSelected} className="h-9 w-full text-kumo-subtle" onClick={(event) => selectRow(row.rowid, event.shiftKey)}>
                      {start + index}
                    </button>
                  </td>
                  {fields.map((field) => {
                    const value = cellOf(row, fields, field.name);
                    const draft = drafts[row.rowid]?.[field.name];
                    const issue = draft === undefined ? "" : cellIssue(field, draft);
                    const dirty = draft !== undefined;
                    const active = editing?.rowid === row.rowid && editing.field === field.name;
                    const tone = dirty && !issue ? "bg-[#F97316]/25" : rowTone;
                    const text = draft ?? (value ?? "");
                    return (
                      <td
                        key={field.name}
                        className={`h-9 p-0 ${tone} ${issue ? "db-cell-invalid" : active ? "db-cell-active" : ""}`}
                        title={issue || undefined}
                        onClick={() => { setDeleteArmed(false); setEditing({ rowid: row.rowid, field: field.name }); }}
                      >
                        {active ? (
                          <CellEditor
                            label={field.name}
                            value={text}
                            issue={issue}
                            onChange={(next) => editCell(row.rowid, field.name, value, next)}
                            onClose={() => setEditing(null)}
                            onRevert={() => editCell(row.rowid, field.name, value, value == null ? "" : String(value))}
                          />
                        ) : (
                          <span className="db-cell-value h-9 px-2 leading-9">{text}</span>
                        )}
                      </td>
                    );
                  })}
                  <td className={rowTone} />
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="flex h-10 shrink-0 items-center justify-between gap-3 border-t border-kumo-line px-3 text-sm text-kumo-subtle">
        <span>
          {loading && rows.length === 0
            ? "Loading..."
            : pageNeedle
              ? `${shown.length.toLocaleString()} matching on this page · ${total.toLocaleString()} records`
              : `${total.toLocaleString()} records`}
        </span>
        <div className="flex items-center gap-1">
          <IconButton label="Previous page" disabled={page <= 1 || loading} onClick={() => onQuery({ ...query, page: page - 1 })}>
            <CaretLeftIcon className="size-4" />
          </IconButton>
          <span className="min-w-28 text-center tabular-nums">{start.toLocaleString()}–{end.toLocaleString()} of {total.toLocaleString()}</span>
          <IconButton label="Next page" disabled={end >= total || loading} onClick={() => onQuery({ ...query, page: page + 1 })}>
            <CaretRightIcon className="size-4" />
          </IconButton>
          <div className="relative ml-2">
            <Ghost pressed={menu === "size"} onClick={() => toggle("size")}>{pageSize} / page</Ghost>
            {menu === "size" ? (
              <Popover place="above" onClose={() => setMenu(null)} className="right-0 w-28">
                {([25, 50, 100] as const).map((size) => (
                  <MenuRow key={size} active={size === pageSize} onClick={() => { onQuery({ ...query, pageSize: size, page: 1 }); setMenu(null); }}>{size} / page</MenuRow>
                ))}
              </Popover>
            ) : null}
          </div>
        </div>
      </div>
      {advancedOpen ? (
        <AdvancedSearchModal
          fields={fields}
          filters={query.filters}
          onClose={() => setAdvancedOpen(false)}
          onSubmit={submitAdvanced}
        />
      ) : null}
    </div>
  );
}

type ConditionDraft = { id: string; field: string; op: DatabaseFilterOp; value: string };

function AdvancedSearchModal({
  fields,
  filters,
  onClose,
  onSubmit,
}: {
  fields: Field[];
  filters: DatabaseQuery["filters"];
  onClose: () => void;
  onSubmit: (filters: DatabaseFilter[]) => void;
}) {
  const titleId = useId();
  const [conditionsDraft, setConditionsDraft] = useState<ConditionDraft[]>(() => seedConditions(fields, filters));
  const [attempted, setAttempted] = useState(false);
  const errors = conditionsDraft.map((row) => conditionError(row, fields));

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  function update(id: string, patch: Partial<ConditionDraft>) {
    setConditionsDraft((current) => current.map((row) => row.id === id ? { ...row, ...patch } : row));
  }

  function addCondition() {
    setConditionsDraft((current) => current.length >= 3 ? current : [...current, blankCondition(fields)]);
  }

  function removeCondition(id: string) {
    setConditionsDraft((current) => current.filter((row) => row.id !== id));
  }

  return (
    <div className="fp-scrim z-50 flex items-center justify-center p-4">
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="fp-modal mt-0 w-full max-w-[448px]"
        onSubmit={(event) => {
          event.preventDefault();
          setAttempted(true);
          if (conditionsDraft.length === 0 || errors.some(Boolean)) return;
          onSubmit(conditionsDraft.map((row) => ({ field: row.field, op: row.op, value: row.value.trim() })));
        }}
      >
        <div className="flex items-start justify-between gap-3 px-5 pt-[18px]">
          <h2 id={titleId} className="text-base font-semibold text-hyper-ink">Advanced search</h2>
          <IconButton label="Close" onClick={onClose}>
            <XIcon className="size-4" />
          </IconButton>
        </div>
        <div className="flex flex-col gap-4 px-5 py-5">
          {conditionsDraft.map((row, index) => (
            <div key={row.id} className="flex flex-col gap-1">
              <div className="flex items-center gap-2">
                <SelectControl label={`Column ${index + 1}`} value={row.field} className="min-w-0 flex-1" onChange={(value) => update(row.id, { field: value })}>
                  {fields.length === 0 ? <option value="">No columns</option> : null}
                  {fields.map((item) => <option key={item.name} value={item.name}>{item.name}</option>)}
                </SelectControl>
                <SelectControl label={`Operator ${index + 1}`} value={row.op} className="w-32 shrink-0" onChange={(value) => update(row.id, { op: value as DatabaseFilterOp })}>
                  {conditions.map((item) => <option key={item.op} value={item.op}>{item.label}</option>)}
                </SelectControl>
                <input aria-label={`Value ${index + 1}`} value={row.value} onChange={(event) => update(row.id, { value: event.target.value })} className={`${controlClass} min-w-0 flex-1`} />
                <IconButton label="Add condition" disabled={conditionsDraft.length >= 3} onClick={addCondition}>
                  <PlusIcon className="size-4" />
                </IconButton>
                {index > 0 ? (
                  <IconButton label="Remove condition" onClick={() => removeCondition(row.id)}>
                    <MinusIcon className="size-4" />
                  </IconButton>
                ) : <span className="size-8 shrink-0" aria-hidden />}
              </div>
              {attempted && errors[index] ? <p className="text-xs text-kumo-danger">{errors[index]}</p> : null}
            </div>
          ))}
        </div>
        <div className="flex items-center justify-between gap-3 border-t border-hyper-line bg-hyper-sidebar px-5 py-3">
          <p className="text-[11px] text-hyper-muted">{conditionsDraft.length} of 3 conditions</p>
          <button type="submit" className="h-[34px] bg-hyper-primary px-3 text-[13px] font-medium text-hyper-on-primary">Submit</button>
        </div>
      </form>
    </div>
  );
}

let conditionId = 0;

function blankCondition(fields: Field[]): ConditionDraft {
  conditionId += 1;
  return { id: `condition-${conditionId}`, field: fields[0]?.name ?? "", op: "contains", value: "" };
}

function seedConditions(fields: Field[], filters: DatabaseQuery["filters"]): ConditionDraft[] {
  if (!filters?.length) return [blankCondition(fields)];
  return filters.slice(0, 3).map((filter) => {
    conditionId += 1;
    return {
      id: `condition-${conditionId}`,
      field: fields.some((item) => item.name === filter.field) ? filter.field : fields[0]?.name ?? "",
      op: filter.op,
      value: filter.value,
    };
  });
}

function conditionError(row: ConditionDraft, fields: Field[]): string {
  const field = fields.find((item) => item.name === row.field);
  if (!field) return "Choose a column.";
  const value = row.value.trim();
  if (!value) return "Enter a value.";
  const comparison = row.op === "gt" || row.op === "lt" || row.op === "gte" || row.op === "lte";
  if (field.type === "number" && comparison && !/^-?(?:\d+\.?\d*|\.\d+)$/.test(value)) return "Enter a number for this comparison.";
  return "";
}

function cellOf(row: Row, fields: Field[], name: string): string | number | null {
  return row.cells[fields.findIndex((item) => item.name === name)];
}

function viewValue(row: Row, field: Field, fields: Field[], drafts: Drafts): string | number | null {
  const draft = drafts[row.rowid]?.[field.name];
  if (draft !== undefined) return draft.trim() === "" ? null : draft;
  return cellOf(row, fields, field.name);
}

function csvCell(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

function toCsv(fields: Field[], rows: Row[], drafts: Drafts): string {
  const header = fields.map((field) => csvCell(field.name)).join(",");
  const lines = rows.map((row) => fields.map((field) => {
    const value = viewValue(row, field, fields, drafts);
    return csvCell(value == null ? "" : String(value));
  }).join(","));
  return `\uFEFF${[header, ...lines].join("\n")}`;
}

function jsonValue(field: Field, value: string | number | null): string | number | boolean | null | object {
  if (value == null) return null;
  if (typeof value === "number") return value;
  const text = value.trim();
  if (!text) return null;
  if (field.json) {
    try {
      return JSON.parse(text) as object;
    } catch {
      return text;
    }
  }
  if (field.type === "number" && numberPattern.test(text)) {
    const parsed = Number(text);
    if (Number.isFinite(parsed)) return parsed;
  }
  return text;
}

function toJson(fields: Field[], rows: Row[], drafts: Drafts): string {
  return `${JSON.stringify(rows.map((row) => {
    const record: Record<string, string | number | boolean | null | object> = {};
    for (const field of fields) record[field.name] = jsonValue(field, viewValue(row, field, fields, drafts));
    return record;
  }), null, 2)}\n`;
}

function exportFilename(table: string, format: "csv" | "json"): string {
  const base = table.replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "") || "database";
  return `${base}.${format}`;
}

function downloadText(filename: string, type: string, body: string) {
  const link = document.createElement("a");
  const url = URL.createObjectURL(new Blob([body], { type }));
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function opLabel(op: DatabaseFilterOp): string {
  return conditions.find((item) => item.op === op)?.label ?? op;
}

function compareRows(a: Row, b: Row, sort: { field: string; dir: "asc" | "desc" }, fields: Field[]): number {
  const field = fields.find((item) => item.name === sort.field);
  const left = cellOf(a, fields, sort.field);
  const right = cellOf(b, fields, sort.field);
  if (left == null && right == null) return 0;
  if (left == null) return 1;
  if (right == null) return -1;
  const sign = sort.dir === "desc" ? -1 : 1;
  if (field?.type === "number" || (typeof left === "number" && typeof right === "number")) {
    const leftNum = Number(left);
    const rightNum = Number(right);
    if (Number.isFinite(leftNum) && Number.isFinite(rightNum)) return (leftNum - rightNum) * sign;
  }
  if (field?.type === "date") {
    const leftTime = Date.parse(String(left));
    const rightTime = Date.parse(String(right));
    if (Number.isFinite(leftTime) && Number.isFinite(rightTime)) return (leftTime - rightTime) * sign;
  }
  return String(left).localeCompare(String(right), undefined, { numeric: true, sensitivity: "base" }) * sign;
}

function CellEditor({ label, value, issue, onChange, onClose, onRevert }: { label: string; value: string; issue: string; onChange: (value: string) => void; onClose: () => void; onRevert: () => void }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const input = ref.current;
    if (!input) return;
    input.focus();
    const end = input.value.length;
    input.setSelectionRange(end, end);
  }, []);
  return (
    <input
      ref={ref}
      aria-label={label}
      aria-invalid={Boolean(issue)}
      title={issue || undefined}
      value={value}
      className="db-cell-input"
      onChange={(event) => onChange(event.target.value)}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onRevert();
          onClose();
        } else if (event.key === "Enter") {
          event.preventDefault();
          onClose();
        }
      }}
    />
  );
}

const numberPattern = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function cellIssue(field: Field, draft: string): string {
  const trimmed = draft.trim();
  if (field.json) {
    if (!trimmed) return "";
    try {
      JSON.parse(trimmed);
      return "";
    } catch {
      return "invalid json";
    }
  }
  if (field.type === "number") {
    if (!trimmed) return "";
    return numberPattern.test(trimmed) && Number.isFinite(Number(trimmed)) ? "" : "wrong type";
  }
  if (field.type === "date") {
    if (!trimmed) return "";
    return Number.isFinite(Date.parse(trimmed)) ? "" : "invalid date";
  }
  return "";
}

function sameAsOriginal(field: Field, draft: string, original: string | number | null): boolean {
  if (field.type === "text" && !field.json) return draft === (original ?? "");
  const trimmed = draft.trim();
  return original == null ? trimmed === "" : trimmed === String(original).trim();
}

function wireValue(field: Field, draft: string): string | null {
  if (field.json || field.type === "number" || field.type === "date") return draft.trim() === "" ? null : draft.trim();
  return draft;
}

type PendingCell = { field: string; issue: string; update: DatabaseUpdate };

function groupUpdates(pending: PendingCell[]): DatabaseUpdate[] {
  const grouped: DatabaseUpdate[] = [];
  for (const item of pending) {
    const current = grouped.find((update) => update.rowid === item.update.rowid);
    if (current) Object.assign(current.cells, item.update.cells);
    else grouped.push({ rowid: item.update.rowid, cells: { ...item.update.cells } });
  }
  return grouped;
}

function pendingCells(fields: Field[], drafts: Drafts): PendingCell[] {
  const pending: PendingCell[] = [];
  for (const [rowKey, cells] of Object.entries(drafts)) {
    const rowid = Number(rowKey);
    for (const [name, draft] of Object.entries(cells)) {
      const field = fields.find((item) => item.name === name);
      if (!field) continue;
      pending.push({
        field: name,
        issue: cellIssue(field, draft),
        update: { rowid, cells: { [name]: wireValue(field, draft) } },
      });
    }
  }
  return pending;
}

function Ghost({ children, onClick, disabled, pressed, className = "", title }: { children: ReactNode; onClick?: () => void; disabled?: boolean; pressed?: boolean; className?: string; title?: string }) {
  return (
    <button type="button" title={title} disabled={disabled} onClick={onClick} className={`inline-flex h-7 items-center gap-1.5 px-2 text-sm hover:bg-hyper-tint disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent ${pressed ? "bg-hyper-tint text-hyper-ink outline outline-1 -outline-offset-[0.5px] outline-hyper-ring" : ""} ${className}`}>
      {children}
    </button>
  );
}

function IconButton({ children, label, onClick, disabled, className = "" }: { children: ReactNode; label: string; onClick?: () => void; disabled?: boolean; className?: string }) {
  return (
    <button type="button" aria-label={label} title={label} disabled={disabled} onClick={onClick} className={`inline-flex size-7 items-center justify-center hover:bg-hyper-tint disabled:cursor-default disabled:opacity-40 ${className}`}>
      {children}
    </button>
  );
}

function MenuRow({ children, onClick, active }: { children: ReactNode; onClick: () => void; active?: boolean }) {
  return (
    <button type="button" onClick={onClick} className={`flex h-[30px] w-full items-center gap-2 px-2 text-left text-[13px] hover:bg-hyper-tint ${active ? "bg-hyper-tint font-medium text-hyper-ink" : "text-hyper-soft"}`}>
      {children}
    </button>
  );
}

function Popover({ children, onClose, className = "", place = "below" }: { children: ReactNode; onClose: () => void; className?: string; place?: "below" | "above" }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    function onPointer(event: PointerEvent) {
      if (!ref.current?.contains(event.target as Node)) onClose();
    }
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPointer);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPointer);
    };
  }, [onClose]);
  const placeClass = place === "above" ? "bottom-full mb-1" : "top-full mt-1";
  return (
    <div ref={ref} className={`fp-overlay absolute z-30 p-1 ${placeClass} ${className}`}>
      {children}
    </div>
  );
}

