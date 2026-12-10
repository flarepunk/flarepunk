import { CaretDownIcon, CaretLeftIcon, CaretRightIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { registerFormStash, takeStashedForm } from "../../form-stash.ts";

export type RecordColumn = { key: string; label: string; width: number };
export type RecordRow = { id: string; cells: Record<string, string>; editable: boolean; title?: string };

/** The form-stash id of one sheet's unsaved cell edits (form-stash.ts restores them after an update reload). */
function sheetStashId(title: string): string {
  return `record:${title}`;
}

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

export function RecordSheet({
  title,
  columns,
  rows,
  loading,
  error,
  search,
  searchLabel,
  rangeLabel,
  canPrev,
  canNext,
  onPrev,
  onNext,
  editableKey,
  onCommit,
  onDelete,
}: {
  title: string;
  columns: RecordColumn[];
  rows: RecordRow[];
  loading: boolean;
  error: string;
  search?: { value: string; placeholder: string; onSubmit: (value: string) => void };
  searchLabel?: string;
  rangeLabel: string;
  canPrev: boolean;
  canNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  editableKey?: string;
  onCommit?: (updates: { id: string; value: string }[]) => Promise<void>;
  onDelete?: (ids: string[]) => Promise<void>;
}) {
  const [draft, setDraft] = useState(search?.value ?? "");
  // Cell edits the user had typed when an update reloaded the page. `undefined` is "not read yet": React may invoke
  // the initializer twice (StrictMode), and the stash is taken exactly once per page load.
  const restored = useRef<Record<string, string> | null | undefined>(undefined);
  if (restored.current === undefined) restored.current = takeStashedForm(sheetStashId(title));
  const [drafts, setDrafts] = useState<Record<string, string>>(restored.current ?? {});
  const [editing, setEditing] = useState<string | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [deleteArmed, setDeleteArmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const width = 48 + columns.reduce((sum, column) => sum + column.width, 0);

  useEffect(() => {
    setDraft(search?.value ?? "");
  }, [search?.value]);

  useEffect(() => {
    if (!editableKey || !onCommit) return;
    return registerFormStash(sheetStashId(title), () => Object.entries(drafts).map(([name, value]) => ({ name, value })));
  }, [drafts, editableKey, onCommit, title]);

  const pending = Object.entries(drafts);

  async function apply() {
    if (!onCommit || pending.length === 0 || saving) return;
    setSaving(true);
    setActionError("");
    try {
      await onCommit(pending.map(([id, value]) => ({ id, value })));
      setDrafts({});
      setEditing(null);
    } catch (reason: unknown) {
      setActionError(reason instanceof Error ? reason.message : "Update failed.");
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    if (!onDelete || selected.length === 0 || saving) return;
    if (!deleteArmed) {
      setDeleteArmed(true);
      return;
    }
    setSaving(true);
    setActionError("");
    try {
      await onDelete(selected);
      setSelected([]);
      setDeleteArmed(false);
      setDrafts((current) => {
        const next = { ...current };
        for (const id of selected) delete next[id];
        return next;
      });
    } catch (reason: unknown) {
      setActionError(reason instanceof Error ? reason.message : "Delete failed.");
      setDeleteArmed(false);
    } finally {
      setSaving(false);
    }
  }

  function exportView(format: "csv" | "json") {
    const body = format === "csv" ? toCsv(columns, rows, drafts, editableKey) : toJson(columns, rows, drafts, editableKey);
    downloadText(`${title || "records"}.${format}`, format === "csv" ? "text/csv;charset=utf-8" : "application/json;charset=utf-8", body);
    setNotice(`Exported ${rows.length.toLocaleString()} ${rows.length === 1 ? "row" : "rows"}.`);
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-kumo-base text-kumo-default">
      <div className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-kumo-line px-3">
        <span className="truncate text-sm font-medium">{title || "Records"}</span>
        <SelectControl label="Options" value="" className="w-32" onChange={(value) => { if (value === "csv" || value === "json") exportView(value); }}>
          <option value="" disabled hidden>Options</option>
          <option value="csv">Export CSV</option>
          <option value="json">Export JSON</option>
        </SelectControl>
      </div>
      <div className="flex min-h-12 shrink-0 flex-wrap items-center gap-2 border-b border-kumo-line px-2 py-1">
        {search ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              search.onSubmit(draft);
            }}
          >
            <input
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder={search.placeholder}
              aria-label={searchLabel ?? search.placeholder}
              className={`${controlClass} w-56`}
            />
          </form>
        ) : (
          <span className="px-2 text-sm text-kumo-subtle">Read only</span>
        )}
        {pending.length > 0 || (selected.length > 0 && onDelete) ? (
          <div className="ml-auto flex min-w-0 items-center gap-2">
            {actionError ? <p className="max-w-72 truncate text-sm text-kumo-danger" role="status">{actionError}</p> : null}
            {pending.length > 0 ? (
              <>
                <button type="button" className="h-8 rounded-md px-2 text-sm hover:bg-kumo-fill disabled:opacity-40" disabled={saving} onClick={() => { setDrafts({}); setEditing(null); setActionError(""); }}>Reset</button>
                <button type="button" className="h-[34px] bg-hyper-primary px-3 text-[13px] font-medium text-hyper-on-primary disabled:opacity-40" disabled={saving} onClick={() => void apply()}>Apply</button>
              </>
            ) : (
              <button type="button" className="h-[34px] bg-hyper-danger px-3 text-[13px] font-medium text-hyper-on-primary disabled:opacity-40" disabled={saving} onClick={() => void remove()}>
                {deleteArmed ? `Confirm delete (${selected.length})` : `Delete (${selected.length})`}
              </button>
            )}
          </div>
        ) : null}
      </div>
      {error ? <p className="shrink-0 border-b border-kumo-line px-4 py-2 text-sm text-kumo-danger">{error}</p> : null}
      {notice ? <p className="shrink-0 border-b border-kumo-line px-4 py-2 text-sm text-kumo-subtle" role="status">{notice}</p> : null}
      <div className={`min-h-0 min-w-0 flex-1 overflow-auto ${loading ? "opacity-70" : ""}`}>
        <table className="db-grid border-separate border-spacing-0 text-[13px]" style={{ width }}>
          <colgroup>
            <col style={{ width: 48 }} />
            {columns.map((column) => <col key={column.key} style={{ width: column.width }} />)}
          </colgroup>
          <thead className="sticky top-0 z-10">
            <tr>
              <th className="sticky top-0 left-0 z-20 bg-kumo-recessed text-center font-normal text-kumo-subtle">#</th>
              {columns.map((column) => (
                <th key={column.key} className="bg-kumo-recessed px-2 text-left font-medium">{column.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td className="sticky left-0 bg-kumo-base" />
                <td colSpan={Math.max(columns.length, 1)} className="bg-kumo-base px-3 text-kumo-subtle">{loading ? "Loading..." : "No records."}</td>
              </tr>
            ) : rows.map((row, index) => {
              const picked = selected.includes(row.id);
              const tone = picked ? "bg-kumo-tint" : "bg-kumo-base";
              return (
                <tr key={row.id}>
                  <td className={`sticky left-0 z-[2] h-9 p-0 text-center text-xs ${tone}`}>
                    <button
                      type="button"
                      aria-label={`Select ${row.id}`}
                      aria-pressed={picked}
                      className="h-9 w-full text-kumo-subtle"
                      onClick={() => {
                        setDeleteArmed(false);
                        setSelected((current) => current.includes(row.id) ? current.filter((id) => id !== row.id) : [...current, row.id]);
                      }}
                    >
                      {index + 1}
                    </button>
                  </td>
                  {columns.map((column) => {
                    const editable = Boolean(editableKey && column.key === editableKey && row.editable && onCommit);
                    const value = drafts[row.id] !== undefined && column.key === editableKey ? drafts[row.id] : row.cells[column.key] ?? "";
                    const active = editing === row.id && column.key === editableKey;
                    const dirty = drafts[row.id] !== undefined && column.key === editableKey;
                    return (
                      <td
                        key={column.key}
                        title={column.key === editableKey ? row.title : undefined}
                        className={`h-9 max-w-0 p-0 ${dirty ? "bg-[#F97316]/25" : tone} ${active ? "db-cell-active" : ""}`}
                        onClick={() => { if (editable) setEditing(row.id); }}
                      >
                        {active ? (
                          <input
                            aria-label={`${column.label} ${row.id}`}
                            className="db-cell-input h-9 w-full bg-transparent px-2 outline-none"
                            value={value}
                            onChange={(event) => setDrafts((current) => ({ ...current, [row.id]: event.target.value }))}
                            onBlur={() => setEditing(null)}
                            onKeyDown={(event) => { if (event.key === "Escape") setEditing(null); }}
                          />
                        ) : (
                          <span className="db-cell-value block h-9 truncate px-2 leading-9">{value}</span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="flex h-10 shrink-0 items-center justify-between gap-3 border-t border-kumo-line px-3 text-sm text-kumo-subtle">
        <span>{loading && rows.length === 0 ? "Loading..." : rangeLabel}</span>
        <div className="flex items-center gap-1">
          <IconButton label="Previous page" disabled={!canPrev || loading} onClick={onPrev}><CaretLeftIcon className="size-4" /></IconButton>
          <IconButton label="Next page" disabled={!canNext || loading} onClick={onNext}><CaretRightIcon className="size-4" /></IconButton>
        </div>
      </div>
    </div>
  );
}

function IconButton({ children, label, onClick, disabled }: { children: ReactNode; label: string; onClick: () => void; disabled?: boolean }) {
  return (
    <button type="button" aria-label={label} title={label} disabled={disabled} onClick={onClick} className="inline-flex size-7 items-center justify-center hover:bg-hyper-tint disabled:cursor-default disabled:opacity-40">
      {children}
    </button>
  );
}

function toCsv(columns: RecordColumn[], rows: RecordRow[], drafts: Record<string, string>, editableKey?: string): string {
  const head = columns.map((column) => csv(column.label)).join(",");
  const body = rows.map((row) => columns.map((column) => csv(cell(row, column.key, drafts, editableKey))).join(","));
  return [head, ...body].join("\n");
}

function toJson(columns: RecordColumn[], rows: RecordRow[], drafts: Record<string, string>, editableKey?: string): string {
  return JSON.stringify(rows.map((row) => Object.fromEntries(columns.map((column) => [column.label, cell(row, column.key, drafts, editableKey)]))), null, 2);
}

function cell(row: RecordRow, key: string, drafts: Record<string, string>, editableKey?: string): string {
  if (key === editableKey && drafts[row.id] !== undefined) return drafts[row.id] ?? "";
  return row.cells[key] ?? "";
}

function csv(value: string): string {
  return `"${value.replaceAll("\"", "\"\"")}"`;
}

function downloadText(filename: string, type: string, body: string) {
  const url = URL.createObjectURL(new Blob([body], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}
