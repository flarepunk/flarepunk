import { Button } from "@cloudflare/kumo/components/button";
import { Text } from "@cloudflare/kumo/components/text";
import { useEffect, useRef, useState } from "react";
import { connectInviteAccept, connectInvitePeek, InviteAcceptError, type InvitePeek } from "../connect-api.ts";
import { ErrorText, Page } from "./page.tsx";

const INVALID = "This invite is no longer valid";

function acceptMessage(reason: unknown): string {
  if (reason instanceof InviteAcceptError) {
    if (reason.message === "invite_email_mismatch") return `This invite is for ${reason.emailMasked}`;
    if (reason.message === "invite_invalid") return INVALID;
    if (reason.message === "already_member") return "You are already a member of this organization.";
  }
  return "Could not accept the invite. Try again.";
}

/**
 * Shown for a signed-in session on `/invite`. The token lives in memory only (the parent read it from the hash).
 * `onJoined` runs after the server has switched the session to the org.
 */
export function Invite({
  cloudOrigin,
  token,
  onJoined,
  onCancel,
}: {
  cloudOrigin: string;
  token: string | null;
  onJoined: () => void;
  onCancel: () => void;
}) {
  const [peek, setPeek] = useState<InvitePeek | null>(null);
  const [error, setError] = useState(token ? "" : INVALID);
  const [busy, setBusy] = useState(false);
  const joined = useRef(onJoined);
  joined.current = onJoined;

  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    connectInvitePeek(cloudOrigin, token, controller.signal)
      .then(setPeek)
      .catch(() => {
        if (!controller.signal.aborted) setError(INVALID);
      });
    return () => controller.abort();
  }, [cloudOrigin, token]);

  async function join() {
    if (!token) return;
    setBusy(true);
    setError("");
    try {
      await connectInviteAccept(cloudOrigin, token);
      joined.current();
    } catch (reason: unknown) {
      setError(acceptMessage(reason));
      setBusy(false);
    }
  }

  return (
    <Page title={peek ? `Join ${peek.org_name}?` : "Invite"}>
      {peek ? <Text variant="secondary">This invite is for {peek.email_masked}.</Text> : error ? null : <Text variant="secondary">Checking the invite…</Text>}
      <ErrorText>{error}</ErrorText>
      <div className="flex gap-2">
        <Button type="button" variant="primary" disabled={busy || !peek} onClick={() => void join()}>
          {busy ? "Joining…" : "Join"}
        </Button>
        <Button type="button" variant="secondary" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </Page>
  );
}
