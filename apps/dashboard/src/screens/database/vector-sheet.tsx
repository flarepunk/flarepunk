import { useEffect, useState } from "react";
import { connectVectorView, type VectorGrid } from "../../connect-api.ts";
import { recordLabel, useRecordCrumb } from "../../shell/crumb.tsx";
import { RecordSheet } from "./record-sheet.tsx";

const columns = [
  { key: "id", label: "ID", width: 280 },
  { key: "dimensions", label: "Dimensions", width: 140 },
  { key: "metadata", label: "Metadata", width: 420 },
];

export function VectorSheet({ cloudOrigin, slug }: { cloudOrigin: string; slug: string }) {
  const [cursors, setCursors] = useState<string[]>([""]);
  const [index, setIndex] = useState(0);
  const [view, setView] = useState<VectorGrid | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const cursor = cursors[index] ?? "";
  useRecordCrumb(recordLabel(view?.index.name || slug, "Vectorize"));

  useEffect(() => {
    if (!cloudOrigin) return;
    let cancelled = false;
    setLoading(true);
    setError("");
    void connectVectorView(cloudOrigin, slug, cursor)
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
  }, [cloudOrigin, slug, cursor, index]);

  const rows = (view?.rows ?? []).map((row) => ({
    id: row.id,
    editable: false,
    cells: {
      id: row.id,
      dimensions: row.dimensions == null ? "" : String(row.dimensions),
      metadata: row.metadata ?? "",
    },
  }));
  const start = rows.length === 0 ? 0 : index * 25 + 1;
  const end = rows.length === 0 ? 0 : start + rows.length - 1;
  const range = view?.total == null ? `${rows.length.toLocaleString()} vectors` : `${start.toLocaleString()}–${end.toLocaleString()} of ${view.total.toLocaleString()}`;

  return (
    <RecordSheet
      title={view?.index.name || slug}
      columns={columns}
      rows={rows}
      loading={loading}
      error={error}
      rangeLabel={loading && rows.length === 0 ? "Loading..." : range}
      canPrev={index > 0}
      canNext={Boolean(view?.cursor)}
      onPrev={() => setIndex((current) => Math.max(0, current - 1))}
      onNext={() => {
        const next = view?.cursor;
        if (!next) return;
        setCursors((stack) => [...stack.slice(0, index + 1), next]);
        setIndex((current) => current + 1);
      }}
    />
  );
}

function notice(code: string): string {
  if (code === "vectorize_unauthorized") return "Cloudflare refused Vectorize. Reconnect so the grant includes Vectorize read.";
  if (code === "not_found") return "That index is not bound to the connected Workers.";
  if (code === "worker_not_selected") return "Choose a Worker on the Connect screen.";
  if (code === "not_connected") return "Connect Cloudflare and choose a Worker.";
  return code;
}
