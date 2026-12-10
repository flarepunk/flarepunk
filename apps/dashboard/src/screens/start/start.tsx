import { LICENSE_ID, SOURCE_URL } from "../../attribution.ts";
import {
  ArrowRightIcon,
  ArrowSquareOutIcon,
  BookOpenIcon,
  CheckCircleIcon,
  CircleDashedIcon,
  CircleNotchIcon,
  CloudIcon,
  GithubLogoIcon,
  LockSimpleIcon,
  XIcon,
} from "@phosphor-icons/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { accountLabel, reconnectCloudflare, type ConnectStatus, type WorkerChoice } from "../../connect-api.ts";
import { BrandMark, GlitchMark, Wordmark } from "./brand.tsx";
import { connectingCopy, type ConnectPhase } from "./connect-copy.ts";
import { Launch } from "./launch.tsx";
import { NetLog } from "./netlog.tsx";

const errors: Record<string, string> = {
  invalid_scope: "Cloudflare rejected a requested scope. Add that scope on the OAuth client, then connect again.",
  oauth_failed: "Cloudflare did not complete the sign-in. Try again.",
  oauth_no_refresh: "The grant cannot be refreshed. Enable refresh grants on the OAuth client and connect again.",
  oauth_no_account: "Cloudflare did not return an account for this grant.",
  invalid_state: "That login expired. Connect again.",
  rate_limited: "Too many login attempts. Wait a minute and try again.",
};

type StepState = "done" | "active" | "wait";
type Step = { title: string; detail: string; state: StepState };
type Phase = ConnectPhase;

export function Start({
  docsUrl = "",
  repoUrl = "",
  status,
  hold,
  launching,
  resuming = false,
  ensureProject,
  onHold,
  onGranted,
  onLaunched,
  onLogout,
  onHome,
}: {
  docsUrl?: string;
  repoUrl?: string;
  status: ConnectStatus | null;
  hold: boolean;
  launching: boolean;
  resuming?: boolean;
  ensureProject: (scriptName: string) => Promise<void>;
  onHold: (next: boolean) => void;
  onGranted: () => void;
  onLaunched: (scriptName: string) => void;
  onLogout: () => void;
  onHome: () => void;
}) {
  const [phase, setPhase] = useState<Phase>(() => {
    if (status?.status === "connected") return "discover";
    if (hold) return "oauth";
    return "idle";
  });
  const [error, setError] = useState("");
  const home = useRef(onHome);
  const granted = useRef(onGranted);
  home.current = onHome;
  granted.current = onGranted;
  const connecting = (!launching || resuming) && (phase !== "idle" || Boolean(error) || resuming);
  const setup = launching && status?.status === "connected" && !resuming;

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const code = params.get("error");
    const rejected = params.get("scope");
    if (code === "invalid_scope" && rejected) {
      setError(`Cloudflare rejected the scope ${rejected}. Add it on the OAuth client, then connect again.`);
    } else if (code) {
      setError(errors[code] ?? "Cloudflare login failed.");
      setPhase("oauth");
    }
    if (code || window.location.pathname !== "/" || window.location.search) home.current();
  }, []);

  useEffect(() => {
    if (launching || error || status?.status !== "connected") return;
    granted.current();
  }, [status?.status, error, launching]);

  useEffect(() => {
    if (error || launching) return;
    if (status?.status === "connected" && (status.scriptName || resuming)) setPhase("build");
  }, [error, launching, resuming, status?.status, status?.scriptName]);

  useEffect(() => {
    if (status?.status === "connected" || hold) return;
    setPhase("idle");
    setError("");
  }, [status?.status, hold]);

  /** Sign-in happens on /connect, in this tab: the PKCE return lands on /callback, which keeps the bearer in memory. */
  function startLogin() {
    setError("");
    setPhase("oauth");
    onHold(true);
    reconnectCloudflare();
  }

  function cancel() {
    setPhase("idle");
    setError("");
    onHold(false);
  }

  const progress = progressFor({ phase, error, status, workers: null, picked: status?.scriptName || "" });

  return (
    <div className={`fp-start${connecting ? " is-connecting" : ""}${setup ? " is-launch" : ""}`}>
      <div className="fp-start-glow-bg" />
      {connecting ? <NetLog /> : null}
      <div className="fp-start-bar" aria-hidden />

      <main className={`fp-start-center${connecting ? " is-connecting" : ""}${setup ? " is-launch" : ""}`}>
        {setup ? (
          <BrandMark className="fp-start-mark-sm" />
        ) : connecting ? (
          <GlitchMark />
        ) : (
          <div className="fp-start-brand">
            <BrandMark className="fp-start-mark" />
            <Wordmark className="fp-start-wordmark" />
          </div>
        )}

        {setup && status ? (
          <Launch
            status={status}
            ensureProject={ensureProject}
            onLaunched={onLaunched}
            onDismiss={onLogout}
          />
        ) : connecting ? (
          <ConnectingBody
            phase={phase}
            approved={status?.status === "connected"}
            progress={progress}
            error={error}
            onCancel={cancel}
            onRetry={status?.status === "connected" ? () => granted.current() : startLogin}
          />
        ) : (
          <IdleBody pending={status?.status === "pending"} error="" docsUrl={docsUrl} repoUrl={repoUrl} onConnect={startLogin} />
        )}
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

function IdleBody({
  pending,
  error,
  docsUrl,
  repoUrl,
  onConnect,
}: {
  pending: boolean;
  error: string;
  docsUrl: string;
  repoUrl: string;
  onConnect: () => void;
}) {
  return (
    <>
      <div className="fp-start-copy">
        <h1>{pending ? "Sign-in not finished" : "Cloudflare, with the safety pin out."}</h1>
        <p>
          {pending
            ? "Cloudflare did not finish the grant. Connect again to continue. Nothing was stored yet."
            : "One dashboard for Workers, Pages, D1, R2 and KV. Connect an account to map your projects — nothing deploys until you say so."}
        </p>
      </div>
      {error ? <p className="fp-start-error">{error}</p> : null}
      <div className="fp-start-actions">
        <button type="button" className="fp-start-primary" onClick={onConnect}>
          <CloudIcon weight="fill" />
          Connect to Cloudflare
          <ArrowRightIcon />
        </button>
        {docsUrl || repoUrl ? (
          <div className="fp-start-secondary-row">
            {docsUrl ? (
              <a className="fp-start-secondary" href={docsUrl} target="_blank" rel="noreferrer">
                <BookOpenIcon />
                Learn more
                <ArrowSquareOutIcon className="fp-start-external" />
              </a>
            ) : null}
            {repoUrl ? (
              <a className="fp-start-secondary" href={repoUrl} target="_blank" rel="noreferrer">
                <GithubLogoIcon />
                View on GitHub
                <ArrowSquareOutIcon className="fp-start-external" />
              </a>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="fp-start-consent">
        <p className="fp-start-terms">
          By connecting, you agree to the FlarePunk <Stub className="fp-start-inline">Terms of Service</Stub> and
          acknowledge the <Stub className="fp-start-inline">Privacy Notice</Stub>.
        </p>
        <p className="fp-start-lock">
          <LockSimpleIcon weight="fill" />
          OAuth via Cloudflare. Your records stay in Cloudflare; our copy of your token and cache is locked with a key only this browser holds. Revoke anytime.
        </p>
      </div>
    </>
  );
}

function ConnectingBody({
  phase,
  approved,
  progress,
  error,
  onCancel,
  onRetry,
}: {
  phase: Phase;
  approved: boolean;
  progress: ReturnType<typeof progressFor>;
  error: string;
  onCancel: () => void;
  onRetry: () => void;
}) {
  return (
    <>
      <div className="fp-start-copy">
        <h1>Connecting to Cloudflare…</h1>
        <p>{connectingCopy({ phase, approved, error })}</p>
      </div>
      <ol className="fp-start-steps">
        {progress.steps.map((step) => (
          <li key={step.title} className={`fp-start-step is-${step.state}`}>
            <StepMark state={step.state} />
            <span className="fp-start-step-title">{step.title}</span>
            {step.detail ? <span className="fp-start-step-detail" title={step.detail}>
                {step.detail}
              </span> : <span />}
          </li>
        ))}
      </ol>
      <div className="fp-start-meter" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress.percent}>
        <div className="fp-start-meter-track">
          <div className="fp-start-meter-fill" style={{ width: `${progress.percent}%` }} />
        </div>
        <div className="fp-start-meter-meta">
          <span>STEP {progress.step} OF 4</span>
          <span>{progress.percent}%</span>
        </div>
      </div>
      <div className="fp-start-connect-actions">
        {error ? (
          <button type="button" className="fp-start-retry" onClick={onRetry}>
            Retry
          </button>
        ) : null}
        <button type="button" className="fp-start-cancel" onClick={onCancel}>
          <XIcon />
          Cancel
        </button>
      </div>
    </>
  );
}

function StepMark({ state }: { state: StepState }) {
  if (state === "done") return <CheckCircleIcon className="fp-start-step-icon is-done" weight="fill" aria-hidden />;
  if (state === "active") return <CircleNotchIcon className="fp-start-step-icon is-active" aria-hidden />;
  return <CircleDashedIcon className="fp-start-step-icon is-wait" aria-hidden />;
}

function Stub({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <button type="button" className={className} onClick={(event) => event.preventDefault()}>
      {children}
    </button>
  );
}

function progressFor({
  phase,
  error,
  status,
  workers,
  picked,
}: {
  phase: Phase;
  error: string;
  status: ConnectStatus | null;
  workers: WorkerChoice[] | null;
  picked: string;
}): { percent: number; step: number; steps: Step[] } {
  const email = status?.email?.trim() || "";
  const account = accountDetail(status);
  const found = workerDetail(workers);
  if (error) {
    return {
      percent: phase === "build" ? 72 : phase === "discover" ? 40 : 8,
      step: phase === "build" ? 4 : phase === "discover" ? 3 : 1,
      steps: [
        phase === "oauth" || phase === "idle"
          ? active("Approve access", "That didn't finish. Try again.")
          : done("Connected", email),
        phase === "discover" || phase === "build" ? done("Find your account", account) : wait("Find your account", account),
        phase === "build"
          ? done("Check your setup", found)
          : phase === "discover"
            ? active("Check your setup", found)
            : wait("Check your setup", ""),
        phase === "build" ? active("Environment details", picked) : wait("Environment details", ""),
      ],
    };
  }
  if (phase === "build") {
    return {
      percent: 88,
      step: 4,
      steps: [
        done("Connected", email),
        done("Find your account", account),
        done("Check your setup", found),
        active("Environment details", picked ? `Loading ${picked}…` : "Almost ready…"),
      ],
    };
  }
  if (phase === "discover" && status?.status === "connected") {
    return {
      percent: workers ? 62 : 48,
      step: 3,
      steps: [
        done("Connected", email),
        done("Find your account", account),
        active("Check your setup", found || "Looking for projects…"),
        wait("Environment details", ""),
      ],
    };
  }
  return {
    percent: 18,
    step: 1,
    steps: [
      active("Approve access", "Sending you to Cloudflare."),
      wait("Find your account", ""),
      wait("Check your setup", ""),
      wait("Environment details", ""),
    ],
  };
}

function accountDetail(status: ConnectStatus | null): string {
  return accountLabel(status);
}

function workerDetail(workers: WorkerChoice[] | null): string {
  if (!workers) return "";
  if (workers.length === 0) return "No projects found yet.";
  const noun = workers.length === 1 ? "project" : "projects";
  return `${workers.length} ${noun}${workers.length === 50 ? "…" : ""}`;
}

function done(title: string, detail: string): Step {
  return { title, detail, state: "done" };
}

function active(title: string, detail: string): Step {
  return { title, detail, state: "active" };
}

function wait(title: string, detail: string): Step {
  return { title, detail, state: "wait" };
}
