import { Badge } from "@cloudflare/kumo/components/badge";
import { Button, LinkButton } from "@cloudflare/kumo/components/button";
import { InputGroup } from "@cloudflare/kumo/components/input-group";
import { Select } from "@cloudflare/kumo/components/select";
import { Table } from "@cloudflare/kumo/components/table";
import { Tabs } from "@cloudflare/kumo/components/tabs";
import { Text } from "@cloudflare/kumo/components/text";
import { BroadcastIcon, CodeIcon, CopyIcon, CubeIcon, HardDrivesIcon, ImageIcon, MagnifyingGlassIcon, PlusIcon, TerminalIcon } from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import { connectStorageBuckets, type StorageBucket, type StorageCatalog } from "../connect-api.ts";
import { Panel, Skeleton } from "./overview/parts.tsx";
import { ErrorText } from "./page.tsx";
import { BucketBrowser, LoadingCells, UnavailableCell } from "./storage/browser.tsx";

type StorageTab = "r2" | "images" | "stream" | "objects";

const tabs: { id: StorageTab; label: string; create: string; noun: string; empty: string }[] = [
  { id: "r2", label: "R2 buckets", create: "Create bucket", noun: "buckets", empty: "No R2 buckets on the primary Worker." },
  { id: "images", label: "Images", create: "Create image", noun: "images", empty: "" },
  { id: "stream", label: "Stream", create: "Create video", noun: "videos", empty: "" },
  { id: "objects", label: "Durable Objects", create: "Create namespace", noun: "namespaces", empty: "" },
];

export function Storage({ cloudOrigin, bucket, search = "" }: { cloudOrigin: string; bucket?: string; search?: string }) {
  if (bucket) return <BucketBrowser cloudOrigin={cloudOrigin} name={bucket} search={search} />;
  return <StorageList cloudOrigin={cloudOrigin} />;
}

function StorageList({ cloudOrigin }: { cloudOrigin: string }) {
  const [catalog, setCatalog] = useState<StorageCatalog | null>(null);
  const [tab, setTab] = useState<StorageTab>("r2");
  const [listError, setListError] = useState("");
  const [loadingList, setLoadingList] = useState(false);
  const [query, setQuery] = useState("");
  const [worker, setWorker] = useState("any");
  const selected = tabs.find((item) => item.id === tab) ?? tabs[0]!;
  const live = tab === "r2";

  useEffect(() => {
    if (!cloudOrigin) return;
    let cancelled = false;
    setListError("");
    setLoadingList(true);
    void connectStorageBuckets(cloudOrigin)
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

  const rows = catalog?.buckets ?? [];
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

  const empty = live && !loadingList && rows.length === 0;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex max-w-2xl flex-col gap-1">
          <Text variant="heading" size="lg" as="h1">
            Storage
          </Text>
          <Text variant="secondary">
            R2 buckets bound to the primary Worker. Images, Stream, and Durable Objects are not connected yet.
          </Text>
        </div>
        {live ? (
          <Button variant="primary" icon={<PlusIcon />} onClick={() => undefined}>
            {selected.create}
          </Button>
        ) : null}
      </div>

      <Tabs
        variant="underline"
        value={tab}
        onValueChange={(value) => {
          if (!tabs.some((item) => item.id === value)) return;
          setTab(value as StorageTab);
          setWorker("any");
          setQuery("");
        }}
        tabs={tabs.map((item) => ({
          value: item.id,
          label: (
            <span className="inline-flex items-center gap-2">
              {item.label}
              {item.id === "r2" && loadingList ? <Skeleton className="h-4 w-5" /> : item.id === "r2" && rows.length > 0 ? <Badge variant="secondary">{rows.length}</Badge> : null}
            </span>
          ),
        }))}
      />

      {live ? (
        <R2List
          rows={rows}
          visible={visible}
          workers={workers}
          query={query}
          worker={worker}
          loading={loadingList}
          error={listError}
          empty={empty}
          source={catalog?.source ?? "bindings"}
          metrics={catalog?.metrics ?? "unavailable"}
          onQuery={setQuery}
          onWorker={setWorker}
        />
      ) : (
        <StubPanel tab={tab} />
      )}
    </div>
  );
}

function R2List({
  rows,
  visible,
  workers,
  query,
  worker,
  loading,
  error,
  empty,
  source,
  metrics,
  onQuery,
  onWorker,
}: {
  rows: StorageBucket[];
  visible: StorageBucket[];
  workers: string[];
  query: string;
  worker: string;
  loading: boolean;
  error: string;
  empty: boolean;
  source: StorageCatalog["source"];
  metrics: StorageCatalog["metrics"];
  onQuery: (value: string) => void;
  onWorker: (value: string) => void;
}) {
  return (
    <>
      {empty || (error && rows.length === 0 && !loading) ? null : (
        <div className="flex flex-wrap items-center gap-2">
          <InputGroup size="sm" className="w-full max-w-xs">
            <InputGroup.Addon align="start">
              <MagnifyingGlassIcon size={14} />
            </InputGroup.Addon>
            <InputGroup.Input
              value={query}
              placeholder="Search buckets by name"
              aria-label="Search buckets"
              onChange={(event) => onQuery(event.target.value)}
            />
          </InputGroup>
          <Select
            size="sm"
            aria-label="Bindings"
            value={worker}
            placeholder="Bindings: Any Worker"
            items={[{ label: "Any Worker", value: "any" }, ...workers.map((script) => ({ label: script, value: script }))]}
            onValueChange={(value) => onWorker(value || "any")}
            renderValue={(value) => `Bindings: ${value === "any" ? "Any Worker" : value}`}
          />
          <Text variant="secondary" size="sm">
            Sorted by name
          </Text>
        </div>
      )}

      <Panel>
        {!loading && empty ? (
          <div className="flex max-w-lg flex-col gap-1 p-6">
            <Text bold>No R2 buckets bound</Text>
            <Text variant="secondary" size="sm">
              {error ? notice(error) : source === "unauthorized" ? "Reconnect Cloudflare to read R2." : "No R2 buckets on the primary Worker."}
            </Text>
          </div>
        ) : (
          <div className="overflow-x-auto" aria-busy={loading}>
            <Table>
              <Table.Header>
                <Table.Row>
                  <Table.Head>Bucket</Table.Head>
                  <Table.Head>Bindings</Table.Head>
                  <Table.Head>Requests · 24h</Table.Head>
                  <Table.Head>Objects</Table.Head>
                  <Table.Head>Size</Table.Head>
                  <Table.Head>Access</Table.Head>
                  <Table.Head>
                    <span className="sr-only">Browse</span>
                  </Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {loading ? (
                  Array.from({ length: 4 }, (_, index) => (
                    <Table.Row key={index}>
                      <Table.Cell>
                        <Skeleton className="h-4 w-40" />
                      </Table.Cell>
                      <Table.Cell>
                        <Skeleton className="h-4 w-24" />
                      </Table.Cell>
                      <LoadingCells />
                      <Table.Cell />
                    </Table.Row>
                  ))
                ) : error && rows.length === 0 ? (
                  <Table.Row>
                    <Table.Cell colSpan={7}>
                      <Text variant="secondary" size="sm">
                        {notice(error)}
                      </Text>
                    </Table.Cell>
                  </Table.Row>
                ) : visible.length === 0 ? (
                  <Table.Row>
                    <Table.Cell colSpan={7}>
                      <Text variant="secondary" size="sm">
                        No buckets match this search.
                      </Text>
                    </Table.Cell>
                  </Table.Row>
                ) : (
                  visible.map((bucket) => (
                    <Table.Row key={bucket.id}>
                      <Table.Cell>
                        <span className="flex min-w-0 items-center gap-3">
                          <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-kumo-fill text-kumo-subtle">
                            <HardDrivesIcon size={14} />
                          </span>
                          <span className="flex min-w-0 flex-col">
                            <span className="truncate text-[13px] font-medium text-kumo-default">{bucket.name || bucket.id}</span>
                            <span className="font-mono text-xs text-kumo-subtle">{bucketMeta(bucket)}</span>
                          </span>
                        </span>
                      </Table.Cell>
                      <Table.Cell>
                        <BoundTo scripts={bucket.scripts} />
                      </Table.Cell>
                      <Table.Cell>{metric(bucket.requests24h, formatCount)}</Table.Cell>
                      <Table.Cell>{metric(bucket.objectCount, formatCount)}</Table.Cell>
                      <Table.Cell>{metric(bucket.payloadSize, formatBytes)}</Table.Cell>
                      <Table.Cell>{bucket.access ? <Text size="sm">{bucket.access}</Text> : <UnavailableCell />}</Table.Cell>
                      <Table.Cell>
                        <LinkButton href={bucketHref(bucket)} variant="primary" size="sm" icon={<HardDrivesIcon />}>
                          Browse objects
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
        <Text variant="secondary" size="sm">
          {loading ? "Loading" : `${visible.length} of ${rows.length} buckets · sorted by name`}
        </Text>
      )}
      <ErrorText>{rows.length > 0 ? notice(error) : ""}</ErrorText>

      <Panel className="flex flex-wrap items-center gap-3.5 bg-kumo-recessed p-4">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-kumo-fill text-kumo-subtle">
          <TerminalIcon size={14} />
        </span>
        <span className="flex min-w-48 flex-1 flex-col gap-0.5">
          <Text size="sm" bold>
            Don&apos;t see your bucket?
          </Text>
          <Text variant="secondary" size="xs">
            {source === "unauthorized"
              ? "Reconnect Cloudflare so the grant includes R2 read. Until then this list is the primary Worker's bindings only."
              : "This list is the primary Worker's R2 bindings, not the account catalog. Other buckets in the account will not appear."}
          </Text>
        </span>
        <CopyCommand command="npx wrangler r2 bucket list" />
      </Panel>
    </>
  );
}

function StubPanel({ tab }: { tab: Exclude<StorageTab, "r2"> }) {
  const copy = {
    images: {
      title: "Images is not connected",
      icon: ImageIcon,
      body: "Cloudflare Images is one account catalog, not a named binding. Listing images needs the Images API and a new connect scope. The Workers Images binding does not name a library.",
    },
    stream: {
      title: "Stream is not connected",
      icon: BroadcastIcon,
      body: "This tab is Cloudflare Stream video, not K2. K2 is an event log and stays off this page. Videos are account resources. A Stream binding does not name a video.",
    },
    objects: {
      title: "Durable Objects is not connected",
      icon: CubeIcon,
      body: "Durable Objects are stateful compute with their own storage. The scan only has a class name, not a namespace id, so this list cannot be built from bindings yet.",
    },
  }[tab];
  const Icon = copy.icon;
  return (
    <Panel>
      <div className="flex max-w-xl flex-col gap-2 p-6">
        <span className="flex size-8 items-center justify-center rounded-md bg-kumo-fill text-kumo-subtle">
          <Icon size={14} />
        </span>
        <Text bold>{copy.title}</Text>
        <Text variant="secondary" size="sm">
          {copy.body}
        </Text>
      </div>
    </Panel>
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

function bucketHref(bucket: StorageBucket): string {
  const params = new URLSearchParams();
  if (bucket.jurisdiction && bucket.jurisdiction !== "default") params.set("jurisdiction", bucket.jurisdiction);
  const query = params.toString();
  return `/storage/r2/${encodeURIComponent(bucket.name)}${query ? `?${query}` : ""}`;
}

function bucketMeta(bucket: StorageBucket): string {
  const parts = [bucket.location?.toUpperCase(), bucket.storageClass].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : bucket.name;
}

function metric(value: number | null, format: (value: number) => string) {
  return value === null ? <UnavailableCell /> : <Text size="sm">{format(value)}</Text>;
}

function formatCount(value: number): string {
  return value.toLocaleString();
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let size = value / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size >= 10 ? size.toFixed(0) : size.toFixed(1)} ${units[unit]}`;
}

function storedLabel(rows: StorageBucket[], metrics: StorageCatalog["metrics"]): string {
  if (metrics !== "ok") return "Account storage is unavailable.";
  const known = rows.filter((row) => row.payloadSize !== null);
  if (known.length === 0) return "Account storage is unavailable.";
  const total = known.reduce((sum, row) => sum + (row.payloadSize ?? 0), 0);
  return `Stored ${formatBytes(total)}`;
}

function notice(code: string): string {
  if (!code) return "";
  if (code === "not_connected") return "Connect Cloudflare and choose a Worker.";
  if (code === "worker_not_selected") return "Choose a Worker on the Connect screen.";
  return code;
}
