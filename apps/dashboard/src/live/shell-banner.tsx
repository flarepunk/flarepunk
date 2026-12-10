import { ArrowClockwiseIcon, CircleNotchIcon, InfoIcon, WarningIcon } from "@phosphor-icons/react";

/**
 * The thin strip above the shell header for "reload" / "update" prompts. Square, token-coloured and using the same
 * `fp-btn` buttons as the modals, so it reads as part of the app rather than a stock Kumo banner.
 */
export function ShellBanner({
  tone = "info",
  title,
  description,
  action,
}: {
  tone?: "info" | "alert";
  title?: string;
  description: string;
  action?: { label: string; busyLabel?: string; busy?: boolean; onClick: () => void };
}) {
  const alert = tone === "alert";
  const Icon = alert ? WarningIcon : InfoIcon;
  return (
    <div
      role={alert ? "alert" : "status"}
      className={`flex shrink-0 items-center gap-3 border-b px-5 py-2 max-sm:flex-wrap ${
        alert ? "border-hyper-warning/30 bg-hyper-warning/10" : "border-hyper-primary/30 bg-hyper-primary/10"
      }`}
    >
      <Icon size={16} weight="fill" className={`shrink-0 ${alert ? "text-hyper-warning" : "text-hyper-primary"}`} aria-hidden />
      <p className="min-w-0 flex-1 text-[13px] leading-[1.4] text-hyper-subtle">
        {title ? <span className="mr-1.5 font-semibold text-hyper-ink">{title}</span> : null}
        {description}
      </p>
      {action ? (
        <button
          type="button"
          className="fp-btn fp-btn-primary fp-btn-sm shrink-0 text-[12px]"
          disabled={action.busy}
          aria-busy={action.busy || undefined}
          onClick={action.onClick}
        >
          {action.busy ? (
            <CircleNotchIcon size={14} className="fp-connect-spin" aria-hidden />
          ) : (
            <ArrowClockwiseIcon size={14} weight="bold" aria-hidden />
          )}
          {action.busy ? (action.busyLabel ?? action.label) : action.label}
        </button>
      ) : null}
    </div>
  );
}
