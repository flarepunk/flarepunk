import { Text } from "@cloudflare/kumo/components/text";
import { GlobeIcon, InfoIcon, PlusIcon } from "@phosphor-icons/react";
import { useEffect, useState, type ReactNode } from "react";
import {
  connectHostDnsCreate,
  connectHostDnsDelete,
  connectHostDnsList,
  connectHostDnsUpdate,
  connectHostSubdomain,
  type HostDnsDraft,
  type HostDnsRecord,
  type HostDnsType,
} from "../../service-apis/host.ts";
import {
  DEFAULT_DNS_TYPES,
  hostKind,
  hostOf,
  inspectorRoute,
  isSubdomainRow,
  subdomainAction,
  zoneCards,
  type DnsFilter,
  type ZoneCardModel,
} from "./edge-model.ts";
import { useInspectorSelection } from "./inspector.tsx";
import type { Route } from "./model.ts";
import { Panel, Skeleton, StatusDot } from "./parts.tsx";
import { ConfirmDialog, FormDialog, KebabMenu } from "./service-panes/modal-shell.tsx";
import { SelectField } from "./service-panes/shared.tsx";

const HOST_GRID = "grid grid-cols-[minmax(14rem,1.5fr)_8rem_minmax(7rem,1fr)_6.5rem_2.75rem] items-center gap-3";
const DNS_GRID = "grid grid-cols-[4.5rem_minmax(8rem,1fr)_minmax(10rem,1.3fr)_6.5rem_2rem] items-center gap-3";
const COL = "font-mono text-[10px] font-normal uppercase tracking-[0.08em] text-hyper-muted";
// Header + tabs sit outside this. Body stays this tall so Hosts / DNS / filter never resize the card.
const CARD_BODY = "flex h-[20.5rem] min-h-0 flex-col";
const DNS_TYPES: HostDnsType[] = ["A", "AAAA", "CNAME", "TXT", "MX", "NS", "CAA"];
const TTL_OPTIONS = [
  { value: 1, label: "Auto" },
  { value: 60, label: "1 min" },
  { value: 300, label: "5 min" },
  { value: 1800, label: "30 min" },
  { value: 3600, label: "1 hour" },
  { value: 86400, label: "1 day" },
];

export function EdgeSecuritySection({
  routes,
  view,
  cloudOrigin,
  preview,
  onRefresh,
}: {
  routes: Route[];
  view: "production" | "preview";
  cloudOrigin: string;
  preview: boolean;
  onRefresh?: () => void;
}) {
  const cards = zoneCards(routes);
  return (
    <section id="overview-routes" className="flex flex-col gap-3.5 scroll-mt-6">
      <Text variant="heading" as="h2">
        Domains
      </Text>
      {preview ? <p className="text-[12px] leading-snug text-hyper-warning">Settings are read-only in preview.</p> : null}
      {cards.length === 0 ? (
        <Panel>
          <div className="px-4 py-4">
            <Text variant="secondary" size="sm">
              {view === "preview" ? "No preview host reported for this branch." : "No domains or routes reported."}
            </Text>
          </div>
        </Panel>
      ) : (
        cards.map((card) => (
          <ZoneCard key={card.key} card={card} cloudOrigin={cloudOrigin} preview={preview} onRefresh={onRefresh} />
        ))
      )}
    </section>
  );
}

export function EdgeSecuritySkeleton({ preview }: { preview: boolean }) {
  return (
    <section className="flex flex-col gap-3.5">
      <Skeleton className="h-6 w-28" />
      {preview ? <Skeleton className="h-4 w-64" /> : null}
      <Panel>
        <div className="flex items-center gap-2.5 border-b border-kumo-line px-4 py-3.5">
          <Skeleton className="size-4" />
          <Skeleton className="h-4 w-28" />
          <Skeleton className="h-3 w-14" />
          <span className="flex-1" />
          <Skeleton className="h-4 w-12" />
          <Skeleton className="h-4 w-10" />
        </div>
        <div className="flex h-[20.5rem] flex-col gap-3 p-4">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-5/6" />
        </div>
      </Panel>
    </section>
  );
}

function ZoneCard({
  card,
  cloudOrigin,
  preview,
  onRefresh,
}: {
  card: ZoneCardModel;
  cloudOrigin: string;
  preview: boolean;
  onRefresh?: () => void;
}) {
  const inspector = useInspectorSelection();
  const [tab, setTab] = useState<"hosts" | "dns">("hosts");
  const [records, setRecords] = useState<HostDnsRecord[] | null>(null);
  const [dnsStatus, setDnsStatus] = useState<"idle" | "loading" | "ready" | "error">(card.zoneId ? "loading" : "idle");
  const [notice, setNotice] = useState("");
  const [tick, setTick] = useState(0);
  const [filter, setFilter] = useState<DnsFilter>("all");
  const [dialog, setDialog] = useState<{ mode: "add" } | { mode: "edit"; record: HostDnsRecord } | { mode: "delete"; record: HostDnsRecord } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [modalNotice, setModalNotice] = useState("");
  const [toggleBusy, setToggleBusy] = useState("");
  const writesAllowed = preview === false && cloudOrigin !== "" && card.zoneId !== "";
  const zoneHost = card.zoneName || card.hosts[0]?.address || card.extras[0]?.address || "";
  const open = inspectorRoute(card);

  useEffect(() => {
    if (!cloudOrigin || !card.zoneId || !zoneHost) {
      setRecords(null);
      setDnsStatus("idle");
      return;
    }
    const controller = new AbortController();
    setDnsStatus((current) => (current === "ready" ? "ready" : "loading"));
    setNotice("");
    void connectHostDnsList(cloudOrigin, hostOf(zoneHost), card.zoneId, controller.signal)
      .then((row) => {
        if (controller.signal.aborted) return;
        setRecords(row.records);
        setDnsStatus("ready");
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
        setDnsStatus("error");
      });
    return () => controller.abort();
  }, [cloudOrigin, card.zoneId, zoneHost, tick]);

  async function saveSubdomain(route: Route, next: boolean) {
    const script = route.target.trim();
    if (preview || !cloudOrigin || !script || toggleBusy) return;
    const action = subdomainAction(route);
    setToggleBusy(`${action}:${route.address}`);
    setNotice("");
    try {
      await connectHostSubdomain(cloudOrigin, hostOf(route.address), script, action, next);
      onRefresh?.();
    } catch (reason: unknown) {
      setNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
    } finally {
      setToggleBusy("");
    }
  }

  async function saveRecord(draft: HostDnsDraft) {
    if (!writesAllowed || busy) return;
    setBusy(true);
    setModalNotice("");
    try {
      if (dialog?.mode === "edit" && dialog.record.id) {
        const result = await connectHostDnsUpdate(cloudOrigin, hostOf(zoneHost), card.zoneId, dialog.record.id, draft);
        setRecords((current) => upsertRecord(current, result.record));
      } else {
        const result = await connectHostDnsCreate(cloudOrigin, hostOf(zoneHost), card.zoneId, draft);
        setRecords((current) => upsertRecord(current, result.record));
      }
      setDialog(null);
    } catch (reason: unknown) {
      setModalNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
    } finally {
      setBusy(false);
    }
  }

  async function deleteRecord() {
    if (!writesAllowed || busy || dialog?.mode !== "delete" || !dialog.record.id) return;
    setBusy(true);
    setModalNotice("");
    try {
      const id = dialog.record.id;
      await connectHostDnsDelete(cloudOrigin, hostOf(zoneHost), card.zoneId, id);
      setRecords((current) => (current ?? []).filter((row) => row.id !== id));
      setDialog(null);
    } catch (reason: unknown) {
      setModalNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
    } finally {
      setBusy(false);
    }
  }

  async function toggleProxied(record: HostDnsRecord, next: boolean) {
    if (!writesAllowed || !record.id || !record.type || toggleBusy) return;
    const type = record.type as HostDnsType;
    if (!DEFAULT_DNS_TYPES.has(type)) return;
    const previous = records;
    setRecords((current) => (current ?? []).map((row) => (row.id === record.id ? { ...row, proxied: next, ttl: next ? 1 : row.ttl } : row)));
    setToggleBusy(record.id);
    setNotice("");
    try {
      const result = await connectHostDnsUpdate(cloudOrigin, hostOf(zoneHost), card.zoneId, record.id, {
        type,
        name: record.name,
        content: record.content ?? "",
        ttl: next ? 1 : record.ttl && record.ttl >= 60 ? record.ttl : 1,
        proxied: next,
        priority: record.priority ?? undefined,
      });
      setRecords((current) => upsertRecord(current, result.record));
    } catch (reason: unknown) {
      setRecords(previous);
      setNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
    } finally {
      setToggleBusy("");
    }
  }

  return (
    <Panel>
      <div className="flex flex-wrap items-end gap-3 border-b border-kumo-line">
        {open ? (
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-2.5 px-4 py-3.5 text-left"
            onClick={() => inspector?.select({ type: "route", address: open.address, env: open.env, routeType: open.type })}
          >
            <GlobeIcon size={15} className="shrink-0 text-hyper-subtle" aria-hidden />
            <span className="truncate font-mono text-[16px] font-semibold text-hyper-primary">{card.zoneName || open.address}</span>
            {card.status ? <ZoneStatus status={card.status} /> : null}
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2.5 px-4 py-3.5">
            <GlobeIcon size={15} className="shrink-0 text-hyper-subtle" aria-hidden />
            <span className="truncate font-mono text-[16px] font-semibold text-hyper-ink">{card.zoneName}</span>
            {card.status ? <ZoneStatus status={card.status} /> : null}
          </div>
        )}
        <nav aria-label="Zone card tabs" className="flex h-[52px] items-end gap-5 pr-4">
          <CardTab label="Hosts" current={tab === "hosts"} onClick={() => setTab("hosts")} />
          <CardTab label="DNS" current={tab === "dns"} onClick={() => setTab("dns")} />
        </nav>
      </div>
      {notice ? (
        <div className="border-b border-kumo-line px-4 py-3">
          <p className="text-[12px] text-hyper-danger">
            {notice}{" "}
            <button type="button" className="font-medium text-hyper-primary" onClick={() => setTick((value) => value + 1)}>
              Retry
            </button>
          </p>
        </div>
      ) : null}
      <div className={CARD_BODY}>
        {tab === "hosts" ? (
          <HostsTable
            rows={[...card.hosts, ...card.extras]}
            preview={preview}
            toggleBusy={toggleBusy}
            onToggle={(row, next) => void saveSubdomain(row, next)}
          />
        ) : (
          <DnsTable
            records={records}
            loading={dnsStatus === "loading" && records == null}
            filter={filter}
            onFilter={setFilter}
            writesAllowed={writesAllowed}
            toggleBusy={toggleBusy}
            onAdd={() => {
              setModalNotice("");
              setDialog({ mode: "add" });
            }}
            onEdit={(record) => {
              setModalNotice("");
              setDialog({ mode: "edit", record });
            }}
            onDelete={(record) => {
              setModalNotice("");
              setDialog({ mode: "delete", record });
            }}
            onProxied={(record, next) => void toggleProxied(record, next)}
          />
        )}
      </div>
      {dialog?.mode === "add" || dialog?.mode === "edit" ? (
        <DnsRecordDialog
          zoneName={card.zoneName || zoneHost}
          record={dialog.mode === "edit" ? dialog.record : null}
          busy={busy}
          notice={modalNotice}
          onClose={() => (busy ? undefined : setDialog(null))}
          onSubmit={(draft) => void saveRecord(draft)}
        />
      ) : null}
      {dialog?.mode === "delete" ? (
        <ConfirmDialog
          title="Delete DNS record?"
          subtitle={`${dialog.record.type ?? "Record"} ${dialog.record.name} will be removed from ${card.zoneName || zoneHost}.`}
          busy={busy}
          notice={modalNotice}
          onClose={() => (busy ? undefined : setDialog(null))}
          onConfirm={() => void deleteRecord()}
        />
      ) : null}
    </Panel>
  );
}

function HostsTable({
  rows,
  preview,
  toggleBusy,
  onToggle,
}: {
  rows: Route[];
  preview: boolean;
  toggleBusy: string;
  onToggle: (route: Route, next: boolean) => void;
}) {
  const inspector = useInspectorSelection();
  return (
    <TableScroll>
      <div className="min-w-[44rem]">
        <div className={`sticky top-0 z-10 bg-kumo-base ${HOST_GRID} px-4 pb-1.5 pt-2.5`}>
          <span className={COL}>Host</span>
          <span className={COL}>Kind</span>
          <span className={COL}>Goes to</span>
          <span className={COL}>Env</span>
          <span className={COL} />
        </div>
        {rows.length === 0 ? (
          <TableEmpty>No domains or routes reported.</TableEmpty>
        ) : (
          <ul>
            {rows.map((route) => {
              const toggle = isSubdomainRow(route);
              const action = subdomainAction(route);
              const busy = toggleBusy === `${action}:${route.address}`;
              return (
                <li key={`${route.env}-${route.type}-${route.address}`} className="border-t border-kumo-line">
                  <div className={`relative ${HOST_GRID} w-full px-4 py-3 ${route.enabled ? "" : "opacity-45"}`}>
                    <button
                      type="button"
                      className="absolute inset-0 z-[1]"
                      aria-label={`Inspect ${route.address}`}
                      onClick={() => inspector?.select({ type: "route", address: route.address, env: route.env, routeType: route.type })}
                    />
                    <span className="pointer-events-none relative truncate font-mono text-[12px] text-hyper-ink">{route.address}</span>
                    <span className="pointer-events-none relative text-[12px] text-hyper-subtle">{hostKind(route)}</span>
                    <span className="pointer-events-none relative truncate font-mono text-[11px] text-hyper-primary">{route.target}</span>
                    <span className="pointer-events-none relative">
                      <EnvBadge value={route.env} />
                    </span>
                    <span className="relative z-[2] flex justify-end">
                      {toggle ? (
                        <button
                          type="button"
                          role="switch"
                          aria-checked={route.enabled}
                          aria-label={`Enable ${route.address}`}
                          disabled={preview || !route.target || busy}
                          className="defaults-switch"
                          onClick={(event) => {
                            event.stopPropagation();
                            onToggle(route, !route.enabled);
                          }}
                        />
                      ) : null}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </TableScroll>
  );
}

function DnsTable({
  records,
  loading,
  filter,
  onFilter,
  writesAllowed,
  toggleBusy,
  onAdd,
  onEdit,
  onDelete,
  onProxied,
}: {
  records: HostDnsRecord[] | null;
  loading: boolean;
  filter: DnsFilter;
  onFilter: (filter: DnsFilter) => void;
  writesAllowed: boolean;
  toggleBusy: string;
  onAdd: () => void;
  onEdit: (record: HostDnsRecord) => void;
  onDelete: (record: HostDnsRecord) => void;
  onProxied: (record: HostDnsRecord, next: boolean) => void;
}) {
  const counts = countTypes(records ?? []);
  const visible = visibleRecords(records ?? [], filter);
  const empty =
    records == null
      ? "Not reported by Cloudflare"
      : filter === "all" || filter === "default"
        ? "No records."
        : `No ${filter} records.`;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-kumo-line px-4 py-2.5">
        <SelectField compact label="Record type" value={filter} onChange={(next) => onFilter(next as DnsFilter)}>
          <option value="all">All{counts.all ? ` (${counts.all})` : ""}</option>
          <option value="default">A / AAAA / CNAME{counts.default ? ` (${counts.default})` : ""}</option>
          {DNS_TYPES.map((type) => (
            <option key={type} value={type}>
              {type}
              {counts[type] ? ` (${counts[type]})` : ""}
            </option>
          ))}
        </SelectField>
        <span className="flex-1" />
        <button type="button" className="fp-btn fp-btn-primary fp-btn-sm" disabled={!writesAllowed} onClick={onAdd}>
          <PlusIcon size={13} />
          Add record
        </button>
      </div>
      <TableScroll>
        <div className="min-w-[44rem]">
          <div className={`sticky top-0 z-10 bg-kumo-base ${DNS_GRID} px-4 pb-1.5 pt-2.5`}>
            <span className={COL}>Type</span>
            <span className={COL}>Name</span>
            <span className={COL}>Content</span>
            <span className={COL}>Proxied</span>
            <span className={COL} />
          </div>
          {loading ? (
            <ul aria-busy="true">
              {[1, 2, 3, 4, 5, 6].map((key) => (
                <li key={key} className={`${DNS_GRID} border-t border-kumo-line px-4 py-3`}>
                  <Skeleton className="h-3 w-10" />
                  <Skeleton className="h-3 w-28" />
                  <Skeleton className="h-3 w-36" />
                  <Skeleton className="h-3 w-10" />
                  <span />
                </li>
              ))}
            </ul>
          ) : visible.length === 0 ? (
            <TableEmpty>{empty}</TableEmpty>
          ) : (
            <ul>
              {visible.map((record) => {
                const key = record.id ?? `${record.type}-${record.name}-${record.content}`;
                const canProxy = record.type != null && DEFAULT_DNS_TYPES.has(record.type);
                return (
                  <li key={key} className="border-t border-kumo-line">
                    <div className={`${DNS_GRID} w-full px-4 py-3`}>
                      <span className="font-mono text-[11px] text-hyper-ink">{record.type ?? "—"}</span>
                      <span className="truncate font-mono text-[12px] text-hyper-ink">{record.name}</span>
                      <span className="truncate font-mono text-[11px] text-hyper-subtle" title={record.content ?? undefined}>
                        {record.content ?? "—"}
                      </span>
                      <span>
                        {canProxy ? (
                          writesAllowed ? (
                            <button
                              type="button"
                              role="switch"
                              aria-checked={record.proxied === true}
                              aria-label={`Proxy ${record.name}`}
                              disabled={toggleBusy === record.id}
                              className="defaults-switch"
                              onClick={() => onProxied(record, record.proxied !== true)}
                            />
                          ) : (
                            <ProxiedBadge on={record.proxied === true} />
                          )
                        ) : (
                          <span className="text-[11px] text-hyper-muted">—</span>
                        )}
                      </span>
                      <span className="flex justify-end">
                        {writesAllowed && record.id ? (
                          <KebabMenu
                            label={`Actions for ${record.name}`}
                            items={[
                              { label: "Edit…", onClick: () => onEdit(record) },
                              { label: "Delete…", danger: true, onClick: () => onDelete(record) },
                            ]}
                          />
                        ) : null}
                      </span>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </TableScroll>
    </div>
  );
}

function TableScroll({ children }: { children: ReactNode }) {
  return <div className="min-h-0 flex-1 overflow-auto">{children}</div>;
}

function TableEmpty({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-[12rem] items-center border-t border-kumo-line px-4">
      <Text variant="secondary" size="sm">
        {children}
      </Text>
    </div>
  );
}

function DnsRecordDialog({
  zoneName,
  record,
  busy,
  notice,
  onClose,
  onSubmit,
}: {
  zoneName: string;
  record: HostDnsRecord | null;
  busy: boolean;
  notice: string;
  onClose: () => void;
  onSubmit: (draft: HostDnsDraft) => void;
}) {
  const [type, setType] = useState<HostDnsType>((record?.type as HostDnsType) || "A");
  const [ttl, setTtl] = useState(record?.ttl && record.ttl >= 60 ? record.ttl : 1);
  const [name, setName] = useState(record?.name || zoneName);
  const [content, setContent] = useState(record?.content || "");
  const [proxied, setProxied] = useState(record?.proxied !== false);
  const [priority, setPriority] = useState(record?.priority != null ? String(record.priority) : "1");
  const canProxy = DEFAULT_DNS_TYPES.has(type);
  const nsMx = type === "NS" || type === "MX";
  return (
    <FormDialog
      title={record ? "Edit DNS record" : "Add DNS record"}
      subtitle={`${zoneName} · records apply zone-wide`}
      busy={busy}
      submitLabel="Save record"
      submitDisabled={!name.trim() || !content.trim() || (type === "MX" && priority.trim() === "")}
      notice={notice}
      onClose={onClose}
      onSubmit={() =>
        onSubmit({
          type,
          name: name.trim(),
          content: content.trim(),
          ttl: canProxy && proxied ? 1 : ttl,
          proxied: canProxy && proxied,
          priority: type === "MX" ? Number(priority) : undefined,
        })
      }
    >
      <div className="grid grid-cols-2 gap-3">
        <SelectField label="Type" value={type} onChange={(next) => setType(next as HostDnsType)}>
          {DNS_TYPES.map((item) => (
            <option key={item} value={item}>
              {item}
            </option>
          ))}
        </SelectField>
        <SelectField
          label="TTL"
          value={String(canProxy && proxied ? 1 : ttl)}
          disabled={canProxy && proxied}
          onChange={(next) => setTtl(Number(next))}
        >
          {TTL_OPTIONS.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label}
            </option>
          ))}
        </SelectField>
      </div>
      <label className="flex flex-col gap-1.5">
        <span className="text-[12px] font-medium text-hyper-ink">Name</span>
        <input
          className="h-[34px] w-full bg-hyper-canvas px-2.5 font-mono text-[13px] text-hyper-ink outline outline-1 -outline-offset-1 outline-hyper-ring"
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <label className="flex flex-col gap-1.5">
        <span className="text-[12px] font-medium text-hyper-ink">Content</span>
        <input
          className="h-[34px] w-full bg-hyper-canvas px-2.5 font-mono text-[13px] text-hyper-ink outline outline-1 -outline-offset-1 outline-hyper-ring"
          value={content}
          onChange={(event) => setContent(event.target.value)}
        />
      </label>
      {type === "MX" ? (
        <label className="flex flex-col gap-1.5">
          <span className="text-[12px] font-medium text-hyper-ink">Priority</span>
          <input
            className="h-[34px] w-full bg-hyper-canvas px-2.5 font-mono text-[13px] text-hyper-ink outline outline-1 -outline-offset-1 outline-hyper-ring"
            value={priority}
            onChange={(event) => setPriority(event.target.value)}
          />
        </label>
      ) : null}
      {canProxy ? (
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[12px] font-medium text-hyper-ink">Proxied</p>
            <p className="text-[11px] text-hyper-muted">A / AAAA / CNAME only — hidden for other types</p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={proxied}
            aria-label="Proxied"
            className="defaults-switch"
            onClick={() => setProxied((value) => !value)}
          />
        </div>
      ) : null}
      <p className={`flex items-start gap-2 text-[11px] leading-[15px] ${nsMx ? "text-hyper-warning" : "text-hyper-muted"}`}>
        <InfoIcon size={13} className="mt-px shrink-0" />
        When Type is NS or MX: editing NS/MX can break resolution. Confirm to continue.
      </p>
    </FormDialog>
  );
}

function CardTab({ label, current, onClick }: { label: string; current: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      className={`flex h-full items-end border-b-2 pb-2 text-[13px] leading-none ${current ? "border-hyper-primary font-semibold text-hyper-ink" : "border-transparent font-medium text-hyper-subtle"}`}
      aria-current={current ? "page" : undefined}
      onClick={onClick}
    >
      {label}
    </button>
  );
}

function ZoneStatus({ status }: { status: string }) {
  const label = status || "Unknown";
  const active = status.toLowerCase() === "active";
  return (
    <span title={label} aria-label={label} role="img">
      <StatusDot className={active ? "bg-hyper-success" : status.toLowerCase() === "paused" ? "bg-hyper-warning" : "bg-hyper-muted"} />
    </span>
  );
}

function EnvBadge({ value }: { value: string }) {
  return (
    <span className="inline-flex bg-[#22192D] px-[6px] py-[2px] text-[10px] font-medium lowercase text-hyper-subtle outline outline-1 -outline-offset-1 outline-[#382B48]">
      {value.toLowerCase()}
    </span>
  );
}

function ProxiedBadge({ on }: { on: boolean }) {
  if (!on) return <span className="text-[11px] text-hyper-muted">DNS only</span>;
  return (
    <span className="inline-flex bg-[#C6FF0014] px-[6px] py-[2px] text-[10px] font-medium text-hyper-success outline outline-1 -outline-offset-1 outline-[#C6FF0040]">
      Proxied
    </span>
  );
}

function visibleRecords(records: HostDnsRecord[], filter: DnsFilter): HostDnsRecord[] {
  if (filter === "all") return records;
  if (filter === "default") return records.filter((row) => row.type != null && DEFAULT_DNS_TYPES.has(row.type));
  return records.filter((row) => row.type === filter);
}

function countTypes(records: HostDnsRecord[]): Record<string, number> {
  const counts: Record<string, number> = { all: records.length, default: 0 };
  for (const type of DNS_TYPES) counts[type] = 0;
  for (const row of records) {
    if (!row.type) continue;
    counts[row.type] = (counts[row.type] ?? 0) + 1;
    if (DEFAULT_DNS_TYPES.has(row.type)) counts.default += 1;
  }
  return counts;
}

function upsertRecord(current: HostDnsRecord[] | null, record: HostDnsRecord): HostDnsRecord[] {
  const rows = current ?? [];
  if (!record.id) return [...rows, record];
  const index = rows.findIndex((row) => row.id === record.id);
  if (index < 0) return [...rows, record];
  return rows.map((row, i) => (i === index ? record : row));
}

function errorCopy(code: string): string {
  if (code === "reconnect" || code === "host_unauthorized") return "Reconnect Cloudflare to read this zone.";
  if (code === "host_write_unauthorized") return "Cloudflare refused the write. Reconnect so the grant includes DNS edit.";
  if (code === "not_found") return "That DNS record is not in this zone.";
  if (code === "invalid_input") return "That value isn't valid for this record.";
  if (code === "not_connected") return "Connect Cloudflare and choose a Worker.";
  if (code === "cloudflare_request_failed") return "Couldn't load DNS from Cloudflare.";
  return "Could not save that change.";
}
