import { LinkButton } from "@cloudflare/kumo/components/button";
import { InputGroup } from "@cloudflare/kumo/components/input-group";
import { Table } from "@cloudflare/kumo/components/table";
import { Text } from "@cloudflare/kumo/components/text";
import { MagnifyingGlassIcon } from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import { connectAiBindings, type AiBindingCatalog, type AiBindingRow } from "../connect-api.ts";
import { Panel, Skeleton } from "./overview/parts.tsx";
import { UnavailableCell } from "./storage/browser.tsx";

export function Ai({
  cloudOrigin,
  resolved,
  connected,
  scriptName,
}: {
  cloudOrigin: string;
  resolved: boolean;
  connected: boolean;
  scriptName: string;
}) {
  const [catalog, setCatalog] = useState<AiBindingCatalog | null>(null);
  const [listError, setListError] = useState("");
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const needsConnect = resolved && (!connected || !scriptName);

  useEffect(() => {
    if (!resolved || needsConnect || !cloudOrigin) return;
    let cancelled = false;
    setListError("");
    setLoading(true);
    void connectAiBindings(cloudOrigin)
      .then((next) => {
        if (!cancelled) setCatalog(next);
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setCatalog(null);
          setListError(reason instanceof Error ? reason.message : "load_failed");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [cloudOrigin, needsConnect, resolved]);

  const rows = catalog?.bindings ?? [];
  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return rows.filter(
      (row) => !needle || row.script.toLowerCase().includes(needle) || row.variable.toLowerCase().includes(needle),
    );
  }, [query, rows]);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex max-w-2xl flex-col gap-1">
        <Text variant="heading" size="lg" as="h1">
          AI
        </Text>
        <Text variant="secondary">Workers AI bindings on Workers in this project. Usage is account-wide for the last 24 hours.</Text>
      </div>

      {!resolved ? null : needsConnect ? (
        <ConnectNotice />
      ) : listError ? (
        <Panel>
          <div className="flex max-w-lg flex-col gap-1 p-6">
            <Text variant="error" size="sm">
              {notice(listError)}
            </Text>
          </div>
        </Panel>
      ) : loading || !catalog ? (
        <BindingTable rows={[]} visible={[]} loading query={query} onQuery={setQuery} />
      ) : catalog.source === "no_ai_binding" || rows.length === 0 ? (
        <Panel>
          <div className="flex max-w-lg flex-col gap-1 p-6">
            <Text variant="secondary" size="sm">
              No Workers AI binding on this project's Workers.
            </Text>
          </div>
        </Panel>
      ) : (
        <BindingTable rows={rows} visible={visible} loading={false} metrics={catalog.metrics} query={query} onQuery={setQuery} />
      )}
    </div>
  );
}

function ConnectNotice() {
  return (
    <Panel>
      <div className="flex max-w-lg flex-col items-start gap-3 p-6">
        <Text variant="secondary" size="sm">
          Connect Cloudflare and choose a Worker.
        </Text>
        <LinkButton href="/connect" variant="primary">
          Connect
        </LinkButton>
      </div>
    </Panel>
  );
}

function BindingTable({
  rows,
  visible,
  loading,
  metrics = "unavailable",
  query,
  onQuery,
}: {
  rows: AiBindingRow[];
  visible: AiBindingRow[];
  loading: boolean;
  metrics?: "ok" | "unavailable";
  query: string;
  onQuery: (value: string) => void;
}) {
  return (
    <>
      <InputGroup size="sm" className="w-full max-w-xs">
        <InputGroup.Addon align="start">
          <MagnifyingGlassIcon size={14} />
        </InputGroup.Addon>
        <InputGroup.Input
          value={query}
          placeholder="Search bindings"
          aria-label="Search bindings"
          onChange={(event) => onQuery(event.target.value)}
        />
      </InputGroup>
      <Panel>
        <div className="overflow-x-auto" aria-busy={loading}>
          <Table>
            <Table.Header>
              <Table.Row>
                <Table.Head>Worker</Table.Head>
                <Table.Head>Binding</Table.Head>
                <Table.Head>Requests (24h)</Table.Head>
                <Table.Head>Tokens</Table.Head>
                <Table.Head>Neurons</Table.Head>
                <Table.Head>Top model</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {loading ? (
                Array.from({ length: 4 }, (_, index) => (
                  <Table.Row key={index}>
                    <Table.Cell>
                      <Skeleton className="h-4 w-40" />
                    </Table.Cell>
                    <Table.Cell colSpan={5} />
                  </Table.Row>
                ))
              ) : visible.length === 0 ? (
                <Table.Row>
                  <Table.Cell colSpan={6}>
                    <Text variant="secondary" size="sm">
                      No bindings match this search.
                    </Text>
                  </Table.Cell>
                </Table.Row>
              ) : (
                visible.map((row) => (
                  <Table.Row key={`${row.script}:${row.variable}`}>
                    <Table.Cell>
                      <span className="truncate text-[13px] font-medium text-kumo-default">{row.script}</span>
                    </Table.Cell>
                    <Table.Cell>
                      <span className="truncate text-[13px] text-kumo-default">{row.variable}</span>
                    </Table.Cell>
                    <Table.Cell>
                      <RequestsCell metrics={metrics} row={row} />
                    </Table.Cell>
                    <Table.Cell>
                      <StatCell metrics={metrics} value={row.tokens24h} format={formatCount} />
                    </Table.Cell>
                    <Table.Cell>
                      <StatCell metrics={metrics} value={row.neurons24h} format={formatCount} />
                    </Table.Cell>
                    <Table.Cell>
                      {row.topModel ? <span className="truncate text-[13px] text-kumo-default">{row.topModel}</span> : null}
                    </Table.Cell>
                  </Table.Row>
                ))
              )}
            </Table.Body>
          </Table>
        </div>
      </Panel>
      {loading ? null : (
        <Text variant="secondary" size="sm">
          {visible.length} of {rows.length} bindings
        </Text>
      )}
    </>
  );
}

function RequestsCell({ metrics, row }: { metrics: "ok" | "unavailable"; row: AiBindingRow }) {
  if (metrics !== "ok" || row.requests24h === null || !row.bars?.length) return <UnavailableCell />;
  const empty = row.requests24h === 0;
  return (
    <span className="inline-flex items-center gap-2">
      <span className={`w-11 text-[13px] font-medium ${empty ? "text-kumo-subtle" : "text-kumo-default"}`}>{formatCount(row.requests24h)}</span>
      <MiniBars bars={row.bars} empty={empty} />
    </span>
  );
}

function StatCell({ metrics, value, format }: { metrics: "ok" | "unavailable"; value: number | null; format: (value: number) => string }) {
  if (metrics !== "ok" || value === null) return <UnavailableCell />;
  return <Text size="sm">{format(value)}</Text>;
}

function MiniBars({ bars, empty }: { bars: number[]; empty: boolean }) {
  const shown = bars.length > 0 ? bars : Array.from({ length: 10 }, () => 0);
  const max = Math.max(...shown, 1);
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

function notice(code: string): string {
  if (code === "not_connected") return "Connect Cloudflare and choose a Worker.";
  if (code === "worker_not_selected") return "Choose a Worker on the Connect screen.";
  if (code === "cloudflare_request_failed") return "Could not list Workers AI bindings.";
  return code || "Could not list Workers AI bindings.";
}
