import { Badge } from "@cloudflare/kumo/components/badge";
import { LinkButton } from "@cloudflare/kumo/components/button";
import { InputGroup } from "@cloudflare/kumo/components/input-group";
import { Select } from "@cloudflare/kumo/components/select";
import { Table } from "@cloudflare/kumo/components/table";
import { Tabs } from "@cloudflare/kumo/components/tabs";
import { Text } from "@cloudflare/kumo/components/text";
import { CodeIcon, CopyIcon, DatabaseIcon, GlobeIcon, MagnifyingGlassIcon, TableIcon, TerminalIcon } from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import { connectDatabaseActivity, connectDataCatalog, connectDatabaseUpdate, connectDatabaseView, type DataService, type DatabaseActivityRow, type DatabaseCatalogRow, type DatabaseGrid, type DatabaseQuery, type DatabaseUpdate } from "../connect-api.ts";
import { KvSheet } from "./database/kv-sheet.tsx";
import { DatabaseSheet } from "./database/sheet.tsx";
import { VectorSheet } from "./database/vector-sheet.tsx";
import { Panel, Skeleton } from "./overview/parts.tsx";
import { ErrorText } from "./page.tsx";
import { recordLabel, useRecordCrumb } from "../shell/crumb.tsx";

export function Database({ cloudOrigin, service, slug }: { cloudOrigin: string; service?: "d1" | "kv" | "vectorize"; slug?: string }) {
  if (service === "kv" && slug) return <KvSheet key={slug} cloudOrigin={cloudOrigin} slug={slug} />;
  if (service === "vectorize" && slug) return <VectorSheet key={slug} cloudOrigin={cloudOrigin} slug={slug} />;
  if (slug) return <DatabaseDetail key={slug} cloudOrigin={cloudOrigin} slug={slug} />;
  return <DatabaseList cloudOrigin={cloudOrigin} />;
}

function DatabaseDetail({ cloudOrigin, slug }: { cloudOrigin: string; slug: string }) {
  const [query, setQuery] = useState<DatabaseQuery>({ page: 1, pageSize: 50 });
  const [view, setView] = useState<DatabaseGrid | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const signature = JSON.stringify(query);

  useEffect(() => {
    if (!cloudOrigin) return;
    let cancelled = false;
    setError("");
    setLoading(true);
    void connectDatabaseView(cloudOrigin, slug, JSON.parse(signature) as DatabaseQuery)
      .then((result) => {
        if (!cancelled) setView(result);
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : "load_failed");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [cloudOrigin, slug, signature, refresh]);

  const table = view?.table ?? query.table ?? null;
  useRecordCrumb(recordLabel(view?.database.name || slug, "D1 SQL"));

  async function commit(updates: DatabaseUpdate[]) {
    try {
      if (!table) throw new Error("Choose a table first.");
      await connectDatabaseUpdate(cloudOrigin, slug, { table, updates });
      setView((current) => patchRows(current, updates));
      setRefresh((current) => current + 1);
    } catch (error) {
      setRefresh((current) => current + 1);
      throw new Error(notice(error instanceof Error ? error.message : "request_failed"));
    }
  }

  async function remove(rowids: number[]) {
    try {
      if (!table) throw new Error("Choose a table first.");
      await connectDatabaseUpdate(cloudOrigin, slug, { table, deletes: rowids });
      const page = query.page ?? 1;
      const remaining = (view?.rows ?? []).filter((row) => !rowids.includes(row.rowid));
      setView((current) => current ? { ...current, rows: current.rows.filter((row) => !rowids.includes(row.rowid)), total: Math.max(0, current.total - rowids.length) } : current);
      if (remaining.length === 0 && page > 1) setQuery((current) => ({ ...current, page: page - 1 }));
      setRefresh((current) => current + 1);
    } catch (error) {
      setRefresh((current) => current + 1);
      throw new Error(notice(error instanceof Error ? error.message : "request_failed"));
    }
  }

  return (
    <DatabaseSheet
      label={view?.database.name || view?.database.id || ""}
      tables={view?.tables ?? []}
      table={view?.table ?? query.table ?? null}
      fields={view?.fields ?? []}
      rows={view?.rows ?? []}
      total={view?.total ?? 0}
      page={view?.page ?? query.page ?? 1}
      pageSize={view?.pageSize ?? query.pageSize ?? 50}
      query={query}
      loading={loading}
      error={notice(error)}
      onQuery={(next) => {
        if (next.table && next.table !== (query.table ?? view?.table)) {
          setView((current) => current ? { ...current, table: next.table ?? null, fields: [], rows: [], total: 0 } : current);
        }
        setQuery(next);
      }}
      onCommit={commit}
      onDelete={remove}
    />
  );
}

function patchRows(current: DatabaseGrid | null, updates: DatabaseUpdate[]): DatabaseGrid | null {
  if (!current) return current;
  const byRow = new Map(updates.map((update) => [update.rowid, update.cells]));
  return {
    ...current,
    rows: current.rows.map((row) => {
      const cells = byRow.get(row.rowid);
      if (!cells) return row;
      return {
        ...row,
        cells: current.fields.map((field, index) => field.name in cells ? cells[field.name] : row.cells[index]),
      };
    }),
  };
}

const services: { id: DataService; label: string; noun: string; empty: string; command: string }[] = [
  { id: "d1", label: "D1 SQL", noun: "databases", empty: "No D1 databases on the connected Workers.", command: "npx wrangler d1 list" },
  { id: "kv", label: "KV", noun: "namespaces", empty: "No KV namespaces on the connected Workers.", command: "npx wrangler kv namespace list" },
  { id: "hyperdrive", label: "Hyperdrive", noun: "connections", empty: "No Hyperdrive connections on the connected Workers.", command: "npx wrangler hyperdrive list" },
  { id: "vectorize", label: "Vectorize", noun: "indexes", empty: "No Vectorize indexes on the connected Workers.", command: "npx wrangler vectorize list" },
];

function DatabaseList({ cloudOrigin }: { cloudOrigin: string }) {
  const [catalog, setCatalog] = useState<Record<DataService, DatabaseCatalogRow[]> | null>(null);
  const [service, setService] = useState<DataService>("d1");
  const [listError, setListError] = useState("");
  const [loadingList, setLoadingList] = useState(false);
  const [query, setQuery] = useState("");
  const [worker, setWorker] = useState("any");
  const [activity, setActivity] = useState<Map<string, DatabaseActivityRow> | null>(null);
  const [activityState, setActivityState] = useState<"idle" | "loading" | "ready" | "failed">("idle");
  const databases = catalog?.d1 ?? [];
  const rows = catalog?.[service] ?? [];
  const listedIds = databases.map((database) => database.id).join(",");
  const selected = services.find((item) => item.id === service) ?? services[0]!;
  const colSpan = loadingList || service === "d1" ? 7 : service === "hyperdrive" ? 2 : 3;

  useEffect(() => {
    if (!cloudOrigin) return;
    let cancelled = false;
    setListError("");
    setLoadingList(true);
    void connectDataCatalog(cloudOrigin)
      .then((next) => {
        if (!cancelled) setCatalog(next);
      })
      .catch((reason: unknown) => {
        if (!cancelled) setListError(reason instanceof Error ? reason.message : "load_failed");
      })
      .finally(() => {
        if (!cancelled) setLoadingList(false);
      });
    return () => {
      cancelled = true;
    };
  }, [cloudOrigin]);

  useEffect(() => {
    if (!cloudOrigin || !listedIds) {
      setActivity(null);
      setActivityState("idle");
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    setActivityState("loading");
    void connectDatabaseActivity(cloudOrigin, controller.signal)
      .then((rows) => {
        if (cancelled) return;
        setActivity(new Map(rows.map((row) => [row.id, row])));
        setActivityState("ready");
      })
      .catch((reason: unknown) => {
        if (cancelled || (reason instanceof DOMException && reason.name === "AbortError")) return;
        setActivityState("failed");
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [cloudOrigin, listedIds]);

  const workers = useMemo(() => {
    const names = new Set<string>();
    for (const row of rows) {
      for (const script of row.scripts) names.add(script);
    }
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [rows]);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return rows
      .filter((row) => {
        if (worker !== "any" && !row.scripts.includes(worker)) return false;
        if (!needle) return true;
        return row.name.toLowerCase().includes(needle) || row.id.toLowerCase().includes(needle);
      })
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }, [rows, query, worker]);

  const empty = !loadingList && rows.length === 0;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex max-w-2xl flex-col gap-1">
          <Text variant="heading" size="lg" as="h1">
            Databases
          </Text>
          <Text variant="secondary">
            Bound data services on the connected Workers. Open a D1 database, KV namespace, or Vectorize index.
          </Text>
        </div>
      </div>

      <Tabs
        variant="underline"
        value={service}
        onValueChange={(value) => {
          if (!services.some((item) => item.id === value)) return;
          setService(value as DataService);
          setWorker("any");
          setQuery("");
        }}
        tabs={services.map((item) => ({
          value: item.id,
          label: (
            <span className="inline-flex items-center gap-2">
              {item.label}
              {loadingList ? <Skeleton className="h-4 w-5" /> : (catalog?.[item.id].length ?? 0) > 0 ? <Badge variant="secondary">{catalog?.[item.id].length}</Badge> : null}
            </span>
          ),
        }))}
      />

      {empty || (listError && !catalog) ? null : (
      <div className="flex flex-wrap items-center gap-2">
        <InputGroup size="sm" className="w-full max-w-xs">
          <InputGroup.Addon align="start">
            <MagnifyingGlassIcon size={14} />
          </InputGroup.Addon>
          <InputGroup.Input
            value={query}
            placeholder="Search by name or ID"
            aria-label="Search databases"
            onChange={(event) => setQuery(event.target.value)}
          />
        </InputGroup>
        <Select
          size="sm"
          aria-label="Bindings"
          value={worker}
          placeholder="Bindings: Any Worker"
          items={[{ label: "Any Worker", value: "any" }, ...workers.map((script) => ({ label: script, value: script }))]}
          onValueChange={(value) => setWorker(value || "any")}
          renderValue={(value) => `Bindings: ${value === "any" ? "Any Worker" : value}`}
        />
        <Text variant="secondary" size="sm">
          Sorted by name
        </Text>
      </div>
      )}

      <Panel>
        {!loadingList && empty ? (
          <div className="flex max-w-lg flex-col gap-1 p-6">
            <Text bold>No {selected.label} bound</Text>
            <Text variant="secondary" size="sm">
              {listError ? notice(listError) : selected.empty}
            </Text>
          </div>
        ) : (
        <div className="overflow-x-auto" aria-busy={loadingList}>
          <Table>
            <Table.Header>
              <Table.Row>
                <Table.Head>{service === "d1" ? "Database" : "Name"}</Table.Head>
                <Table.Head>Bindings</Table.Head>
                {service === "d1" || loadingList ? (
                  <>
                    <Table.Head>Reads · 24h</Table.Head>
                    <Table.Head>Size</Table.Head>
                    <Table.Head>Tables</Table.Head>
                    <Table.Head>Location</Table.Head>
                    <Table.Head>
                      <span className="sr-only">Explore</span>
                    </Table.Head>
                  </>
                ) : service === "kv" || service === "vectorize" ? (
                  <Table.Head>
                    <span className="sr-only">Explore</span>
                  </Table.Head>
                ) : null}
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {loadingList ? (
                Array.from({ length: 4 }, (_, index) => (
                  <Table.Row key={index}>
                    <Table.Cell>
                      <Skeleton className="h-4 w-40" />
                    </Table.Cell>
                    <Table.Cell>
                      <Skeleton className="h-4 w-24" />
                    </Table.Cell>
                    <Table.Cell>
                      <Skeleton className="h-4 w-20" />
                    </Table.Cell>
                    <Table.Cell>
                      <Skeleton className="h-4 w-16" />
                    </Table.Cell>
                    <Table.Cell>
                      <Skeleton className="h-4 w-8" />
                    </Table.Cell>
                    <Table.Cell>
                      <Skeleton className="h-4 w-14" />
                    </Table.Cell>
                    <Table.Cell />
                  </Table.Row>
                ))
              ) : listError && databases.length === 0 ? (
                <Table.Row>
                  <Table.Cell colSpan={colSpan}>
                    <Text variant="secondary" size="sm">
                      {notice(listError)}
                    </Text>
                  </Table.Cell>
                </Table.Row>
              ) : visible.length === 0 ? (
                <Table.Row>
                  <Table.Cell colSpan={colSpan}>
                    <Text variant="secondary" size="sm">
                      No {selected.noun} match this search.
                    </Text>
                  </Table.Cell>
                </Table.Row>
              ) : service !== "d1" ? (
                visible.map((row) => (
                  <Table.Row key={row.id}>
                    <Table.Cell>
                      <span className="flex min-w-0 items-center gap-3">
                        <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-kumo-fill text-kumo-subtle">
                          <DatabaseIcon size={14} />
                        </span>
                        <span className="flex min-w-0 flex-col">
                          <span className="truncate text-[13px] font-medium text-kumo-default">{row.name || row.id}</span>
                          <span className="font-mono text-xs text-kumo-subtle">{shortId(row.id)}</span>
                        </span>
                      </span>
                    </Table.Cell>
                    <Table.Cell>
                      <BoundTo scripts={row.scripts} />
                    </Table.Cell>
                    {service === "kv" || service === "vectorize" ? (
                      <Table.Cell>
                        <LinkButton href={`/databases/${service}/${encodeURIComponent(row.id)}`} variant="primary" size="sm" icon={<TableIcon />} external>
                          Explore data
                        </LinkButton>
                      </Table.Cell>
                    ) : null}
                  </Table.Row>
                ))
              ) : (
                visible.map((database) => (
                  <Table.Row key={database.id}>
                    <Table.Cell>
                      <span className="flex min-w-0 items-center gap-3">
                        <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-kumo-fill text-kumo-subtle">
                          <DatabaseIcon size={14} />
                        </span>
                        <span className="flex min-w-0 flex-col">
                          <span className="truncate text-[13px] font-medium text-kumo-default">{database.name || database.id}</span>
                          <span className="font-mono text-xs text-kumo-subtle">{shortId(database.id)}</span>
                        </span>
                      </span>
                    </Table.Cell>
                    <Table.Cell>
                      <BoundTo scripts={database.scripts} />
                    </Table.Cell>
                    <Table.Cell>
                      <ReadsCell loading={activityState === "idle" || activityState === "loading"} value={activityState === "ready" ? activity?.get(database.id)?.reads : null} />
                    </Table.Cell>
                    <Table.Cell>
                      <Metric loading={metricPending(activityState, database.fileSize != null)} value={resolvedNumber(activityState, database.fileSize, activity?.get(database.id))} format={formatBytes} />
                    </Table.Cell>
                    <Table.Cell>
                      <Metric loading={activityState === "idle" || activityState === "loading"} value={activityState === "ready" ? activity?.get(database.id)?.tables ?? null : null} format={(value) => String(value)} />
                    </Table.Cell>
                    <Table.Cell>
                      <LocationCell loading={metricPending(activityState, Boolean(database.region || database.jurisdiction))} value={resolvedLocation(activityState, database, activity?.get(database.id))} />
                    </Table.Cell>
                    <Table.Cell>
                      <LinkButton href={`/databases/d1/${encodeURIComponent(database.id)}`} variant="primary" size="sm" icon={<TableIcon />} external>
                        Explore data
                      </LinkButton>
                    </Table.Cell>
                  </Table.Row>
                ))
              )}
            </Table.Body>
          </Table>
        </div>
        )}
      </Panel>

      {empty ? null : (
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Text variant="secondary" size="sm">
          {loadingList ? "Loading" : `${visible.length} of ${rows.length} ${selected.noun} · sorted by name`}
        </Text>
        {service === "d1" ? (
          <Text variant="secondary" size="sm">
            Account storage is unavailable.
          </Text>
        ) : null}
      </div>
      )}
      <ErrorText>{rows.length > 0 ? notice(listError) : ""}</ErrorText>

      <Panel className="flex flex-wrap items-center gap-3.5 bg-kumo-recessed p-4">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-kumo-fill text-kumo-subtle">
          <TerminalIcon size={14} />
        </span>
        <span className="flex min-w-48 flex-1 flex-col gap-0.5">
          <Text size="sm" bold>
            Don&apos;t see your database?
          </Text>
          <Text variant="secondary" size="xs">
            This list is Worker bindings, not the account catalog. Resources in another account, or not bound here, will not appear.
          </Text>
        </span>
        <CopyCommand command={selected.command} />
      </Panel>
    </div>
  );
}

function BoundTo({ scripts }: { scripts: string[] }) {
  const [open, setOpen] = useState(false);
  if (scripts.length === 0) {
    return (
      <Text variant="secondary" size="xs">
        No bindings
      </Text>
    );
  }
  const shown = scripts.slice(0, 2);
  const extra = scripts.length - shown.length;
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      {shown.map((script) => (
        <span key={script} className="inline-flex items-center gap-1 rounded-md bg-kumo-tint px-1.5 py-0.5 text-xs text-kumo-default">
          <CodeIcon size={12} className="text-kumo-brand" />
          {script}
        </span>
      ))}
      {extra > 0 ? (
        <span className="relative" onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}>
          <button
            type="button"
            className="rounded-md px-1.5 py-0.5 text-xs text-kumo-subtle hover:bg-kumo-fill"
            aria-expanded={open}
            aria-label={`${scripts.length} bindings`}
            onFocus={() => setOpen(true)}
            onBlur={() => setOpen(false)}
          >
            +{extra}
          </button>
          {open ? (
            <span role="tooltip" className="fp-overlay absolute top-full left-0 z-20 mt-1.5 flex w-48 flex-col gap-1 p-2">
              {scripts.map((script) => (
                <span key={script} className="truncate text-xs text-kumo-default">{script}</span>
              ))}
            </span>
          ) : null}
        </span>
      ) : null}
    </span>
  );
}

function metricPending(state: "idle" | "loading" | "ready" | "failed", known: boolean): boolean {
  return !known && (state === "idle" || state === "loading");
}

function resolvedNumber(
  state: "idle" | "loading" | "ready" | "failed",
  known: number | null,
  live: DatabaseActivityRow | undefined,
): number | null {
  if (state === "ready" && live?.meta === "ok") return live.fileSize;
  return known;
}

const regionLabels: Record<string, string> = {
  wnam: "Western North America",
  enam: "Eastern North America",
  weur: "Western Europe",
  eeur: "Eastern Europe",
  apac: "Asia-Pacific",
  oc: "Oceania",
};

const jurisdictionLabels: Record<string, string> = {
  eu: "European Union",
  us: "United States",
  fedramp: "FedRAMP",
};

function resolvedLocation(
  state: "idle" | "loading" | "ready" | "failed",
  known: { region: string | null; jurisdiction: string | null },
  live: DatabaseActivityRow | undefined,
): string | null {
  const liveOk = state === "ready" && live?.meta === "ok";
  const region = (liveOk && live?.region) || known.region;
  const jurisdiction = (liveOk && live?.jurisdiction) || known.jurisdiction;
  return locationLabel(region, jurisdiction);
}

function locationLabel(region: string | null, jurisdiction: string | null): string | null {
  const regionKey = region?.trim().toLowerCase() ?? "";
  if (regionKey) return regionLabels[regionKey] ?? regionKey.toUpperCase();
  const jurisdictionKey = jurisdiction?.trim().toLowerCase() ?? "";
  if (jurisdictionKey) return jurisdictionLabels[jurisdictionKey] ?? jurisdictionKey.toUpperCase();
  return null;
}

function ReadsCell({ loading, value }: { loading: boolean; value: { total: number; bars: number[] } | null | undefined }) {
  if (loading) {
    return (
      <span className="inline-flex items-center gap-2">
        <Skeleton className="h-4 w-10" />
        <Skeleton className="h-4 w-16" />
      </span>
    );
  }
  if (!value) return <Unavailable />;
  const empty = value.total === 0;
  return (
    <span className="inline-flex items-center gap-2">
      <span className={`w-11 text-[13px] font-medium ${empty ? "text-kumo-subtle" : "text-kumo-default"}`}>{formatCount(value.total)}</span>
      <MiniBars bars={value.bars} empty={empty} />
    </span>
  );
}

function Metric({ loading, value, format }: { loading: boolean; value: number | null; format: (value: number) => string }) {
  if (loading) return <Skeleton className="h-4 w-12" />;
  if (value == null) return <Unavailable />;
  return format(value);
}

function LocationCell({ loading, value }: { loading: boolean; value: string | null }) {
  if (loading) return <Skeleton className="h-4 w-14" />;
  if (!value) return <Unavailable />;
  return (
    <span className="inline-flex items-center gap-1.5 text-kumo-subtle">
      <GlobeIcon size={12} />
      {value}
    </span>
  );
}

function MiniBars({ bars, empty }: { bars: number[]; empty: boolean }) {
  const max = Math.max(...bars, 1);
  const shown = bars.length > 0 ? bars : Array.from({ length: 10 }, () => 0);
  return (
    <span className="inline-flex h-4 items-end gap-0.5" aria-hidden>
      {shown.map((value, index) => (
        <span
          key={index}
          className={`w-[5px] rounded-[1px] ${empty ? "bg-kumo-fill" : "bg-kumo-info/70"}`}
          style={{ height: empty ? 3 : Math.max(3, Math.round((value / max) * 16)) }}
        />
      ))}
    </span>
  );
}

function formatCount(value: number): string {
  if (value < 1000) return String(value);
  if (value < 1_000_000) return `${trimCount(value / 1000)}K`;
  if (value < 1_000_000_000) return `${trimCount(value / 1_000_000)}M`;
  return `${trimCount(value / 1_000_000_000)}B`;
}

function trimCount(value: number): string {
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return value.toFixed(digits).replace(/\.0+$/, "").replace(/(\.\d)0$/, "$1");
}

function Unavailable() {
  return (
    <Text variant="secondary" size="sm">
      Unavailable
    </Text>
  );
}

function CopyCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="inline-flex items-center gap-2 border border-kumo-line bg-kumo-base px-2.5 py-1.5 font-mono text-xs text-kumo-default"
      onClick={() => {
        void navigator.clipboard.writeText(command).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      $ {command}
      <CopyIcon size={13} className="text-kumo-subtle" />
      <span className="sr-only">{copied ? "Copied" : "Copy command"}</span>
    </button>
  );
}

function shortId(id: string): string {
  if (id.length <= 10) return id;
  return `${id.slice(0, 4)}\u2026${id.slice(-4)}`;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "Unavailable";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

function notice(code: string): string {
  if (!code) return "";
  if (code === "d1_unauthorized") return "Cloudflare refused the table query. The connect grant needs D1 read on this account.";
  if (code === "d1_write_unauthorized") return "Cloudflare refused the write. Reconnect so the grant includes D1 write.";
  if (code === "invalid_value") return "A value does not match its column type.";
  if (code === "not_connected") return "Connect Cloudflare and choose a Worker.";
  if (code === "worker_not_selected") return "Choose a Worker on the Connect screen.";
  if (code === "table_not_found") return "That table is not on this database.";
  return code;
}
