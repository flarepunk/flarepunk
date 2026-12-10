import { Badge } from "@cloudflare/kumo/components/badge";
import { Text } from "@cloudflare/kumo/components/text";
import {
  BracketsCurlyIcon,
  BroadcastIcon,
  BrowserIcon,
  CertificateIcon,
  ChartLineIcon,
  ChatCircleIcon,
  CodeIcon,
  CubeIcon,
  DatabaseIcon,
  EnvelopeIcon,
  FlagIcon,
  FlowArrowIcon,
  FunnelIcon,
  GitBranchIcon,
  GraphIcon,
  HardDrivesIcon,
  ImageIcon,
  KeyIcon,
  LinkIcon,
  LockKeyIcon,
  LockSimpleIcon,
  PackageIcon,
  PlugsConnectedIcon,
  QueueIcon,
  SparkleIcon,
  TextAaIcon,
  type Icon,
} from "@phosphor-icons/react";
import { useEffect, useState, type ReactNode } from "react";
import type { Kind, Metric } from "./model.ts";
import type { MediaRequest } from "../../authorized-media.ts";
import { useAuthorizedObjectUrl } from "../../authorized-media.tsx";
import { rememberedScreenshot } from "../../screenshot-memory.ts";

/** A cached frame comes back well under this; past it the runtime is most likely taking a new screenshot. */
const CAPTURE_HINT_MS = 1500;

const kindMeta: Record<Kind, { label: string; color: string; icon: Icon }> = {
  d1: { label: "D1 Database", color: "#5491F6", icon: DatabaseIcon },
  kv: { label: "KV Store", color: "#A78BFA", icon: KeyIcon },
  r2: { label: "R2 Storage", color: "#34D399", icon: HardDrivesIcon },
  queue: { label: "Queue", color: "#FBBF24", icon: QueueIcon },
  object: { label: "Durable Object", color: "#F472B6", icon: CubeIcon },
  ai: { label: "Workers AI", color: "#22D3EE", icon: SparkleIcon },
  service: { label: "Service", color: "#A3A3A3", icon: LinkIcon },
  search: { label: "AI Search", color: "#22D3EE", icon: SparkleIcon },
  messaging: { label: "Messaging", color: "#38BDF8", icon: ChatCircleIcon },
  analytics: { label: "Analytics Engine", color: "#60A5FA", icon: ChartLineIcon },
  artifacts: { label: "Artifacts", color: "#34D399", icon: HardDrivesIcon },
  assets: { label: "Assets", color: "#94A3B8", icon: PackageIcon },
  browser: { label: "Browser Run", color: "#38BDF8", icon: BrowserIcon },
  blob: { label: "Module file", color: "#94A3B8", icon: CubeIcon },
  dispatch: { label: "Dispatch namespace", color: "#A3A3A3", icon: LinkIcon },
  hyperdrive: { label: "Hyperdrive", color: "#5491F6", icon: DatabaseIcon },
  inherit: { label: "Inherited binding", color: "#94A3B8", icon: GitBranchIcon },
  images: { label: "Images", color: "#F472B6", icon: ImageIcon },
  json: { label: "JSON variable", color: "#94A3B8", icon: BracketsCurlyIcon },
  media: { label: "Media", color: "#F472B6", icon: ImageIcon },
  certificate: { label: "mTLS certificate", color: "#FBBF24", icon: CertificateIcon },
  variable: { label: "Variable", color: "#94A3B8", icon: TextAaIcon },
  pipeline: { label: "Pipeline", color: "#FBBF24", icon: QueueIcon },
  stream: { label: "K2 stream", color: "#FBBF24", icon: BroadcastIcon },
  limit: { label: "Rate limit", color: "#FB7185", icon: FunnelIcon },
  secret: { label: "Secret", color: "#FBBF24", icon: LockKeyIcon },
  store: { label: "Secrets Store", color: "#FBBF24", icon: LockKeyIcon },
  email: { label: "Email", color: "#38BDF8", icon: EnvelopeIcon },
  vector: { label: "Vectorize", color: "#A78BFA", icon: GraphIcon },
  version: { label: "Version metadata", color: "#94A3B8", icon: TextAaIcon },
  flag: { label: "Flagship", color: "#F472B6", icon: FlagIcon },
  workflow: { label: "Workflow", color: "#34D399", icon: FlowArrowIcon },
  wasm: { label: "Wasm module", color: "#94A3B8", icon: CubeIcon },
  vpc: { label: "VPC", color: "#A3A3A3", icon: LinkIcon },
  gateway: { label: "AI Gateway", color: "#38BDF8", icon: PlugsConnectedIcon },
  generic: { label: "Binding", color: "#94A3B8", icon: CubeIcon },
};

const barTone = {
  info: "bg-kumo-info",
  brand: "bg-kumo-brand",
  muted: "bg-kumo-fill",
} as const;

export function kindOf(kind: Kind) {
  return kindMeta[kind];
}

export function StatusDot({ className = "bg-kumo-success" }: { className?: string }) {
  return <span className={`size-1.5 shrink-0 rounded-full ${className}`} />;
}

export function Swatch({ kind }: { kind: Kind }) {
  return <span className="size-2 shrink-0 rounded-sm" style={{ backgroundColor: kindOf(kind).color }} />;
}

export function KindIcon({ kind, size = 16 }: { kind: Kind; size?: number }) {
  const meta = kindOf(kind);
  const Icon = meta.icon;
  return (
    <span
      className="flex size-8 shrink-0 items-center justify-center rounded-md"
      style={{ color: meta.color, backgroundColor: `${meta.color}1f` }}
    >
      <Icon size={size} />
    </span>
  );
}

export function WorkerMark() {
  return (
    <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-kumo-brand/15 text-kumo-brand">
      <CodeIcon size={16} />
    </span>
  );
}

export function Spark({ bars, tone, spike }: Pick<Metric, "bars" | "tone" | "spike">) {
  return (
    <div className="flex h-10 items-end gap-0.5" aria-hidden>
      {bars.map((height, index) => (
        <span
          key={index}
          className={`min-w-0 flex-1 rounded-t-sm ${spike === index ? "bg-kumo-danger" : barTone[tone]}`}
          style={{ height }}
        />
      ))}
    </div>
  );
}

export function Fact({ label, value, detail }: { label: string; value: string; detail?: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-[12px] text-hyper-subtle">{label}</span>
      <span className="truncate text-[15px] font-semibold text-hyper-ink">{value}</span>
      {detail ? <span className="truncate text-[12px] text-hyper-muted">{detail}</span> : null}
    </div>
  );
}

function StageBars({ pulse = true, dim = false }: { pulse?: boolean; dim?: boolean }) {
  const bar = pulse ? "fp-skeleton" : "fp-skeleton-still";
  return (
    <div className={`flex h-full flex-col justify-end gap-2 p-4 ${dim ? "opacity-35" : ""}`} aria-hidden>
      <span className={`${bar} inline-block h-2.5 w-2/5 rounded-sm`} />
      <span className={`${bar} inline-block h-2.5 w-3/5 rounded-sm`} />
      <span className={`${bar} inline-block h-10 w-full rounded-sm`} />
      <span className={`${bar} inline-block h-2.5 w-3/4 rounded-sm`} />
    </div>
  );
}

function statusReason(code: number): string {
  if (code === 401) return "Unauthorized";
  if (code === 403) return "Forbidden";
  if (code === 502) return "Bad Gateway";
  if (code === 503) return "Service Unavailable";
  if (code === 504) return "Gateway Timeout";
  if (code >= 500) return "Server Error";
  return "Unavailable";
}

function BrowserChrome({
  address,
  children,
}: {
  address?: string;
  children: ReactNode;
}) {
  return (
    <div className="w-full min-w-0 overflow-hidden bg-hyper-sidebar outline outline-1 -outline-offset-1 outline-hyper-ring lg:w-[500px] lg:shrink-0">
      <div className="flex items-center gap-2.5 px-3 py-[9px]">
        <span className="flex shrink-0 gap-[5px]" aria-hidden>
          <span className="size-2 rounded-full bg-hyper-ring" />
          <span className="size-2 rounded-full bg-hyper-ring" />
          <span className="size-2 rounded-full bg-hyper-ring" />
        </span>
        <div className="flex min-w-0 flex-1 items-center justify-center gap-1 bg-hyper-tint px-2.5 py-1">
          {address ? (
            <>
              <LockSimpleIcon size={10} className="shrink-0 text-hyper-subtle" aria-hidden />
              <span className="truncate font-mono text-[12px] text-hyper-subtle">{address}</span>
            </>
          ) : (
            <span className="fp-skeleton-still inline-block h-3 w-32" />
          )}
        </div>
      </div>
      {/* Capture viewport is 1200×675 (apps/runtime/src/connect/screenshot.ts). */}
      <div className="relative aspect-[1200/675] w-full overflow-hidden bg-hyper-sidebar">{children}</div>
    </div>
  );
}

export function PreviewMock({ status }: { status?: number | null }) {
  return (
    <BrowserChrome>
      <StageBars pulse={false} dim={status != null} />
      {status ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-1">
          <span className="font-mono text-[32px] leading-none text-hyper-ink tabular-nums">{status}</span>
          <span className="text-[12px] text-hyper-subtle">{statusReason(status)}</span>
        </div>
      ) : null}
    </BrowserChrome>
  );
}

export function BrowserFrame({
  preview,
  siteStatus,
  address,
}: {
  preview?: MediaRequest | null;
  siteStatus?: number | null;
  address?: string;
}) {
  const known = frameStatus(siteStatus);
  // A known page status is drawn instead of the screenshot, so there is nothing to load then.
  const request = known == null ? (preview ?? null) : null;
  const { url, status: failed, error, type, loading } = useAuthorizedObjectUrl(request, {
    timeoutMs: 25_000,
    remember: true,
  });
  // The last frame this page saw for the same project/preview, captured when the request starts so the fresh copy
  // replacing it in memory cannot pull it out from under the screen before the new image has decoded.
  const path = request?.path ?? "";
  const [held, setHeld] = useState(() => ({ path, url: rememberedScreenshot(path) }));
  if (held.path !== path) setHeld({ path, url: rememberedScreenshot(path) });
  const remembered = held.path === path ? held.url : "";
  const slow = useSlow(loading, CAPTURE_HINT_MS);
  // The URL the browser finished with, keyed so a new screenshot starts hidden and unloaded.
  const [rendered, setRendered] = useState<{ url: string; ok: boolean } | null>(null);
  // 404 `no_screenshot` is a Worker with no page to capture: the empty skeleton, never a warning.
  // 409 `worker_changed` outlasting its retries is a project switch still landing: also the skeleton, not "409".
  const missing = failed === 404 || error === "no_screenshot" || error === "worker_changed";
  const notAnImage = type !== "" && !type.startsWith("image/");
  const shown = known ?? (missing || notAnImage ? null : failed);
  const ready = url !== "" && rendered?.url === url && rendered.ok;
  const broken = url !== "" && rendered?.url === url && !rendered.ok;
  const waiting = loading || (url !== "" && rendered?.url !== url);
  const phase: "idle" | "loading" | "ready" | "failed" = ready
    ? "ready"
    : waiting
      ? "loading"
      : failed !== null || notAnImage || broken
        ? "failed"
        : "idle";

  // While a reload is in flight (or its new blob is still decoding) the remembered frame stands in, with no label.
  const standIn = phase === "loading" && remembered !== "" && remembered !== url ? remembered : "";

  return (
    <BrowserChrome address={address}>
      {standIn ? <img src={standIn} alt="" className="absolute inset-0 size-full" /> : null}
      {url && !notAnImage ? (
        <img
          src={url}
          alt=""
          className={phase === "ready" ? "size-full" : "hidden"}
          onLoad={() => setRendered({ url, ok: true })}
          onError={() => setRendered({ url, ok: false })}
        />
      ) : null}
      {phase === "ready" || standIn ? null : (
        <>
          <StageBars pulse={phase === "loading"} dim={shown != null} />
          {phase === "loading" ? (
            <span className="absolute bottom-3 left-3 text-[11px] text-hyper-muted">
              {slow ? "Capturing screenshot…" : "Loading preview…"}
            </span>
          ) : null}
          {shown ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-1">
              <span className="font-mono text-[32px] leading-none text-hyper-ink tabular-nums">{shown}</span>
              <span className="text-[12px] text-hyper-subtle">{statusReason(shown)}</span>
            </div>
          ) : null}
        </>
      )}
    </BrowserChrome>
  );
}

/** True once `active` has stayed true for `ms`; resets as soon as it goes false. */
function useSlow(active: boolean, ms: number): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (!active) return;
    const timer = setTimeout(() => setSlow(true), ms);
    return () => clearTimeout(timer);
  }, [active, ms]);
  return slow;
}

function frameStatus(status: number | null | undefined): number | null {
  if (status == null) return null;
  if (status === 401 || status === 403 || status >= 500) return status;
  return null;
}

export function Panel({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <section className={`overflow-hidden border border-kumo-line bg-kumo-base ${className}`}>{children}</section>;
}

export function Skeleton({ className = "" }: { className?: string }) {
  return <span className={`fp-skeleton inline-block ${className}`} />;
}
