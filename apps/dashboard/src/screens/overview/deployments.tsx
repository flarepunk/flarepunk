import { Button } from "@cloudflare/kumo/components/button";
import { Text } from "@cloudflare/kumo/components/text";
import { ArrowCounterClockwiseIcon, ArrowSquareOutIcon, CaretDownIcon, RocketIcon } from "@phosphor-icons/react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  connectDeploymentRollback,
  connectDeployments,
  connectVersionUrls,
  type DeploymentRow,
  type DeploymentVersion,
  type DeploymentsList,
} from "../../connect-api.ts";

export function DeploymentsControl({
  cloudOrigin,
  scriptName,
  previewSlug,
  onRolledBack,
}: {
  cloudOrigin: string;
  scriptName: string;
  previewSlug: string;
  onRolledBack: () => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const cache = useRef(new Map<string, DeploymentsList>());
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number } | null>(null);
  const [list, setList] = useState<DeploymentsList | null>(null);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState("");
  const [confirm, setConfirm] = useState<DeploymentVersion | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [enabling, setEnabling] = useState(false);
  const cacheKey = `${scriptName}:${previewSlug}`;

  function remember(key: string, next: DeploymentsList) {
    cache.current.set(key, next);
    setList(next);
    setNotice(listNotice(next));
  }

  useEffect(() => {
    if (!open) return;
    const place = () => {
      const el = button.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const width = 384;
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
      setCoords({ top: rect.bottom + 8, left });
    };
    place();
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (button.current?.contains(target) || panel.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (confirm) setConfirm(null);
        else setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    document.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [open, confirm]);

  useEffect(() => {
    if (!cloudOrigin || !scriptName) return;
    setConfirm(null);
    setMessage("");
    const hit = cache.current.get(cacheKey);
    if (hit) {
      setList(hit);
      setNotice(listNotice(hit));
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setList(null);
    setLoading(true);
    setNotice("");
    void connectDeployments(cloudOrigin, previewSlug || undefined, controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return;
        remember(cacheKey, next);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setList(null);
          setNotice("Could not load deployments for this Worker.");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [cloudOrigin, scriptName, previewSlug, cacheKey]);

  async function rollback() {
    if (!confirm || !list?.canRollback) return;
    setBusy(true);
    setNotice("");
    try {
      await connectDeploymentRollback(cloudOrigin, confirm.versionId, message);
      onRolledBack();
      const next = await connectDeployments(cloudOrigin, previewSlug || undefined);
      remember(cacheKey, next);
      setConfirm(null);
      setMessage("");
    } catch (reason: unknown) {
      setNotice(reason instanceof Error ? reason.message : "rollback_failed");
    } finally {
      setBusy(false);
    }
  }

  async function enableVersionUrls() {
    setEnabling(true);
    setNotice("");
    try {
      const versionUrls = await connectVersionUrls(cloudOrigin, true);
      setList((current) => {
        if (!current) return current;
        const next = { ...current, versionUrls };
        cache.current.set(cacheKey, next);
        return next;
      });
      const next = await connectDeployments(cloudOrigin, previewSlug || undefined);
      remember(cacheKey, next);
    } catch (reason: unknown) {
      setNotice(reason instanceof Error ? reason.message : "version_urls_failed");
    } finally {
      setEnabling(false);
    }
  }

  const showVersionNotice = list?.lane === "worker" && list.deployments.length > 0 && list.versionUrls && !list.versionUrls.enabled;

  const menu =
    open && coords ? (
      <div
        ref={panel}
        role="dialog"
        aria-label="Deployments"
        className="fixed z-[80] flex w-[24rem] flex-col bg-hyper-base shadow-[var(--hyper-modal-shadow)] outline outline-1 -outline-offset-[0.5px] outline-hyper-ring"
        style={{ top: coords.top, left: coords.left }}
      >
          {confirm && list?.canRollback ? (
            <div className="flex flex-col gap-3 p-3">
              <Text bold size="sm">
                Roll back to {shortId(confirm.versionId)}?
              </Text>
              <Text variant="secondary" size="xs">
                This Worker’s routes and domains switch to that version at 100% traffic. A split deploy becomes a single version. KV, D1, R2, queues, secrets, and other bindings are not reverted — old code against new data can break. The change is not instant everywhere, and open pages can still request newer assets. Cloudflare may refuse if bindings were deleted or Durable Object migrations ran. Force is not sent.
              </Text>
              <label className="flex flex-col gap-1">
                <Text variant="secondary" size="xs">
                  Reason (optional)
                </Text>
                <textarea
                  value={message}
                  maxLength={1000}
                  rows={2}
                  onChange={(event) => setMessage(event.target.value)}
                  className="w-full resize-none bg-hyper-tint px-2 py-1.5 text-[12px] text-hyper-ink outline outline-1 -outline-offset-1 outline-hyper-ring"
                />
              </label>
              {notice ? (
                <Text variant="error" size="xs">
                  {notice}
                </Text>
              ) : null}
              <div className="flex justify-end gap-2">
                <Button size="sm" variant="secondary" disabled={busy} onClick={() => setConfirm(null)}>
                  Cancel
                </Button>
                <Button size="sm" variant="destructive" disabled={busy} onClick={() => void rollback()}>
                  {busy ? "Rolling back…" : "Roll back"}
                </Button>
              </div>
            </div>
          ) : (
            <>
              {showVersionNotice ? (
                <div className="flex flex-col gap-2 border-b border-hyper-line p-3">
                  <Text variant="secondary" size="xs">
                    Version URLs are off, so these deploys have no shareable live-view link. Enabling publishes public workers.dev URLs that use production bindings, not an isolated preview.
                  </Text>
                  <div>
                    <Button size="sm" variant="secondary" disabled={enabling} onClick={() => void enableVersionUrls()}>
                      {enabling ? "Enabling…" : "Enable Version URLs"}
                    </Button>
                  </div>
                </div>
              ) : null}
              <div className="max-h-[320px] overflow-y-auto">
                {loading ? (
                  <div className="p-3">
                    <Text variant="secondary" size="sm">
                      Loading deployments…
                    </Text>
                  </div>
                ) : notice && !list?.deployments.length ? (
                  <div className="p-3">
                    <Text variant="secondary" size="sm">
                      {notice}
                    </Text>
                  </div>
                ) : !list || list.deployments.length === 0 ? (
                  <div className="p-3">
                    <Text variant="secondary" size="sm">
                      No deployments for this {list?.lane === "preview" ? "preview" : "Worker"}.
                    </Text>
                  </div>
                ) : (
                  <ul className="flex flex-col">
                    {list.deployments.map((row) => (
                      <DeploymentItem key={row.id} row={row} canRollback={list.canRollback} onRollback={setConfirm} />
                    ))}
                  </ul>
                )}
              </div>
              {notice && list?.deployments.length ? (
                <div className="border-t border-hyper-line p-3">
                  <Text variant="error" size="xs">
                    {notice}
                  </Text>
                </div>
              ) : null}
            </>
          )}
      </div>
    ) : null;

  return (
    <>
      <button
        ref={button}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className="inline-flex h-8 items-center gap-1.5 bg-hyper-tint px-3 text-[13px] font-medium text-hyper-ink outline outline-1 -outline-offset-1 outline-hyper-ring"
      >
        <RocketIcon size={14} aria-hidden />
        Deployments
        <CaretDownIcon className="size-3 shrink-0 text-hyper-subtle" aria-hidden />
      </button>
      {menu ? createPortal(menu, document.body) : null}
    </>
  );
}

function DeploymentItem({
  row,
  canRollback,
  onRollback,
}: {
  row: DeploymentRow;
  canRollback: boolean;
  onRollback: (version: DeploymentVersion) => void;
}) {
  const when = relativeFrom(row.createdOn);
  const href = row.url || row.versions.find((version) => version.url)?.url || null;
  const rollbackTo = !row.current && canRollback ? row.versions[0] : null;
  const split =
    row.versions.length > 1 ? row.versions.map((version) => `${shortId(version.versionId)} ${version.percentage}%`).join(" · ") : "";
  return (
    <li className="flex items-center gap-3 border-b border-hyper-line px-3 py-2.5 last:border-b-0">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-mono text-[12px] text-hyper-ink">{shortId(row.versions[0]?.versionId || row.id)}</span>
          {row.current ? (
            <span className="bg-hyper-tint px-1.5 py-0.5 text-[10px] font-medium text-hyper-subtle">Current</span>
          ) : null}
        </div>
        <Text variant="secondary" size="xs">
          {when ?? "Unavailable"}
          {row.source ? ` · ${row.source}` : ""}
        </Text>
        {split ? (
          <Text variant="secondary" size="xs">
            {split}
          </Text>
        ) : null}
        {row.message ? (
          <Text variant="secondary" size="xs">
            {row.message}
          </Text>
        ) : null}
      </div>
      {row.current ? null : (
        <div className="flex shrink-0 items-center justify-end gap-1.5">
          {href ? (
            <SecondaryButton icon={<ArrowSquareOutIcon size={12} aria-hidden />} onClick={() => window.open(href, "_blank", "noopener")}>
              View
            </SecondaryButton>
          ) : null}
          {rollbackTo ? (
            <SecondaryButton icon={<ArrowCounterClockwiseIcon size={12} aria-hidden />} onClick={() => onRollback(rollbackTo)}>
              Rollback
            </SecondaryButton>
          ) : null}
        </div>
      )}
    </li>
  );
}

function SecondaryButton({
  icon,
  children,
  onClick,
}: {
  icon: ReactNode;
  children: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex h-6 shrink-0 items-center gap-1 bg-hyper-tint px-2 text-[12px] font-medium text-hyper-ink outline outline-1 -outline-offset-1 outline-hyper-ring hover:bg-hyper-ring"
    >
      {icon}
      {children}
    </button>
  );
}

function listNotice(list: DeploymentsList): string {
  if (list.status === "reconnect") return "Reconnect Cloudflare to read deployments.";
  if (list.status === "unavailable") return "Could not load deployments for this Worker.";
  return "";
}

function shortId(value: string): string {
  return value.replace(/-/g, "").slice(0, 8) || value;
}

function relativeFrom(value: string | null): string | null {
  if (!value) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return value.slice(0, 16).replace("T", " ");
  const sec = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (sec < 60) return "just now";
  if (sec < 3600) return `${Math.round(sec / 60)} minutes ago`;
  if (sec < 86400) return `${Math.round(sec / 3600)} hours ago`;
  return `${Math.round(sec / 86400)} days ago`;
}
