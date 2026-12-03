import { ArrowRightIcon, XIcon } from "@phosphor-icons/react";
import { useEffect, useId } from "react";
import { ModalAlert } from "../overview/worker-config-modals.tsx";
import { CopyBlock, CopyButton } from "./copy-block.tsx";

// Shown once after a Worker is created with services, and from the overview on demand.
// One primary action, right-aligned; Copy is the ghost action on the left.
export function WranglerModal({
  scriptName,
  snippet,
  count,
  warn = true,
  primaryLabel = "Open project",
  onPrimary,
  onClose,
}: {
  scriptName: string;
  snippet: string;
  count: number;
  warn?: boolean;
  primaryLabel?: string;
  onPrimary: () => void;
  onClose: () => void;
}) {
  const titleId = useId();
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="fp-scrim z-50 flex items-start justify-center p-6" role="presentation" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="fp-modal mt-16 flex max-h-[calc(100vh-8rem)] w-full max-w-[560px] flex-col shadow-[0_24px_64px_#000000CC]"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start gap-3 px-5 pt-[18px]">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <h2 id={titleId} className="text-[16px] font-semibold text-hyper-ink">
              Add this to wrangler.jsonc
            </h2>
            <p className="text-[13px] leading-5 text-hyper-subtle">
              {count} {count === 1 ? "service" : "services"} bound to <span className="font-mono text-hyper-soft">{scriptName}</span>
            </p>
          </div>
          <button type="button" className="flex size-7 shrink-0 items-center justify-center text-hyper-subtle" aria-label="Close" onClick={onClose}>
            <XIcon size={16} />
          </button>
        </div>
        <div className="flex min-h-0 flex-col gap-4 overflow-y-auto px-5 pt-5 pb-6">
          {warn ? (
            <ModalAlert
              title="Paste before your first deploy"
              body="Wrangler replaces the Worker's bindings with whatever the config lists. Missing entries get unbound."
            />
          ) : null}
          <CopyBlock lang="wrangler.jsonc" text={snippet} />
        </div>
        <div className="flex items-center gap-2 border-t border-hyper-line bg-hyper-sidebar px-5 py-3">
          <CopyButton text={snippet} label="Copy config" />
          <span className="flex-1" />
          <button type="button" className="fp-btn fp-btn-primary h-[34px] px-3 text-[13px] font-medium" onClick={onPrimary}>
            {primaryLabel}
            <ArrowRightIcon size={14} />
          </button>
        </div>
      </div>
    </div>
  );
}
