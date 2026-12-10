import { CheckCircleIcon, CircleDashedIcon, CircleNotchIcon, WarningIcon, XIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { LICENSE_ID, SOURCE_URL } from "../../attribution.ts";
import type { ProgressStep, StepState } from "../../connect-progress.ts";
import { BrandMark, GlitchMark, Wordmark } from "./brand.tsx";
import { NetLog } from "./netlog.tsx";

/**
 * The dark splash the signed-out dashboard is, in the three shapes it takes: the idle sign-in page, the connecting page
 * with its step list, and the launch/restore page. /callback draws the same shell so the sign-in never changes look.
 */
export function SplashPage({
  variant = "idle",
  children,
}: {
  variant?: "idle" | "connecting" | "launch";
  children: ReactNode;
}) {
  const connecting = variant === "connecting";
  const launch = variant === "launch";
  const mark = launch ? (
    <BrandMark className="fp-start-mark-sm" />
  ) : connecting ? (
    <GlitchMark />
  ) : (
    <div className="fp-start-brand">
      <BrandMark className="fp-start-mark" />
      <Wordmark className="fp-start-wordmark" />
    </div>
  );
  return (
    <div className={`fp-start${connecting ? " is-connecting" : ""}${launch ? " is-launch" : ""}`}>
      <div className="fp-start-glow-bg" />
      {connecting ? <NetLog /> : null}
      <div className="fp-start-bar" aria-hidden />
      <main className={`fp-start-center${connecting ? " is-connecting" : ""}${launch ? " is-launch" : ""}`}>
        {mark}
        {children}
      </main>
      <div className="fp-start-footer">
        <p>
          {/* AGPLv3 §7(b) attribution notice (see NOTICE). Keep it in the UI. */}
          Based on{" "}
          <a href={SOURCE_URL} target="_blank" rel="noreferrer">
            Flarepunk
          </a>
          , © Aubry LLC. Open source under {LICENSE_ID}. Not affiliated with or endorsed by Cloudflare, Inc.
        </p>
      </div>
    </div>
  );
}

/** The connecting body: headline, lead, the one step list, the meter and the two escape hatches. */
export function ConnectingView({
  title,
  lead,
  steps,
  percent,
  step,
  total,
  error = "",
  onCancel,
  onRetry,
}: {
  title: string;
  lead: string;
  steps: ProgressStep[];
  percent: number;
  step: number;
  total: number;
  error?: string;
  onCancel?: () => void;
  onRetry?: () => void;
}) {
  return (
    <>
      <div className="fp-start-copy">
        <h1>{title}</h1>
        <p>{error || lead}</p>
      </div>
      <ol className="fp-start-steps">
        {steps.map((item) => (
          <li key={item.title} className={`fp-start-step is-${item.state}`}>
            <StepMark state={item.state} />
            <span className="fp-start-step-title">{item.title}</span>
            {item.detail ? (
              <span className="fp-start-step-detail" title={item.detail}>
                {item.detail}
              </span>
            ) : (
              <span />
            )}
          </li>
        ))}
      </ol>
      <div
        className="fp-start-meter"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
      >
        <div className="fp-start-meter-track">
          <div className="fp-start-meter-fill" style={{ width: `${percent}%` }} />
        </div>
        <div className="fp-start-meter-meta">
          <span>STEP {step} OF {total}</span>
          <span>{percent}%</span>
        </div>
      </div>
      {onCancel || (error && onRetry) ? (
        <div className="fp-start-connect-actions">
          {error && onRetry ? (
            <button type="button" className="fp-start-retry" onClick={onRetry}>
              Retry
            </button>
          ) : null}
          {onCancel ? (
            <button type="button" className="fp-start-cancel" onClick={onCancel}>
              <XIcon />
              Cancel
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

export function StepMark({ state }: { state: StepState }) {
  if (state === "done") return <CheckCircleIcon className="fp-start-step-icon is-done" weight="fill" aria-hidden />;
  if (state === "active") return <CircleNotchIcon className="fp-start-step-icon is-active" aria-hidden />;
  if (state === "error") return <WarningIcon className="fp-start-step-icon is-error" weight="fill" aria-hidden />;
  return <CircleDashedIcon className="fp-start-step-icon is-wait" aria-hidden />;
}
