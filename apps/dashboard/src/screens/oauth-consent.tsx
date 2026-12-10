import { Button } from "@cloudflare/kumo/components/button";
import { Text } from "@cloudflare/kumo/components/text";
import { LockKeyIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { approveConsent, consentBackend, denyUrl, readConsentRequest, redirectHost, type ConsentRequest } from "../oauth-consent.ts";
import { readRuntimeUrl, rememberReturnTo, runtimeSession, normalizeRuntimeUrl } from "../runtime-session.ts";
import { useNavigate } from "../shell/link.tsx";
import { connectErrorMessage } from "./connect-errors.ts";
import { ErrorText } from "./page.tsx";

/**
 * `/oauth/consent` — the one step of an MCP client's authorization that needs the browser's bearer.
 *
 * The runtime's `/oauth/authorize` renders a small page that sends the user here with the original OAuth parameters.
 * Approving posts them to the runtime, which mints the code and answers with the client redirect to follow; denying goes
 * straight back to the client with `error=access_denied` and never reaches the runtime. The parameters are never logged.
 */
export function OAuthConsent() {
  const go = useNavigate();
  const [request] = useState<ConsentRequest | null>(() => {
    try {
      return readConsentRequest(window.location.search);
    } catch {
      return null;
    }
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const runtimeUrl = readRuntimeUrl();
  // The runtime names the backend it is, and the approval happens on the backend this browser has stored. A claim for a
  // different backend is refused here, before any bearer is used.
  const backend = request ? consentBackend(request.runtime, runtimeUrl) : "unknown";
  // Only a URL-shaped claim is shown; anything else is described, not echoed.
  const claimedRuntime = normalizeRuntimeUrl(request?.runtime ?? "");
  const signedIn = runtimeSession() !== null;
  const goRef = useRef(go);
  goRef.current = go;

  useEffect(() => {
    if (!request || signedIn || backend === "mismatch") return;
    // No bearer in this tab: sign in on /connect first. The pending sign-in carries this exact URL, and /callback comes
    // back to it without a reload, so the bearer is still in memory when this screen mounts again.
    rememberReturnTo(`${window.location.pathname}${window.location.search}`);
    goRef.current("/connect");
  }, [request, signedIn, backend]);

  async function approve(): Promise<void> {
    if (!request) return;
    setBusy(true);
    setError("");
    try {
      window.location.assign(await approveConsent(runtimeUrl, request));
    } catch (reason: unknown) {
      setBusy(false);
      // The bearer is gone for good: sign in again and come straight back here.
      if (reason instanceof Error && reason.message === "reconnect_required") {
        rememberReturnTo(`${window.location.pathname}${window.location.search}`);
        go("/connect");
        return;
      }
      setError(connectErrorMessage(reason));
    }
  }

  function deny(): void {
    if (request) window.location.assign(denyUrl(request));
  }

  return (
    <div className="mx-auto flex w-full max-w-[560px] flex-col items-stretch gap-4 px-4 py-10">
      {!request ? (
        <section className="rounded-xl border border-kumo-line bg-kumo-base px-8 py-8">
          <Text variant="heading" size="lg" as="h1">
            This approval link is incomplete
          </Text>
          <Text variant="secondary">
            Start the connection again from the app that asked for access. Nothing was authorized.
          </Text>
        </section>
      ) : backend === "mismatch" ? (
        <section className="rounded-xl border border-kumo-line bg-kumo-base px-8 py-8">
          <Text variant="heading" size="lg" as="h1">
            This approval is for a different backend
          </Text>
          <Text variant="secondary">
            The request came from {claimedRuntime || "an address that is not a backend URL"}. This browser is connected
            to {runtimeUrl}. Approve it on the backend this browser knows: start the connection again from the app that
            asked for access.
          </Text>
          <div className="mt-4 flex">
            <Button variant="primary" onClick={() => go("/connect")}>
              Back to your backend
            </Button>
          </div>
        </section>
      ) : !runtimeUrl ? (
        <section className="rounded-xl border border-kumo-line bg-kumo-base px-8 py-8">
          <Text variant="heading" size="lg" as="h1">
            Connect your backend first
          </Text>
          <Text variant="secondary">
            Approvals are stored in your own backend. Set it up, then start the connection again from the app that asked
            for access.
          </Text>
          <div className="mt-4 flex">
            <Button variant="primary" onClick={() => go("/connect")}>
              Connect
            </Button>
          </div>
        </section>
      ) : (
        <section className="overflow-hidden rounded-xl border border-kumo-line bg-kumo-base">
          <div className="flex flex-col gap-2 px-8 pt-6 pb-5">
            <Text variant="heading" size="lg" as="h1">
              Authorize {request.clientName || "this app"}?
            </Text>
            <Text variant="secondary">
              It is asking to act as you on your backend. It will be able to use your Cloudflare account through the grant
              you already approved, and it stores nothing on Flarepunk servers.
            </Text>
          </div>
          <div className="flex flex-col gap-3 border-t border-kumo-line px-8 py-5">
            <div className="flex flex-col gap-0.5">
              <p className="text-[11px] font-medium tracking-[0.06em] text-kumo-subtle uppercase">Client</p>
              <p className="text-[13px] font-medium break-all text-kumo-default">{request.clientName || request.clientId}</p>
            </div>
            <div className="flex flex-col gap-0.5">
              <p className="text-[11px] font-medium tracking-[0.06em] text-kumo-subtle uppercase">Sends you back to</p>
              <p className="text-[13px] font-medium break-all text-kumo-default">{redirectHost(request.redirectUri)}</p>
              <p className="text-xs break-all text-kumo-subtle">{request.redirectUri}</p>
            </div>
            {request.scope ? (
              <div className="flex flex-col gap-0.5">
                <p className="text-[11px] font-medium tracking-[0.06em] text-kumo-subtle uppercase">Scopes</p>
                <p className="text-xs break-words text-kumo-subtle">{request.scope}</p>
              </div>
            ) : null}
            <p className="flex items-start gap-1.5 text-xs text-kumo-subtle">
              <LockKeyIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              Denying sends you back without granting anything.
            </p>
            <ErrorText>{error}</ErrorText>
          </div>
          <div className="flex flex-wrap justify-end gap-2 border-t border-kumo-line bg-kumo-recessed px-8 py-4">
            <Button variant="secondary" disabled={busy} onClick={deny}>
              Deny
            </Button>
            <Button variant="primary" disabled={busy} onClick={() => void approve()}>
              {busy ? "Approving…" : "Approve"}
            </Button>
          </div>
        </section>
      )}
    </div>
  );
}
