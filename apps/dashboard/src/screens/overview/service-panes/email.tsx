import { useEffect, useMemo, useRef, useState } from "react";
import {
  connectEmailHealth,
  connectEmailSetting,
  type EmailDnsRow,
  type EmailDomainRow,
  type EmailHealth,
  type EmailMetrics,
  type EmailSettingKey,
} from "../../../service-apis/email.ts";
import { cloudflareDashUrl } from "../dash-url.ts";
import { IdRow, NameRow, SectionHead, SelectField, SettingRow, Skeleton, StatusDot, type ServicePaneProps } from "./shared.tsx";

const CHART_SKELETON = [42, 38, 33, 28, 26, 24, 27, 34, 46, 58, 68, 72, 78, 74, 70, 73, 86, 88, 82, 68, 60, 56, 48, 44];
const DELIVERY_TARGET = 95;
const BOUNCE_TARGET = 2;
const COMPLAINT_TARGET = 0.1;

export function EmailPane({ resource, cloudOrigin, accountId, preview, productionTarget, onHeader }: ServicePaneProps) {
  const resourceId = resource.resourceId ?? "";
  const writesAllowed = preview === false && cloudOrigin !== "" && resourceId !== "";
  const [health, setHealth] = useState<EmailHealth | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);
  const [status, setStatus] = useState<"loading" | "ready" | "error">(cloudOrigin && resourceId ? "loading" : "ready");
  const [notice, setNotice] = useState("");
  const [tick, setTick] = useState(0);
  const [previewOn, setPreviewOn] = useState<boolean | null>(null);
  const [dropOn, setDropOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const hasHealth = useRef(false);
  hasHealth.current = health != null;
  const healthRef = useRef<EmailHealth | null>(null);
  healthRef.current = health;

  useEffect(() => {
    setHealth(null);
    setPicked(null);
    setSwitching(false);
    setPreviewOn(null);
    setDropOn(null);
    setNotice("");
    setStatus(cloudOrigin && resourceId ? "loading" : "ready");
  }, [cloudOrigin, resourceId]);

  useEffect(() => {
    if (!cloudOrigin || !resourceId) {
      setHealth(null);
      setStatus("ready");
      return;
    }
    const controller = new AbortController();
    if (!hasHealth.current) setStatus("loading");
    setNotice("");
    void connectEmailHealth(cloudOrigin, resourceId, picked ?? "", controller.signal)
      .then((row) => {
        if (controller.signal.aborted) return;
        setHealth(row);
        setPreviewOn(row.selected?.previewEnabled ?? null);
        setDropOn(row.selected?.dropSuppressedRecipients ?? null);
        setSwitching(false);
        setStatus("ready");
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setSwitching(false);
        setNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
        if (hasHealth.current) {
          // Keep the picker on the domain whose numbers are still on screen.
          if (healthRef.current?.selected) setPicked(healthRef.current.selected.name);
          setStatus("ready");
          return;
        }
        setHealth(null);
        setStatus("error");
      });
    return () => controller.abort();
  }, [cloudOrigin, resourceId, picked, tick]);

  // While a different domain is loading, the previous domain's numbers must not sit under the new name.
  const live = health && !switching ? health : null;
  const loading = (status === "loading" && !live) || switching;
  const domains = health?.domains ?? [];
  const domain = live?.selected ?? null;
  const metrics = live?.metrics24h ?? null;

  const bounceRate = rate(metrics?.bounced, metrics?.sent);
  const deliveryRate = rate(metrics?.delivered, metrics?.sent);
  const spamRate = rate(metrics?.complaints, metrics?.delivered);
  const dnsIssue = live?.dns?.records.some((row) => row.state === "missing" || row.state === "mismatch") ?? false;

  const header = useMemo(() => {
    if (!live) return null;
    const subtitle = domain ? `Email Sending · ${domain.name}` : "Email Sending";
    if (!live.onboarded || !domain) return { subtitle, healthTone: "warning" as const, healthLabel: "No sending domain" };
    if (domain.enabled === false) return { subtitle, healthTone: "danger" as const, healthLabel: "Sending off" };
    if ((bounceRate != null && bounceRate >= BOUNCE_TARGET) || (spamRate != null && spamRate >= COMPLAINT_TARGET) || dnsIssue) {
      return { subtitle, healthTone: "warning" as const, healthLabel: "Needs attention" };
    }
    return { subtitle, healthTone: "ok" as const, healthLabel: "Healthy" };
  }, [live, domain, bounceRate, spamRate, dnsIssue]);

  useEffect(() => {
    onHeader?.(header);
    return () => onHeader?.(null);
  }, [header, onHeader]);

  function pickDomain(next: string) {
    if (next === (picked ?? domain?.name ?? "")) return;
    setSwitching(true);
    setPicked(next);
  }

  async function saveSetting(key: EmailSettingKey, enabled: boolean) {
    if (!writesAllowed || busy || !domain?.zoneId || !domain.tag) return;
    const previous = key === "preview" ? previewOn : dropOn;
    setBusy(true);
    setNotice("");
    if (key === "preview") setPreviewOn(enabled);
    else setDropOn(enabled);
    try {
      const result = await connectEmailSetting(cloudOrigin, resourceId, { zoneId: domain.zoneId, tag: domain.tag, key, enabled });
      if (result.previewEnabled != null) setPreviewOn(result.previewEnabled);
      if (result.dropSuppressedRecipients != null) setDropOn(result.dropSuppressedRecipients);
      setHealth((current) =>
        current && current.selected
          ? {
              ...current,
              selected: {
                ...current.selected,
                previewEnabled: result.previewEnabled ?? current.selected.previewEnabled,
                dropSuppressedRecipients: result.dropSuppressedRecipients ?? current.selected.dropSuppressedRecipients,
              },
            }
          : current,
      );
    } catch (reason: unknown) {
      if (key === "preview") setPreviewOn(previous);
      else setDropOn(previous);
      setNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid h-full grid-cols-1 divide-y divide-hyper-line overflow-x-auto overflow-y-hidden lg:grid-cols-[20.5rem_minmax(18rem,1fr)_19.5rem] lg:divide-x lg:divide-y-0">
      <DomainColumn
        name={resource.name}
        accountId={accountId ?? ""}
        health={live}
        domains={domains}
        picked={picked ?? domain?.name ?? ""}
        loading={loading}
        onPick={pickDomain}
      />
      <Last24Hours metrics={metrics} loading={loading} domainName={domain?.name ?? null} />
      <SettingsColumn
        health={live}
        loading={loading}
        preview={preview}
        productionTarget={productionTarget}
        writesAllowed={writesAllowed}
        previewOn={previewOn}
        dropOn={dropOn}
        busy={busy}
        notice={notice}
        failed={status === "error"}
        onRetry={() => setTick((current) => current + 1)}
        onToggle={(key, enabled) => void saveSetting(key, enabled)}
      />
    </div>
  );
}

function DomainColumn({
  name,
  accountId,
  health,
  domains,
  picked,
  loading,
  onPick,
}: {
  name: string;
  accountId: string;
  health: EmailHealth | null;
  domains: EmailDomainRow[];
  picked: string;
  loading: boolean;
  onPick: (name: string) => void;
}) {
  const domain = health?.selected ?? null;
  const records = health?.dns?.records ?? null;
  const empty = health != null && !health.onboarded;
  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden px-5 py-4">
      <SectionHead
        title="Domain"
        aside={
          domains.length > 1 ? (
            <SelectField compact label="Sending domain" value={picked} onChange={onPick} disabled={loading}>
              {domains.map((row) => (
                <option key={`${row.zoneId}:${row.tag ?? row.name}`} value={row.name}>
                  {row.name}
                </option>
              ))}
            </SelectField>
          ) : undefined
        }
      />
      <ul className="flex shrink-0 flex-col">
        <NameRow value={name} href={cloudflareDashUrl("email")} />
        <IdRow label="Account ID" value={accountId} />
      </ul>
      {empty ? (
        <div className="flex flex-col gap-1.5 border-l-2 border-hyper-warning pl-3">
          <span className="text-[13px] font-medium text-hyper-ink">No sending domain onboarded</span>
          <span className="text-[11px] leading-snug text-hyper-subtle">
            This binding can still send, but only to verified destination addresses. Onboard a sending domain in Cloudflare to see
            deliverability here.
          </span>
        </div>
      ) : (
        <>
          <ul className="flex shrink-0 flex-col">
            <InfoRow label="Domain" value={domain?.name ?? ""} loading={loading} mono />
            <StatusRow label="Sending status" loading={loading} on={domain?.enabled ?? null} onLabel="Enabled" offLabel="Disabled" />
            <StackedRow label="Return path" value={domain?.returnPathDomain ?? ""} loading={loading} />
            <InfoRow label="Created" value={formatDate(domain?.created)} loading={loading} mono />
          </ul>
          <div className="h-1 shrink-0" />
          <SectionHead
            title="DNS records"
            aside={
              health?.dns?.checkedAt ? (
                <span className="font-mono text-[10px] text-hyper-muted">Checked {formatClock(health.dns.checkedAt)}</span>
              ) : undefined
            }
          />
          <ul className="flex min-h-0 flex-col overflow-y-auto bg-hyper-base" aria-busy={loading}>
            {loading ? (
              [0, 1, 2].map((index) => (
                <li key={index} className="flex h-[29px] items-center justify-between gap-2 border-b border-hyper-line px-3 last:border-b-0">
                  <Skeleton className="h-3 w-7" />
                  <Skeleton className="h-3 w-32" />
                  <Skeleton className="h-3.5 w-14" />
                </li>
              ))
            ) : records == null || records.length === 0 ? (
              <li className="px-3 py-2 text-[11px] leading-snug text-hyper-subtle">
                {health?.dns?.error === "dns_unauthorized"
                  ? "Needs DNS Read to compare records"
                  : health?.dns?.error === "dns_unavailable"
                    ? "Cloudflare did not return the expected records"
                    : "Not reported by Cloudflare"}
              </li>
            ) : (
              records.map((row) => <DnsRecordRow key={row.kind} row={row} />)
            )}
          </ul>
        </>
      )}
      {health?.notes.includes("email_service_unavailable") ? (
        <p className="text-[11px] leading-snug text-hyper-warning">Couldn't read the sending domains for this zone.</p>
      ) : null}
    </div>
  );
}

function Last24Hours({ metrics, loading, domainName }: { metrics: EmailMetrics | null; loading: boolean; domainName: string | null }) {
  const sent = metrics?.sent ?? null;
  const deliveryRate = rate(metrics?.delivered, metrics?.sent);
  const bounceRate = rate(metrics?.bounced, metrics?.sent);
  const spamRate = rate(metrics?.complaints, metrics?.delivered);
  const delta = percentDelta(sent, metrics?.priorSent ?? null);
  const attribution = metrics?.attribution ?? null;
  const empty = !loading && metrics == null;
  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
      <SectionHead
        title="Last 24 hours"
        aside={domainName ? <span className="truncate font-mono text-[10px] text-hyper-muted">{domainName}</span> : undefined}
      />
      {empty ? (
        <p className="text-[11px] leading-snug text-hyper-subtle">Not reported by Cloudflare</p>
      ) : (
        <>
          <div
            className="grid shrink-0 grid-cols-4 divide-x divide-hyper-line outline outline-1 -outline-offset-1 outline-hyper-line"
            aria-busy={loading}
          >
            <StatCell
              label="Sent"
              value={sent == null ? "—" : compactCount(sent)}
              detail={loading ? "" : delta == null ? "No prior day" : delta}
              loading={loading}
            />
            <StatCell
              label="Delivery rate"
              value={deliveryRate == null ? "—" : formatPercent(deliveryRate)}
              detail={`delivered ÷ sent · target ${DELIVERY_TARGET}%`}
              bar={deliveryRate ?? undefined}
              warning={deliveryRate != null && deliveryRate < DELIVERY_TARGET}
              loading={loading}
            />
            <StatCell
              label="Bounce rate"
              value={bounceRate == null ? "—" : formatPercent(bounceRate)}
              detail={`bounces (hard + soft) · target ${BOUNCE_TARGET}%`}
              warning={bounceRate != null && bounceRate >= BOUNCE_TARGET}
              loading={loading}
            />
            <StatCell
              label="Spam rate"
              value={spamRate == null ? "—" : formatPercent(spamRate)}
              detail={
                metrics?.topProvider ? `top: ${metrics.topProvider} · target ${COMPLAINT_TARGET}%` : `complaints ÷ delivered · target ${COMPLAINT_TARGET}%`
              }
              warning={spamRate != null && spamRate >= COMPLAINT_TARGET}
              loading={loading}
            />
          </div>
          <div className="grid shrink-0 grid-cols-2 divide-x divide-hyper-line outline outline-1 -outline-offset-1 outline-hyper-line" aria-busy={loading}>
            <CountCell
              label="Failed"
              value={metrics?.failed ?? null}
              detail={
                attribution == null
                  ? "config or authentication"
                  : `${attribution.customer} yours · ${attribution.nonCustomer} provider`
              }
              loading={loading}
            />
            <CountCell label="Rejected" value={metrics?.rejected ?? null} detail="suppressed recipient" loading={loading} />
          </div>
          <DeliveryChart metrics={metrics} loading={loading} />
        </>
      )}
    </div>
  );
}

function SettingsColumn({
  health,
  loading,
  preview,
  productionTarget,
  writesAllowed,
  previewOn,
  dropOn,
  busy,
  notice,
  failed,
  onRetry,
  onToggle,
}: {
  health: EmailHealth | null;
  loading: boolean;
  preview: boolean;
  productionTarget: string | null;
  writesAllowed: boolean;
  previewOn: boolean | null;
  dropOn: boolean | null;
  busy: boolean;
  notice: string;
  failed: boolean;
  onRetry: () => void;
  onToggle: (key: EmailSettingKey, enabled: boolean) => void;
}) {
  const domain = health?.selected ?? null;
  const canWrite = writesAllowed && !busy && !loading && domain?.zoneId != null && domain.tag != null;
  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden px-5 py-4">
      <SectionHead title="Settings" />
      {notice ? (
        <p className="text-[11px] text-hyper-danger">
          {notice}
          {failed ? (
            <>
              {" "}
              <button type="button" className="font-medium text-hyper-primary" onClick={onRetry}>
                Retry
              </button>
            </>
          ) : null}
        </p>
      ) : null}
      {preview ? (
        <p className="text-[11px] leading-snug text-hyper-warning">
          Settings are read-only in preview{productionTarget ? ` · production ${productionTarget}` : "."}
        </p>
      ) : null}
      <ul className="flex min-h-0 flex-1 flex-col">
        {loading ? (
          <>
            <SettingSkeleton />
            <SettingSkeleton />
          </>
        ) : !domain ? (
          <li className="text-[11px] leading-snug text-hyper-subtle">No sending domain to configure. Onboard one in Cloudflare first.</li>
        ) : (
          <>
            <SettingRow
              label="Enable email preview"
              toggle={previewOn === true}
              toggleBusy={!canWrite || previewOn == null}
              onToggle={(next) => onToggle("preview", next)}
            />
            <SettingRow
              label="Drop suppressed recipients"
              toggle={dropOn === true}
              toggleBusy={!canWrite || dropOn == null}
              onToggle={(next) => onToggle("drop_suppressed", next)}
            />
          </>
        )}
      </ul>
      {!loading && domain && (previewOn == null || dropOn == null) ? (
        <p className="text-[11px] text-hyper-subtle">Not reported by Cloudflare</p>
      ) : null}
    </div>
  );
}

function StatCell({
  label,
  value,
  detail,
  bar,
  warning,
  loading,
}: {
  label: string;
  value: string;
  detail: string;
  bar?: number;
  warning?: boolean;
  loading: boolean;
}) {
  return (
    <div className="flex min-h-[97px] flex-col justify-center gap-1.5 bg-hyper-sidebar px-3 py-2.5">
      <span className="text-[11px] text-hyper-subtle">{label}</span>
      {loading ? (
        <>
          <Skeleton className="h-5 w-14" />
          <Skeleton className="h-[11px] w-[4.5rem]" />
        </>
      ) : (
        <>
          <span className={`text-[20px] leading-none font-semibold ${warning ? "text-hyper-warning" : "text-hyper-ink"}`}>{value}</span>
          {bar != null ? (
            <span className="relative h-1 w-full overflow-hidden rounded-sm bg-hyper-line">
              <span
                className={`absolute inset-y-0 left-0 rounded-sm ${warning ? "bg-hyper-warning" : "bg-hyper-success"}`}
                style={{ width: `${Math.min(100, Math.max(0, bar))}%` }}
              />
            </span>
          ) : null}
          <span className={`text-[11px] leading-snug ${warning ? "text-hyper-warning" : "text-hyper-subtle"}`}>{detail}</span>
        </>
      )}
    </div>
  );
}

function CountCell({ label, value, detail, loading }: { label: string; value: number | null; detail: string; loading: boolean }) {
  return (
    <div className="flex min-h-[54px] flex-col justify-center gap-0.5 bg-hyper-sidebar px-3 py-2">
      <span className="text-[11px] text-hyper-subtle">{label}</span>
      {loading ? (
        <>
          <Skeleton className="h-4 w-8" />
          <Skeleton className="h-[11px] w-24" />
        </>
      ) : (
        <>
          <span className="text-[15px] leading-none font-semibold text-hyper-ink">{value == null ? "—" : value.toLocaleString()}</span>
          <span className="truncate text-[11px] text-hyper-subtle">{detail}</span>
        </>
      )}
    </div>
  );
}

function DeliveryChart({ metrics, loading }: { metrics: EmailMetrics | null; loading: boolean }) {
  const sent = pad(metrics?.bars.sent ?? []);
  const delivered = pad(metrics?.bars.delivered ?? []);
  const failed = pad(metrics?.bars.failed ?? []);
  const max = Math.max(1, ...sent);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-hidden" aria-busy={loading}>
      <div className="flex shrink-0 gap-3.5 text-[11px] text-hyper-subtle">
        <Legend swatch="bg-hyper-ring" label="Sent" />
        <Legend swatch="bg-hyper-success/80" label="Delivered" />
        <Legend swatch="bg-hyper-danger/80" label="Failed" />
      </div>
      <div
        className="flex min-h-0 flex-1 items-end gap-[3px]"
        role={loading ? "status" : undefined}
        aria-label={loading ? "Loading chart" : "Sent, delivered and failed mail over 24 hours"}
      >
        {(loading ? CHART_SKELETON : sent).map((value, index) => {
          if (loading) {
            return (
              <span key={index} className="flex min-w-0 flex-1 flex-col justify-end" style={{ height: `${value}%` }}>
                <span className="fp-skeleton-rect w-full flex-1" />
              </span>
            );
          }
          const total = Math.max(0, value);
          const ok = Math.min(delivered[index] ?? 0, total);
          const bad = Math.min(failed[index] ?? 0, Math.max(0, total - ok));
          const rest = Math.max(0, total - ok - bad);
          const height = total > 0 ? Math.max(8, (total / max) * 100) : 0;
          return (
            <span key={index} className="flex min-w-0 flex-1 flex-col justify-end" style={{ height: `${height}%` }}>
              {rest > 0 ? <span className="w-full bg-hyper-tint" style={{ height: `${(rest / total) * 100}%` }} /> : null}
              {bad > 0 ? <span className="w-full bg-hyper-danger/80" style={{ height: `${(bad / total) * 100}%` }} /> : null}
              {ok > 0 ? <span className="w-full bg-hyper-success/80" style={{ height: `${(ok / total) * 100}%` }} /> : null}
            </span>
          );
        })}
      </div>
      <div className="flex shrink-0 justify-between text-[10px] text-hyper-muted">
        <span>24h ago</span>
        <span>18h</span>
        <span>12h</span>
        <span>6h</span>
        <span>Now</span>
      </div>
    </div>
  );
}

function Legend({ swatch, label }: { swatch: string; label: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className={`size-2 ${swatch}`} />
      {label}
    </span>
  );
}

function DnsRecordRow({ row }: { row: EmailDnsRow }) {
  return (
    <li className="flex h-[29px] items-center gap-2 border-b border-hyper-line px-3 last:border-b-0">
      <span className="w-7 shrink-0 font-mono text-[10px] font-semibold text-hyper-subtle">{row.kind}</span>
      <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-hyper-soft" title={`${row.type} ${row.name}`}>
        {row.name}
      </span>
      <StatePill state={row.state} />
    </li>
  );
}

function StatePill({ state }: { state: EmailDnsRow["state"] }) {
  const tone =
    state === "ok"
      ? "bg-hyper-success/10 text-hyper-success outline-hyper-success/25"
      : state === "mismatch"
        ? "bg-hyper-warning/10 text-hyper-warning outline-hyper-warning/25"
        : state === "missing"
          ? "bg-hyper-danger/10 text-hyper-danger outline-hyper-danger/25"
          : "bg-hyper-tint text-hyper-subtle outline-hyper-ring";
  return (
    <span className={`shrink-0 px-[6px] py-[2px] text-[10px] font-medium outline outline-1 -outline-offset-1 ${tone}`}>
      {state === "ok" ? "OK" : state === "missing" ? "Missing" : state === "mismatch" ? "Mismatch" : "—"}
    </span>
  );
}

function InfoRow({ label, value, loading, mono }: { label: string; value: string; loading?: boolean; mono?: boolean }) {
  return (
    <li className="flex h-[27px] items-center justify-between gap-2 border-b border-hyper-line">
      <span className="shrink-0 text-[12px] text-hyper-subtle">{label}</span>
      {loading ? (
        <Skeleton className="h-3 w-24" />
      ) : (
        <span className={`min-w-0 truncate text-[11px] font-medium text-hyper-ink ${mono ? "font-mono" : ""}`} title={value || undefined}>
          {value || "—"}
        </span>
      )}
    </li>
  );
}

function StackedRow({ label, value, loading }: { label: string; value: string; loading?: boolean }) {
  return (
    <li className="flex flex-col gap-0.5 border-b border-hyper-line py-1">
      <span className="text-[12px] text-hyper-subtle">{label}</span>
      {loading ? (
        <Skeleton className="h-3 w-32" />
      ) : (
        <span className="break-all font-mono text-[11px] leading-[15px] text-hyper-ink">{value || "—"}</span>
      )}
    </li>
  );
}

function StatusRow({
  label,
  on,
  onLabel,
  offLabel,
  loading,
}: {
  label: string;
  on: boolean | null;
  onLabel: string;
  offLabel: string;
  loading?: boolean;
}) {
  return (
    <li className="flex h-[27px] items-center justify-between gap-2 border-b border-hyper-line">
      <span className="shrink-0 text-[12px] text-hyper-subtle">{label}</span>
      {loading ? (
        <Skeleton className="h-3 w-16" />
      ) : (
        <span className="flex items-center gap-1.5 text-[11px] font-medium text-hyper-ink">
          {on == null ? null : <StatusDot className={on ? "bg-hyper-success" : "bg-hyper-muted"} />}
          {on == null ? "—" : on ? onLabel : offLabel}
        </span>
      )}
    </li>
  );
}

function SettingSkeleton() {
  return (
    <li className="flex min-h-[27px] items-center justify-between gap-3 border-b border-hyper-line py-1.5 last:border-b-0">
      <Skeleton className="h-3 w-36" />
      <Skeleton className="h-4 w-8" />
    </li>
  );
}

function pad(values: number[]): number[] {
  const next = values.slice(-24);
  while (next.length < 24) next.unshift(0);
  return next;
}

function rate(numerator: number | null | undefined, denominator: number | null | undefined): number | null {
  if (numerator == null || denominator == null || denominator <= 0) return null;
  return (numerator / denominator) * 100;
}

function percentDelta(current: number | null, prior: number | null): string | null {
  if (current == null || prior == null) return null;
  if (prior === 0) return current > 0 ? "No sends prior day" : "No change";
  const delta = ((current - prior) / prior) * 100;
  return `${delta >= 0 ? "+" : ""}${delta.toFixed(0)}% vs prior day`;
}

function formatPercent(value: number): string {
  if (!Number.isFinite(value)) return "—";
  return `${value < 1 ? value.toFixed(2) : value.toFixed(1)}%`;
}

function compactCount(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  if (value >= 1_000_000) return `${trimDecimal(value / 1_000_000)}M`;
  if (value >= 10_000) return `${Math.round(value / 1000)}K`;
  if (value >= 1000) return `${trimDecimal(value / 1000)}K`;
  return value.toLocaleString();
}

function trimDecimal(value: number): string {
  return value.toFixed(value >= 10 ? 0 : 1).replace(/\.0$/, "");
}

function formatDate(value: string | null | undefined): string {
  if (!value) return "";
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return "";
  return new Date(ms).toISOString().slice(0, 10);
}

function formatClock(value: string): string {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return "—";
  const date = new Date(ms);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  return `${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())} UTC`;
}

function errorCopy(code: string): string {
  if (code === "reconnect") return "Reconnect Cloudflare to change this sending domain.";
  if (code === "email_unauthorized") return "Cloudflare refused the query. The connect grant needs Email Sending read.";
  if (code === "email_write_unauthorized") return "Cloudflare refused the write. Reconnect so the grant includes Email Sending write.";
  if (code === "not_found") return "This sending domain is not in the connected Worker scan.";
  if (code === "invalid_input") return "Check the domain and try again.";
  if (code === "worker_not_selected") return "Choose a Worker on the Connect screen.";
  if (code === "not_connected") return "Connect Cloudflare and choose a Worker.";
  if (code === "cloudflare_request_failed") return "Couldn't load deliverability from Cloudflare.";
  return "Could not save that change.";
}
