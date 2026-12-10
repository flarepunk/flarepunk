import { Button } from "@cloudflare/kumo/components/button";
import { Text } from "@cloudflare/kumo/components/text";
import { CheckCircleIcon, WarningIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import type { DashboardConfig } from "../config.ts";
import { progressFor, type ProgressState } from "../connect-progress.ts";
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
import { ConnectProgressCard, connectErrorMessage } from "./connect.tsx";

/**
 * Where Cloudflare returns after consent. With a remembered backend the runtime exchanges the code itself; without one
 * the stateless provisioner does it, and this screen drives account choice, the adoption confirmation and the streamed
 * setup. The pending sign-in is cleared on every path, including a failure.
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
        await exchangeOnRuntime(known, body);
        finish(known);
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
    const detail: ProgressState["detail"] = {
      backend: plan.release.version
        ? `Deploying flarepunk-runtime v${plan.release.version} (sha256 ${plan.release.runtimeSha256.slice(0, 12)}…)`
        : undefined,
    };
    setPhase({
      kind: "working",
      lead: "Keep this tab open. Flarepunk is setting up your backend.",
      progress: { flow: "first-connect", stage: "storage", detail },
    });
    try {
      const outcome = await provisionApply(
        config.provisionerOrigin,
        { continuation, accountId: plan.accountId, adopt },
        (event) => {
          if ("done" in event) return;
          setPhase((current) => {
            if (current.kind !== "working") return current;
            const next: ProgressState["detail"] = { ...current.progress.detail };
            if (event.detail) next[event.step] = event.detail;
            return {
              ...current,
              progress: {
                ...current.progress,
                stage: event.step,
                failed: event.state === "error" ? event.step : current.progress.failed,
                detail: next,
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
        finish(runtimeUrl);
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

  /** Signed in. A screen that asked for the return trip gets it; otherwise the backend is ready to use. */
  function finish(runtimeUrl: string): void {
    if (returnTo.current) {
      onDone(returnTo.current);
      return;
    }
    setPhase({ kind: "ready", runtimeUrl });
  }

  function fail(reason: unknown): void {
    setPhase({ kind: "failed", message: connectErrorMessage(reason) });
  }

  return (
    <div className="mx-auto flex w-full max-w-[560px] flex-col items-stretch gap-4 px-4 py-10">
      {phase.kind === "working" ? (
        <ConnectProgressCard
          projectName=""
          progress={progressFor(phase.progress)}
          lead={phase.lead}
          title="Setting up your backend…"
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
          runtimeUrl={phase.runtimeUrl}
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
      ) : phase.kind === "ready" ? (
        <Ready runtimeUrl={phase.runtimeUrl} onDone={() => onDone()} />
      ) : (
        <Failed message={phase.message} onDone={() => onDone()} />
      )}
    </div>
  );
}

type Phase =
  | { kind: "working"; lead: string; progress: ProgressState }
  | { kind: "choose-account"; continuation: string; accounts: ProvisionAccount[] }
  | { kind: "existing"; runtimeUrl: string }
  | { kind: "confirm"; continuation: string; plan: ProvisionPlan }
  | { kind: "conflict"; plan: ProvisionPlan }
  | { kind: "ready"; runtimeUrl: string }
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
    <section className="overflow-hidden rounded-xl border border-kumo-line bg-kumo-base">
      <div className="flex flex-col gap-2 px-8 pt-6 pb-5">
        <Text variant="heading" size="lg" as="h1">
          Choose an account
        </Text>
        <Text variant="secondary">
          You authorized more than one Cloudflare account. Flarepunk sets up the backend in the one you pick. Each account
          gets its own backend; to use a different one later, sign in again.
        </Text>
      </div>
      <div
        className="flex flex-col gap-1.5 border-t border-kumo-line px-5 py-3.5"
        role="radiogroup"
        aria-label="Cloudflare accounts"
      >
        {accounts.map((account) => {
          const selected = account.id === picked;
          return (
            <label
              key={account.id}
              className={`flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2 ${selected ? "bg-kumo-brand/10 ring-1 ring-kumo-brand/40" : "hover:bg-kumo-fill"}`}
            >
              <input className="sr-only" type="radio" name="account" checked={selected} onChange={() => setPicked(account.id)} />
              <span
                className={`flex size-4 shrink-0 items-center justify-center rounded-full ring-2 ${selected ? "bg-kumo-brand/20 ring-kumo-brand" : "ring-kumo-line"}`}
                aria-hidden
              >
                {selected ? <span className="size-2 rounded-full bg-kumo-brand" /> : null}
              </span>
              <span className="min-w-0">
                <span className="block truncate text-[13px] font-medium text-kumo-default">{account.name}</span>
              </span>
            </label>
          );
        })}
      </div>
      <div className="flex justify-end border-t border-kumo-line bg-kumo-recessed px-8 py-4">
        <Button variant="primary" disabled={!chosen} onClick={() => chosen && onPick(chosen)}>
          Use this account
        </Button>
      </div>
    </section>
  );
}

/** The offer a new browser gets instead of a second backend: sign in to the one the account already has. */
function ExistingBackend({
  runtimeUrl,
  onUse,
  onCancel,
}: {
  runtimeUrl: string;
  onUse: () => void;
  onCancel: () => void;
}) {
  return (
    <section className="overflow-hidden rounded-xl border border-kumo-line bg-kumo-base">
      <div className="flex flex-col gap-2 px-8 pt-6 pb-5">
        <Text variant="heading" size="lg" as="h1">
          You already have a backend
        </Text>
        <Text variant="secondary">
          This account already runs Flarepunk. Signing in to it keeps your projects, settings and activity, and nothing new
          is created.
        </Text>
        <p className="mt-1 rounded-md bg-kumo-fill px-3 py-2 text-xs break-all text-kumo-default">
          Use your existing backend at {runtimeUrl}
        </p>
      </div>
      <div className="flex flex-wrap justify-end gap-2 border-t border-kumo-line bg-kumo-recessed px-8 py-4">
        <Button variant="secondary" onClick={onCancel}>
          Not now
        </Button>
        <Button variant="primary" onClick={onUse}>
          Use your existing backend
        </Button>
      </div>
    </section>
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
    <section className="overflow-hidden rounded-xl border border-kumo-line bg-kumo-base">
      <div className="flex flex-col gap-2 px-8 pt-6 pb-5">
        <Text variant="heading" size="lg" as="h1">
          Reuse what is already there?
        </Text>
        <Text variant="secondary">
          These resources already exist in this account and look like Flarepunk&apos;s. Flarepunk reuses them instead of
          creating new ones. We never overwrite resources we didn&apos;t create.
        </Text>
      </div>
      <ul className="flex flex-col gap-3 border-t border-kumo-line px-8 py-5">
        {adoptable.map((resource) => (
          <li key={`${resource.kind}:${resource.name}`} className="flex items-start gap-3">
            <CheckCircleIcon className="mt-0.5 size-3.5 shrink-0 text-kumo-brand" aria-hidden />
            <div className="min-w-0">
              <p className="text-[13px] font-medium text-kumo-default">{resourceLabel(resource)}</p>
              <p className="text-xs text-kumo-subtle">
                {resource.reason || "No Flarepunk installation marker, but it looks like ours."}
              </p>
            </div>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap justify-end gap-2 border-t border-kumo-line bg-kumo-recessed px-8 py-4">
        <Button variant="secondary" onClick={onCancel}>
          Cancel
        </Button>
        <Button variant="primary" onClick={onConfirm}>
          Use these resources
        </Button>
      </div>
    </section>
  );
}

function ConflictStop({ plan, onDone }: { plan: ProvisionPlan; onDone: () => void }) {
  const conflicts = plan.resources.filter((resource) => resource.state === "conflict");
  return (
    <section className="overflow-hidden rounded-xl border border-kumo-line bg-kumo-base">
      <div className="flex flex-col gap-2 px-8 pt-6 pb-5">
        <Text variant="heading" size="lg" as="h1">
          These resources are not ours
        </Text>
        <Text variant="secondary">
          Flarepunk stopped before changing anything. We never overwrite resources we didn&apos;t create. Rename or remove
          them in Cloudflare, then connect again.
        </Text>
      </div>
      <ul className="flex flex-col gap-3 border-t border-kumo-line px-8 py-5">
        {conflicts.map((resource) => (
          <li key={`${resource.kind}:${resource.name}`} className="flex items-start gap-3">
            <WarningIcon className="mt-0.5 size-3.5 shrink-0 text-kumo-warning" weight="fill" aria-hidden />
            <div className="min-w-0">
              <p className="text-[13px] font-medium text-kumo-default">{resourceLabel(resource)}</p>
              <p className="text-xs text-kumo-subtle">{resource.reason || "This name is already in use."}</p>
            </div>
          </li>
        ))}
      </ul>
      <div className="flex justify-end border-t border-kumo-line bg-kumo-recessed px-8 py-4">
        <Button variant="secondary" onClick={onDone}>
          Back to the dashboard
        </Button>
      </div>
    </section>
  );
}

function Ready({ runtimeUrl, onDone }: { runtimeUrl: string; onDone: () => void }) {
  return (
    <section className="overflow-hidden rounded-xl border border-kumo-line bg-kumo-base">
      <div className="flex flex-col gap-2 px-8 pt-6 pb-5">
        <Text variant="heading" size="lg" as="h1">
          Your backend is ready
        </Text>
        <Text variant="secondary">
          Your projects, settings and activity are stored in your own Cloudflare account now. Flarepunk keeps nothing.
        </Text>
        <p className="mt-1 rounded-md bg-kumo-fill px-3 py-2 text-xs break-all text-kumo-default">{runtimeUrl}</p>
      </div>
      <div className="flex justify-end border-t border-kumo-line bg-kumo-recessed px-8 py-4">
        <Button variant="primary" onClick={onDone}>
          Continue
        </Button>
      </div>
    </section>
  );
}

function Failed({ message, onDone }: { message: string; onDone: () => void }) {
  return (
    <section className="overflow-hidden rounded-xl border border-kumo-line bg-kumo-base">
      <div className="flex flex-col gap-2 px-8 pt-6 pb-5">
        <Text variant="heading" size="lg" as="h1">
          Setup did not finish
        </Text>
        <Text variant="error">{message}</Text>
      </div>
      <div className="flex justify-end border-t border-kumo-line bg-kumo-recessed px-8 py-4">
        <Button variant="secondary" onClick={onDone}>
          Back to the dashboard
        </Button>
      </div>
    </section>
  );
}
