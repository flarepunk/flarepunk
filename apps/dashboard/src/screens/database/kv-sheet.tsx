import { useEffect, useState } from "react";
import { connectKvUpdate, connectKvView, type KvGrid } from "../../connect-api.ts";
import { recordLabel, useRecordCrumb } from "../../shell/crumb.tsx";
import { RecordSheet, type RecordRow } from "./record-sheet.tsx";

const columns = [
  { key: "key", label: "Key", width: 240 },
  { key: "value", label: "Value", width: 360 },
  { key: "expiration", label: "Expiration", width: 180 },
  { key: "metadata", label: "Metadata", width: 240 },
];

export function KvSheet({ cloudOrigin, slug }: { cloudOrigin: string; slug: string }) {
  const [prefix, setPrefix] = useState("");
  const [cursors, setCursors] = useState<string[]>([""]);
  const [index, setIndex] = useState(0);
  const [view, setView] = useState<KvGrid | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const cursor = cursors[index] ?? "";
  useRecordCrumb(recordLabel(view?.namespace.name || slug, "KV"));

  useEffect(() => {
    if (!cloudOrigin) return;
    let cancelled = false;
    setLoading(true);
    setError("");
    void connectKvView(cloudOrigin, slug, { prefix, cursor })
      .then((result) => {
        if (!cancelled) setView(result);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        const code = reason instanceof Error ? reason.message : "load_failed";
        if (code === "cursor_expired" && index > 0) {
          setCursors([""]);
          setIndex(0);
          setError("This page expired. Showing the first page.");
          return;
        }
        setError(notice(code));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [cloudOrigin, slug, prefix, cursor, index, refresh]);

  const rows: RecordRow[] = (view?.rows ?? []).map((row) => ({
    id: row.key,
    editable: row.valueState === "text",
    title: row.valueState === "text" ? undefined : valueTitle(row.valueState, row.bytes),
    cells: {
      key: row.key,
      value: row.valueState === "text" ? row.value ?? "" : valueTitle(row.valueState, row.bytes),
      expiration: formatExpiration(row.expiration),
      metadata: row.metadata ?? "",
    },
  }));

  return (
    <RecordSheet
      title={view?.namespace.name || slug}
      columns={columns}
      rows={rows}
      loading={loading}
      error={error}
      search={{ value: prefix, placeholder: "Key prefix", onSubmit: (value) => { setPrefix(value); setCursors([""]); setIndex(0); } }}
      searchLabel="Key prefix"
      rangeLabel={loading && rows.length === 0 ? "Loading..." : `${rows.length.toLocaleString()} keys`}
      canPrev={index > 0}
      canNext={Boolean(view?.cursor)}
      onPrev={() => setIndex((current) => Math.max(0, current - 1))}
      onNext={() => {
        const next = view?.cursor;
        if (!next) return;
        setCursors((stack) => [...stack.slice(0, index + 1), next]);
        setIndex((current) => current + 1);
      }}
      editableKey="value"
      onCommit={async (updates) => {
        try {
          await connectKvUpdate(cloudOrigin, slug, { updates: updates.map((update) => ({ key: update.id, value: update.value })) });
          setRefresh((current) => current + 1);
        } catch (reason: unknown) {
          throw new Error(notice(reason instanceof Error ? reason.message : "request_failed"));
        }
      }}
      onDelete={async (ids) => {
        try {
          await connectKvUpdate(cloudOrigin, slug, { deletes: ids });
          setRefresh((current) => current + 1);
        } catch (reason: unknown) {
          throw new Error(notice(reason instanceof Error ? reason.message : "request_failed"));
        }
      }}
    />
  );
}

function valueTitle(state: string, bytes: number | null): string {
  if (state === "binary") return bytes == null ? "Binary" : `Binary, ${bytes.toLocaleString()} bytes`;
  if (state === "truncated") return "Over 32 KB";
  if (state === "missing") return "Missing";
  return "";
}

function formatExpiration(expiration: number | null): string {
  if (!expiration) return "";
  const date = new Date(expiration * 1000);
  if (Number.isNaN(date.getTime())) return "";
  return date.toISOString().slice(0, 16).replace("T", " ");
}

function notice(code: string): string {
  if (code === "kv_unauthorized" || code === "kv_write_unauthorized") return "Cloudflare refused KV. Reconnect so the grant includes KV read and write.";
  if (code === "value_not_text") return "That value is binary or too large to edit here.";
  if (code === "expires_soon") return "That key expires too soon to update.";
  if (code === "not_found") return "That namespace is not bound to the connected Workers.";
  if (code === "worker_not_selected") return "Choose a Worker on the Connect screen.";
  if (code === "not_connected") return "Connect Cloudflare and choose a Worker.";
  return code;
}
