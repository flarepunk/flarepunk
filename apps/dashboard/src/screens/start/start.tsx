import {
  ArrowRightIcon,
  ArrowSquareOutIcon,
  BookOpenIcon,
  CloudIcon,
  GithubLogoIcon,
  LockSimpleIcon,
} from "@phosphor-icons/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { sourceUrl } from "../../attribution.ts";
import type { DashboardConfig } from "../../config.ts";
import type { ConnectStatus } from "../../connect-api.ts";
import { progressFor } from "../../connect-progress.ts";
import { beginSignIn } from "../../runtime-session.ts";
import { ConnectingView, SplashPage } from "./connecting.tsx";
import { Launch } from "./launch.tsx";

const NO_CLIENT = "This dashboard has no OAuth client configured. Set oauthClientId in /config.json.";

/**
 * The signed-out dashboard: the only sign-in there is. Connect starts the Cloudflare PKCE sign-in in this tab and
 * Cloudflare returns to /callback, which draws the same splash with the same step list. While the app restores a
 * project after signing in, the splash stays up showing "Loading your projects".
 *
 * Every shape of this page is a SplashPage (screens/start/connecting.tsx), which renders the AGPLv3 §7(b) attribution
 * footer from attribution.ts; this file uses sourceUrl() for the first-connect doc link in the running copy's repo.
 */
export function Start({
  config,
  status,
  hold,
  launching,
  resuming = false,
  ensureProject,
  onHold,
  onLaunched,
  onLogout,
  onHome,
}: {
  config: DashboardConfig;
  status: ConnectStatus | null;
  hold: boolean;
  launching: boolean;
  resuming?: boolean;
  ensureProject: (scriptName: string) => Promise<void>;
  onHold: (next: boolean) => void;
  onLaunched: (scriptName: string) => void;
  onLogout: () => void;
  onHome: () => void;
}) {
  const [phase, setPhase] = useState<"idle" | "oauth">("idle");
  const [error, setError] = useState("");
  const home = useRef(onHome);
  home.current = onHome;
  const connected = status?.status === "connected";
  const expired = status?.status === "reconnect_required";
  // A connected status only reaches this screen while the first-run restore is in flight (see app.tsx).
  const setup = launching && connected && !resuming;
  const connecting = !setup && (phase === "oauth" || Boolean(error) || resuming || (connected && hold));

  // The sign-in returns to /callback, never here: a stray path or query only means a reload kept an old URL.
  useEffect(() => {
    if (window.location.pathname !== "/" || window.location.search) home.current();
  }, []);

  /** The public client (PKCE, no secret): Cloudflare returns to /callback, which drives the backend setup. */
  async function startLogin() {
    if (!config.oauthClientId) {
      setError(NO_CLIENT);
      return;
    }
    setError("");
    setPhase("oauth");
    onHold(true);
    try {
      window.location.assign(await beginSignIn(config));
    } catch {
      setPhase("idle");
      onHold(false);
      setError("Could not start the sign-in. Try again.");
    }
  }

  function cancel() {
    setPhase("idle");
    setError("");
    onHold(false);
  }

  if (setup && status) {
    return (
      <SplashPage variant="launch">
        <Launch status={status} ensureProject={ensureProject} onLaunched={onLaunched} onDismiss={onLogout} />
      </SplashPage>
    );
  }

  if (connecting) {
    const progress = progressFor(
      connected ? { flow: "returning", stage: "workers" } : { flow: "first-connect", stage: "authorize" },
    );
    return (
      <SplashPage variant="connecting">
        <ConnectingView
          title={connected ? "Loading your projects…" : "Connecting to Cloudflare…"}
          lead={
            connected
              ? "Keep this tab open. Reading your projects from Cloudflare."
              : "Sending you to Cloudflare. You come straight back here when you approve access."
          }
          steps={progress.steps}
          percent={progress.percent}
          step={progress.step}
          total={progress.total}
          error={error}
          onCancel={cancel}
          onRetry={error ? startLogin : undefined}
        />
      </SplashPage>
    );
  }

  return (
    <SplashPage variant="idle">
      <IdleBody config={config} expired={expired} error={error} onConnect={startLogin} />
    </SplashPage>
  );
}

function IdleBody({
  config,
  expired,
  error,
  onConnect,
}: {
  config: DashboardConfig;
  expired: boolean;
  error: string;
  onConnect: () => void;
}) {
  // The doc lives in the running copy's repo (the same source link the footer uses), else upstream.
  const firstConnect = `${sourceUrl(config.repoUrl)}/blob/main/docs/first-connect.md`;
  return (
    <>
      <div className="fp-start-copy">
        <h1>{expired ? "Cloudflare access expired" : "Cloudflare, with the safety pin out."}</h1>
        <p>
          {expired
            ? "Connect again to renew it. Your projects and settings are safe in your account."
            : "One dashboard for Workers, Pages, D1, R2 and KV. Connect an account to map your projects. First connect sets up a small backend in your account; nothing else deploys until you say so."}
        </p>
      </div>
      {error ? <p className="fp-start-error">{error}</p> : null}
      <div className="fp-start-actions">
        <button type="button" className="fp-start-primary" onClick={onConnect}>
          <CloudIcon weight="fill" />
          Connect to Cloudflare
          <ArrowRightIcon />
        </button>
        {config.docsUrl || config.repoUrl ? (
          <div className="fp-start-secondary-row">
            {config.docsUrl ? (
              <a className="fp-start-secondary" href={config.docsUrl} target="_blank" rel="noreferrer">
                <BookOpenIcon />
                Learn more
                <ArrowSquareOutIcon className="fp-start-external" />
              </a>
            ) : null}
            {config.repoUrl ? (
              <a className="fp-start-secondary" href={config.repoUrl} target="_blank" rel="noreferrer">
                <GithubLogoIcon />
                View on GitHub
                <ArrowSquareOutIcon className="fp-start-external" />
              </a>
            ) : null}
          </div>
        ) : null}
        <p className="fp-start-terms fp-start-first-connect">
          Running the first time?{" "}
          <a href={firstConnect} target="_blank" rel="noreferrer">
            See what resources we build and scopes we ask for.
          </a>
        </p>
      </div>
      <div className="fp-start-consent">
        <p className="fp-start-terms">
          By connecting, you agree to the FlarePunk <Stub className="fp-start-inline">Terms of Service</Stub> and
          acknowledge the <Stub className="fp-start-inline">Privacy Notice</Stub>.
        </p>
        <p className="fp-start-lock">
          <LockSimpleIcon weight="fill" />
          OAuth via Cloudflare, no client secret. Your projects, settings and Cloudflare grant live in a backend in your
          own account — Flarepunk keeps none of it. Revoke anytime in Cloudflare under Manage OAuth authorizations.
        </p>
      </div>
    </>
  );
}

function Stub({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <button type="button" className={className} onClick={(event) => event.preventDefault()}>
      {children}
    </button>
  );
}
