import { CheckCircleIcon, WarningIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import type { DashboardConfig } from "../config.ts";
import { progressFor, type ProgressState } from "../connect-progress.ts";
import { registerDevice } from "../device-key.ts";
import { decideProvisioning } from "../provision-flow.ts";
import {
  provisionApply,
  provisionExchange,
  provisionLookup,
  provisionPlan,
  resourceLabel,
  type ProvisionAccount,
  type ProvisionExchange,
  type ProvisionPlan,
} from "../provision-api.ts";
import {
  beginSignIn,
  consumePendingSignIn,
  exchangeOnRuntime,
  readRuntimeUrl,
  rememberReturnTo,
  saveRuntimeUrl,
  setRuntimeSession,
} from "../runtime-session.ts";
import { connectErrorMessage } from "./connect-errors.ts";
import { ConnectingView, SplashPage } from "./start/connecting.tsx";

/**
 * Where Cloudflare returns after consent. With a remembered backend the runtime exchanges the code itself; without one
 * the stateless provisioner does it, and this screen drives account choice, the adoption confirmation and the streamed
 * setup. The pending sign-in is cleared on every path, including a failure.
 *
 * It renders in the splash shell with the same step list the signed-out screen showed, so the sign-in never changes look.
 */
export function Callback({ config, onDone }: { config: DashboardConfig; onDone: (href?: string) => void }) {
  const [phase, setPhase] = useState<Phase>({
    kind: "working",
    lead: "Keep this tab open. Finishing your Cloudflare sign-in.",
    progress: { flow: "first-connect", stage: "authorize" },
  });
  // A screen that sent the user through sign-in (the consent screen) gets the browser back, without a reload that
  // would drop the bearer.
  const returnTo = useRef("");

  useEffect(() => {
    void run();
    // Once per mount: the callback URL is read here and the pending sign-in is consumed here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function run(): Promise<void> {
    const params = new URLSearchParams(window.location.search);
    const rejected = params.get("error");
    let verifier = "";
    try {
      const pending = consumePendingSignIn(params.get("state"));
      verifier = pending.verifier;
      returnTo.current = pending.returnTo;
    } catch {
      fail(rejected ?? "invalid_state");
      return;
    }
    if (rejected) {
      fail(rejected);
      return;
    }
    const code = params.get("code") ?? "";
    if (!code) {
      fail("oauth_failed");
      return;
    }
    if (!config.oauthClientId) {
      fail("oauth_not_configured");
      return;
    }
    const body = { code, codeVerifier: verifier, redirectUri: config.oauthRedirectUri };

    const known = readRuntimeUrl();
    if (known) {
      setPhase({
        kind: "working",
        lead: "Keep this tab open. Signing in to your backend.",
        progress: { flow: "returning", stage: "checking" },
      });
      try {
        const signed = await exchangeOnRuntime(known, body);
        // Remember this device before the screen moves on: the next reload or new tab then signs in silently. A browser
        // that cannot keep a key is not an error, it just signs in through Cloudflare again.
        await registerDevice(known, signed.token);
        finish();
      } catch (reason: unknown) {
        fail(reason);
      }
      return;
    }

    setPhase({
      kind: "working",
      lead: "Keep this tab open. Reading the accounts you authorized.",
      progress: { flow: "first-connect", stage: "account" },
    });
    let exchange: ProvisionExchange;
    try {
      exchange = await provisionExchange(config.provisionerOrigin, body);
    } catch (reason: unknown) {
      fail(reason);
      return;
    }
    if (exchange.accounts.length === 0) {
      fail("oauth_no_account");
      return;
    }
    if (exchange.accounts.length > 1) {
      setPhase({ kind: "choose-account", continuation: exchange.continuation, accounts: exchange.accounts });
      return;
    }
    await startPlan(exchange.continuation, exchange.accounts[0]);
  }

  /**
   * Reads the plan: an installed backend this browser has forgotten wins, then a conflict stops everything, and adoptable
   * resources need one confirmation first.
   */
  async function startPlan(continuation: string, account: ProvisionAccount): Promise<void> {
    setPhase({
      kind: "working",
      lead: "Keep this tab open. Reading the account you chose.",
      progress: { flow: "first-connect", stage: "account", detail: { account: account.name } },
    });
    // This browser has no backend stored, but the account may already own one. The lookup answers with its URL; the plan
    // below says whether it is installed.
    let existingUrl: string | null = null;
    try {
      existingUrl = (await provisionLookup(config.provisionerOrigin, { continuation, accountId: account.id })).runtimeUrl;
    } catch {
      // A lookup that fails is not a stop: the plan still says whether a backend is installed, and apply resumes.
    }
    let plan: ProvisionPlan;
    try {
      plan = await provisionPlan(config.provisionerOrigin, { continuation, accountId: account.id });
    } catch (reason: unknown) {
      fail(reason);
      return;
    }
    const decision = decideProvisioning(plan, existingUrl);
    if (decision.kind === "existing") {
      setPhase({ kind: "existing", runtimeUrl: decision.runtimeUrl });
      return;
    }
    if (decision.kind === "conflict") {
      setPhase({ kind: "conflict", plan });
      return;
    }
    if (decision.kind === "confirm") {
      setPhase({ kind: "confirm", continuation, plan });
      return;
    }
    await startApply(continuation, plan, []);
  }

  /** Streams the setup. Nothing is written before this call, and it only runs after any adoption is confirmed. */
  async function startApply(continuation: string, plan: ProvisionPlan, adopt: string[]): Promise<void> {
    setPhase({
      kind: "working",
      lead: "Keep this tab open. Flarepunk is setting up your backend.",
      progress: {
        flow: "first-connect",
        stage: "provision",
        detail: {
          provision: plan.release.version ? `Deploying flarepunk-runtime v${plan.release.version}` : undefined,
        },
      },
    });
    try {
      const outcome = await provisionApply(
        config.provisionerOrigin,
        { continuation, accountId: plan.accountId, adopt },
        (event) => {
          if ("done" in event) return;
          setPhase((current) => {
            if (current.kind !== "working") return current;
            const detail: ProgressState["detail"] = { ...current.progress.detail };
            // The provisioner's own steps (storage, backend, database, agents) all belong to "Provisioning resources":
            // the step keeps its place in the list and shows the latest detail the stream sent.
            if (event.detail) detail[event.step] = event.detail;
            return {
              ...current,
              progress: {
                ...current.progress,
                stage: "provision",
                apply: event.step,
                failed: event.state === "error" ? "provision" : current.progress.failed,
                detail,
              },
            };
          });
        },
      );
      if (!outcome.done) {
        fail(outcome.error);
        return;
      }
      const runtimeUrl = saveRuntimeUrl(outcome.runtimeUrl);
      if (outcome.token) {
        setRuntimeSession({ token: outcome.token, expiresAt: outcome.expiresAt ?? "", subject: "" });
        // The first connect hands over a bearer directly: remember this device with it, so the next reload is silent.
        await registerDevice(runtimeUrl, outcome.token);
        finish();
        return;
      }
      // The backend was already installed, so no grant was handed over. Sign in again against it.
      await signInToExistingBackend(runtimeUrl);
    } catch (reason: unknown) {
      fail(reason);
    }
  }

  /**
   * A backend that already exists and is not signed in: store its URL and start a fresh sign-in. The next /callback finds
   * the URL stored and exchanges the new code on the backend instead of the provisioner.
   */
  async function signInToExistingBackend(runtimeUrl: string): Promise<void> {
    setPhase({
      kind: "working",
      lead: "Backend found. Signing you in…",
      progress: {
        flow: "returning",
        stage: "checking",
        detail: { checking: "Your backend is already installed." },
      },
    });
    try {
      saveRuntimeUrl(runtimeUrl);
      // The pending entry was consumed above, so the return trip has to be recorded again for the next callback.
      rememberReturnTo(returnTo.current);
      window.location.assign(await beginSignIn(config));
    } catch (reason: unknown) {
      fail(reason);
    }
  }

  /** Signed in. A screen that asked for the return trip gets it; otherwise the dashboard loads the projects. */
  function finish(): void {
    onDone(returnTo.current || "/");
  }

  function fail(reason: unknown): void {
    setPhase({ kind: "failed", message: connectErrorMessage(reason) });
  }

  return (
    <SplashPage variant="connecting">
      {phase.kind === "working" ? (
        <ConnectingView
          title="Connecting to Cloudflare…"
          lead={phase.lead}
          {...progressFor(phase.progress)}
        />
      ) : phase.kind === "choose-account" ? (
        <AccountChoice
          accounts={phase.accounts}
          onPick={(account) => {
            void startPlan(phase.continuation, account);
          }}
        />
      ) : phase.kind === "existing" ? (
        <ExistingBackend
          onUse={() => void signInToExistingBackend(phase.runtimeUrl)}
          onCancel={() => onDone()}
        />
      ) : phase.kind === "confirm" ? (
        <AdoptionConfirm
          plan={phase.plan}
          onConfirm={() => {
            const adopt = phase.plan.resources
              .filter((resource) => resource.state === "adoptable")
              .map((resource) => resource.name);
            void startApply(phase.continuation, phase.plan, adopt);
          }}
          onCancel={onDone}
        />
      ) : phase.kind === "conflict" ? (
        <ConflictStop plan={phase.plan} onDone={() => onDone()} />
      ) : (
        <Failed message={phase.message} onDone={() => onDone()} />
      )}
    </SplashPage>
  );
}

type Phase =
  | { kind: "working"; lead: string; progress: ProgressState }
  | { kind: "choose-account"; continuation: string; accounts: ProvisionAccount[] }
  | { kind: "existing"; runtimeUrl: string }
  | { kind: "confirm"; continuation: string; plan: ProvisionPlan }
  | { kind: "conflict"; plan: ProvisionPlan }
  | { kind: "failed"; message: string };

function AccountChoice({
  accounts,
  onPick,
}: {
  accounts: ProvisionAccount[];
  onPick: (account: ProvisionAccount) => void;
}) {
  const [picked, setPicked] = useState(accounts[0]?.id ?? "");
  const chosen = accounts.find((account) => account.id === picked);
  return (
    <>
      <div className="fp-start-copy">
        <h1>Choose an account</h1>
        <p>
          You authorized more than one Cloudflare account. Flarepunk sets up the backend in the one you pick. Each account
          gets its own backend; to use a different one later, sign in again.
        </p>
      </div>
      <ul className="fp-start-choices" role="radiogroup" aria-label="Cloudflare accounts">
        {accounts.map((account) => {
          const selected = account.id === picked;
          return (
            <li key={account.id}>
              <label className={`fp-start-choice${selected ? " is-selected" : ""}`}>
                <input
                  type="radio"
                  name="account"
                  checked={selected}
                  onChange={() => setPicked(account.id)}
                />
                <span className="fp-start-choice-dot" aria-hidden />
                <span className="fp-start-choice-title">{account.name}</span>
              </label>
            </li>
          );
        })}
      </ul>
      <div className="fp-start-actions">
        <button type="button" className="fp-start-primary" disabled={!chosen} onClick={() => chosen && onPick(chosen)}>
          Use this account
        </button>
      </div>
    </>
  );
}

/** The offer a new browser gets instead of a second backend: sign in to the one the account already has. */
function ExistingBackend({ onUse, onCancel }: { onUse: () => void; onCancel: () => void }) {
  return (
    <>
      <div className="fp-start-copy">
        <h1>You already have a backend</h1>
        <p>This account already runs Flarepunk. Sign in to it — nothing new is created.</p>
      </div>
      <div className="fp-start-buttons">
        <button type="button" className="fp-start-primary" onClick={onUse}>
          Sign in to it
        </button>
        <button type="button" className="fp-start-cancel" onClick={onCancel}>
          Not now
        </button>
      </div>
    </>
  );
}

function AdoptionConfirm({
  plan,
  onConfirm,
  onCancel,
}: {
  plan: ProvisionPlan;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const adoptable = plan.resources.filter((resource) => resource.state === "adoptable");
  return (
    <>
      <div className="fp-start-copy">
        <h1>Reuse what is already there?</h1>
        <p>
          These resources already exist in this account and look like Flarepunk&apos;s. Flarepunk reuses them instead of
          creating new ones. We never overwrite resources we didn&apos;t create.
        </p>
      </div>
      <ul className="fp-start-list">
        {adoptable.map((resource) => (
          <li key={`${resource.kind}:${resource.name}`} className="fp-start-list-item">
            <CheckCircleIcon className="is-done" weight="fill" aria-hidden />
            <div>
              <p className="fp-start-list-title">{resourceLabel(resource)}</p>
              <p className="fp-start-list-detail">
                {resource.reason || "No Flarepunk installation marker, but it looks like ours."}
              </p>
            </div>
          </li>
        ))}
      </ul>
      <div className="fp-start-buttons">
        <button type="button" className="fp-start-primary" onClick={onConfirm}>
          Use these resources
        </button>
        <button type="button" className="fp-start-cancel" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </>
  );
}

function ConflictStop({ plan, onDone }: { plan: ProvisionPlan; onDone: () => void }) {
  const conflicts = plan.resources.filter((resource) => resource.state === "conflict");
  return (
    <>
      <div className="fp-start-copy">
        <h1>These resources are not ours</h1>
        <p>
          Flarepunk stopped before changing anything. We never overwrite resources we didn&apos;t create. Rename or remove
          them in Cloudflare, then connect again.
        </p>
      </div>
      <ul className="fp-start-list">
        {conflicts.map((resource) => (
          <li key={`${resource.kind}:${resource.name}`} className="fp-start-list-item">
            <WarningIcon className="is-warning" weight="fill" aria-hidden />
            <div>
              <p className="fp-start-list-title">{resourceLabel(resource)}</p>
              <p className="fp-start-list-detail">{resource.reason || "This name is already in use."}</p>
            </div>
          </li>
        ))}
      </ul>
      <div className="fp-start-buttons">
        <button type="button" className="fp-start-primary" onClick={onDone}>
          Back to the dashboard
        </button>
      </div>
    </>
  );
}

function Failed({ message, onDone }: { message: string; onDone: () => void }) {
  return (
    <>
      <div className="fp-start-copy">
        <h1>Setup did not finish</h1>
        <p>{message}</p>
      </div>
      <div className="fp-start-buttons">
        <button type="button" className="fp-start-primary" onClick={onDone}>
          Back to the dashboard
        </button>
      </div>
    </>
  );
}
