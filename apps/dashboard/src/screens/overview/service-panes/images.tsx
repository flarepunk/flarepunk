import { CopySimpleIcon, EyeSlashIcon, GlobeSimpleIcon, KeyIcon, LockSimpleIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import {
  connectImagesFlexible,
  connectImagesHealth,
  type ImagesAccess,
  type ImagesHealth,
  type ImagesKey,
  type ImagesVariant,
} from "../../../service-apis/images.ts";
import { IdRow, NameRow, SectionHead, Skeleton, type ServicePaneProps } from "./shared.tsx";
import { cloudflareDashUrl } from "../dash-url.ts";


export function ImagesPane({ resource, cloudOrigin, accountId, preview, productionTarget }: ServicePaneProps) {
  const resourceId = resource.resourceId ?? "";
  const writesAllowed = preview === false && cloudOrigin !== "" && resourceId !== "";
  const [health, setHealth] = useState<ImagesHealth | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">(cloudOrigin && resourceId ? "loading" : "ready");
  const [notice, setNotice] = useState("");
  const [tick, setTick] = useState(0);
  const [flexible, setFlexible] = useState<boolean | null>(null);
  const [toggleBusy, setToggleBusy] = useState(false);
  const hasHealth = useRef(false);
  hasHealth.current = health != null;

  useEffect(() => {
    setHealth(null);
    setFlexible(null);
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
    void connectImagesHealth(cloudOrigin, resourceId, controller.signal)
      .then((row) => {
        if (controller.signal.aborted) return;
        setHealth(row);
        setFlexible(row.flexibleVariants);
        setStatus("ready");
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
        if (hasHealth.current) {
          setStatus("ready");
          return;
        }
        setHealth(null);
        setStatus("error");
      });
    return () => controller.abort();
  }, [cloudOrigin, resourceId, tick]);

  const loading = status === "loading" && !health;
  const live = health;
  const flexibleOn = flexible ?? live?.flexibleVariants ?? null;

  async function saveFlexible(enabled: boolean) {
    if (!writesAllowed || toggleBusy || flexibleOn == null) return;
    const previous = flexibleOn;
    setToggleBusy(true);
    setNotice("");
    setFlexible(enabled);
    try {
      const result = await connectImagesFlexible(cloudOrigin, resourceId, enabled);
      setFlexible(result.flexibleVariants);
    } catch (reason: unknown) {
      setFlexible(previous);
      setNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
    } finally {
      setToggleBusy(false);
    }
  }

  return (
    <div className="grid h-full grid-cols-1 divide-y divide-hyper-line overflow-x-auto overflow-y-hidden lg:grid-cols-[18.75rem_minmax(18rem,1fr)_21.25rem] lg:divide-x lg:divide-y-0">
      <IdentityColumn name={resource.name} accountId={accountId ?? ""} health={live} loading={loading} />
      <VariantsColumn health={live} loading={loading} />
      <OptionsColumn
        health={live}
        loading={loading}
        flexible={flexibleOn}
        writesAllowed={writesAllowed}
        preview={preview}
        productionTarget={productionTarget}
        toggleBusy={toggleBusy}
        notice={notice}
        failed={status === "error"}
        onRetry={() => setTick((current) => current + 1)}
        onToggle={(enabled) => void saveFlexible(enabled)}
      />
    </div>
  );
}

function IdentityColumn({ name, accountId, health, loading }: { name: string; accountId: string; health: ImagesHealth | null; loading: boolean }) {
  const stored = health?.stored ?? null;
  const allowed = health?.storedAllowed ?? null;
  const percent = stored != null && allowed != null && allowed > 0 ? (stored / allowed) * 100 : null;
  const variantCount = health?.variantCount ?? null;
  const variantCap = health?.variantCap ?? 100;
  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden px-5 py-4">
      <SectionHead title="Identity" />
      <ul className="flex shrink-0 flex-col">
        <NameRow value={name} href={cloudflareDashUrl("images")} />
        <IdRow label="Account ID" value={accountId} />
        <HashRow hash={health?.accountHash ?? null} loading={loading} />
        <DeliveryRow hash={health?.accountHash ?? null} loading={loading} />
        <InfoRow label="Variants" value={variantCount == null ? "—" : `${variantCount} / ${variantCap}`} loading={loading} mono />
        <InfoRow label="Upload limit" value={formatBytes(health?.uploadLimitBytes)} loading={loading} mono />
      </ul>
      <div className="h-1 shrink-0" />
      <SectionHead title="Images stored" />
      <div className="flex flex-col gap-2 bg-hyper-base p-3">
        {loading ? (
          <>
            <div className="flex items-end justify-between gap-2">
              <Skeleton className="h-5 w-24" />
              <Skeleton className="h-3 w-8" />
            </div>
            <Skeleton className="h-1.5 w-full" />
            <Skeleton className="h-3 w-48" />
          </>
        ) : (
          <>
            <div className="flex items-end justify-between gap-2">
              <span className="flex items-end gap-1.5">
                <span className="text-[20px] leading-none font-semibold text-hyper-ink">{stored == null ? "—" : stored.toLocaleString()}</span>
                <span className="text-[12px] leading-[23px] text-hyper-subtle">/ {allowed == null ? "—" : allowed.toLocaleString()}</span>
              </span>
              <span className="font-mono text-[12px] font-semibold text-hyper-success">{percent == null ? "—" : `${percent.toFixed(1)}%`}</span>
            </div>
            <span className="relative h-1.5 w-full overflow-hidden rounded-sm bg-hyper-line">
              <span className="absolute inset-y-0 left-0 rounded-sm bg-hyper-success" style={{ width: `${Math.min(100, percent ?? 0)}%` }} />
            </span>
          </>
        )}
      </div>
    </div>
  );
}

function VariantsColumn({ health, loading }: { health: ImagesHealth | null; loading: boolean }) {
  const rows = health?.variants ?? null;
  const count = health?.variantCount ?? rows?.length ?? null;
  const cap = health?.variantCap ?? 100;
  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden px-5 py-4">
      <SectionHead title="Named variants" aside={<span className="font-mono text-[11px] text-hyper-subtle">{loading ? "—" : count == null ? "—" : `${count} / ${cap}`}</span>} />
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden" aria-busy={loading}>
        <div className="flex h-[27px] shrink-0 items-center gap-3 border-b border-hyper-line">
          <span className="w-40 shrink-0 text-[11px] font-medium text-hyper-subtle">ID</span>
          <span className="min-w-0 flex-1 text-[11px] font-medium text-hyper-subtle">Width × height</span>
          <span className="w-[120px] shrink-0 text-[11px] font-medium text-hyper-subtle">Fit</span>
          <span className="w-[110px] shrink-0 text-[11px] font-medium text-hyper-subtle">Access</span>
        </div>
        <ul className="min-h-0 flex-1 overflow-y-auto">
          {loading ? (
            [0, 1, 2, 3, 4, 5].map((index) => (
              <li key={index} className="flex h-8 items-center gap-3 border-b border-hyper-line">
                <Skeleton className="h-3 w-20" />
                <Skeleton className="h-3 w-24" />
                <Skeleton className="h-3 w-16" />
                <Skeleton className="h-4 w-14" />
              </li>
            ))
          ) : rows == null ? (
            <li className="py-3 text-[11px] text-hyper-subtle">Not reported by Cloudflare</li>
          ) : rows.length === 0 ? (
            <li className="py-3 text-[11px] text-hyper-subtle">No named variants</li>
          ) : (
            rows.map((row) => <VariantRow key={row.id} row={row} />)
          )}
        </ul>
      </div>
    </div>
  );
}

function VariantRow({ row }: { row: ImagesVariant }) {
  return (
    <li className="flex h-8 items-center gap-3 border-b border-hyper-line">
      <span className="w-40 shrink-0 truncate font-mono text-[11px] font-medium text-hyper-ink" title={row.id}>
        {row.id}
      </span>
      <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-hyper-soft">{formatSize(row.width, row.height)}</span>
      <span className="w-[120px] shrink-0 truncate font-mono text-[11px] text-hyper-soft">{row.fit || "—"}</span>
      <span className="w-[110px] shrink-0">
        <AccessPill access={row.access} />
      </span>
    </li>
  );
}

function OptionsColumn({
  health,
  loading,
  flexible,
  writesAllowed,
  preview,
  productionTarget,
  toggleBusy,
  notice,
  failed,
  onRetry,
  onToggle,
}: {
  health: ImagesHealth | null;
  loading: boolean;
  flexible: boolean | null;
  writesAllowed: boolean;
  preview: boolean;
  productionTarget: string | null;
  toggleBusy: boolean;
  notice: string;
  failed?: boolean;
  onRetry?: () => void;
  onToggle: (enabled: boolean) => void;
}) {
  const keys = health?.keys ?? null;
  const canToggle = writesAllowed && !toggleBusy && !loading && flexible != null;
  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden px-5 py-4">
      <SectionHead title="Options" />
      {notice ? (
        <p className="text-[11px] text-hyper-danger">
          {notice}
          {failed && onRetry ? (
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
      <div className="flex items-center justify-between gap-3 p-3 outline outline-1 -outline-offset-1 outline-hyper-line">
        <span className="truncate text-[13px] font-medium text-hyper-ink">Flexible variants</span>
        {loading ? (
          <Skeleton className="h-4 w-8" />
        ) : (
          <button
            type="button"
            role="switch"
            aria-checked={flexible === true}
            aria-label="Flexible variants"
            disabled={!canToggle}
            className="defaults-switch"
            onClick={() => onToggle(!(flexible === true))}
          />
        )}
      </div>
      {flexible == null && !loading ? <p className="text-[11px] text-hyper-subtle">Not reported by Cloudflare</p> : null}
      <div className="h-0.5 shrink-0" />
      <SectionHead title="Signing keys" aside={<span className="font-mono text-[11px] text-hyper-subtle">{loading ? "—" : keys == null ? "—" : String(keys.length)}</span>} />
      <ul className="flex min-h-0 flex-col overflow-y-auto bg-hyper-base px-3">
        {loading ? (
          [0, 1].map((index) => (
            <li key={index} className="flex h-[29px] items-center justify-between border-b border-hyper-line last:border-b-0">
              <Skeleton className="h-3 w-16" />
              <Skeleton className="h-3 w-20" />
            </li>
          ))
        ) : keys == null ? (
          <li className="py-2 text-[11px] text-hyper-subtle">Not reported by Cloudflare</li>
        ) : keys.length === 0 ? (
          <li className="py-2 text-[11px] text-hyper-subtle">No signing keys</li>
        ) : (
          keys.map((key) => <KeyRow key={key.name} row={key} />)
        )}
      </ul>
    </div>
  );
}

function KeyRow({ row }: { row: ImagesKey }) {
  return (
    <li className="flex h-[29px] items-center justify-between gap-2 border-b border-hyper-line last:border-b-0">
      <span className="flex min-w-0 items-center gap-2">
        <KeyIcon size={12} className="shrink-0 text-hyper-subtle" />
        <span className="truncate font-mono text-[11px] font-medium text-hyper-ink">{row.name}</span>
      </span>
      <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-hyper-subtle">
        <EyeSlashIcon size={11} />
        Set · hidden
      </span>
    </li>
  );
}

function HashRow({ hash, loading }: { hash: string | null; loading: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <li className="flex h-[27px] items-center justify-between gap-2 border-b border-hyper-line">
      <span className="text-[12px] text-hyper-subtle">Account hash</span>
      {loading ? (
        <Skeleton className="h-3 w-24" />
      ) : (
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-mono text-[11px] font-medium text-hyper-ink" title={hash ?? undefined}>
            {hash ? shortHash(hash) : "—"}
          </span>
          {hash ? (
            <button
              type="button"
              className="shrink-0 text-hyper-subtle hover:text-hyper-ink"
              aria-label={copied ? "Copied" : "Copy account hash"}
              onClick={() => {
                void navigator.clipboard.writeText(hash).then(() => {
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1200);
                });
              }}
            >
              <CopySimpleIcon size={12} />
            </button>
          ) : null}
        </span>
      )}
    </li>
  );
}

function DeliveryRow({ hash, loading }: { hash: string | null; loading: boolean }) {
  return (
    <li className="flex flex-col gap-1 border-b border-hyper-line py-1.5">
      <span className="text-[12px] text-hyper-subtle">Delivery URL</span>
      {loading ? (
        <Skeleton className="h-6 w-full" />
      ) : (
        <span className="break-all font-mono text-[11px] leading-[15px] text-hyper-soft">
          {hash ? `imagedelivery.net/${shortHash(hash)}/<IMAGE_ID>/public` : "—"}
        </span>
      )}
    </li>
  );
}

function InfoRow({ label, value, loading, mono }: { label: string; value: string; loading?: boolean; mono?: boolean }) {
  return (
    <li className="flex h-[27px] items-center justify-between gap-2 border-b border-hyper-line">
      <span className="text-[12px] text-hyper-subtle">{label}</span>
      {loading ? (
        <Skeleton className="h-3 w-16" />
      ) : (
        <span className={`truncate text-[11px] font-medium text-hyper-ink ${mono ? "font-mono" : ""}`}>{value || "—"}</span>
      )}
    </li>
  );
}

function AccessPill({ access }: { access: ImagesAccess }) {
  const publicAccess = access === "public";
  return (
    <span
      className={`inline-flex items-center gap-1 px-[7px] py-0.5 font-mono text-[11px] font-medium ${
        publicAccess ? "bg-hyper-success/10 text-hyper-success" : "bg-kumo-brand/10 text-kumo-brand"
      }`}
    >
      {publicAccess ? <GlobeSimpleIcon size={10} /> : <LockSimpleIcon size={10} />}
      {access}
    </span>
  );
}

function shortHash(hash: string): string {
  if (hash.length <= 14) return hash;
  return `${hash.slice(0, 8)}…${hash.slice(-4)}`;
}

function formatSize(width: number | null, height: number | null): string {
  if (width == null && height == null) return "—";
  if (width == null || height == null) return `${width ?? "—"} × ${height ?? "—"}`;
  return `${width.toLocaleString()} × ${height.toLocaleString()}`;
}

function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1).replace(/\.0$/, "")} ${units[unit]}`;
}

function errorCopy(code: string): string {
  if (code === "reconnect") return "Reconnect Cloudflare to change Images.";
  if (code === "images_unauthorized") return "Cloudflare refused the query. The connect grant needs Images read.";
  if (code === "images_write_unauthorized") return "Cloudflare refused the write. Reconnect so the grant includes Images write.";
  if (code === "not_found") return "This Images binding is not in the connected Worker scan.";
  if (code === "invalid_input") return "Check the setting and try again.";
  if (code === "worker_not_selected") return "Choose a Worker on the Connect screen.";
  if (code === "not_connected") return "Connect Cloudflare and choose a Worker.";
  if (code === "cloudflare_request_failed") return "Couldn't load Images from Cloudflare.";
  return "Could not save that change.";
}
