import { Badge } from "@cloudflare/kumo/components/badge";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { ClipboardText } from "@cloudflare/kumo/components/clipboard-text";
import { Input } from "@cloudflare/kumo/components/input";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { Table } from "@cloudflare/kumo/components/table";
import { Text } from "@cloudflare/kumo/components/text";
import { useEffect, useId, useState } from "react";
import {
  connectInviteCreate,
  connectInviteRevoke,
  connectMemberRemove,
  connectOrgLeave,
  connectOrgMembers,
  connectOrgRename,
  type OrgMember,
  type OrgMembers,
  type OrgRef,
} from "../connect-api.ts";
import { formatWhen, ORG_NAME_MAX, orgActions, validOrgName } from "./organization-model.ts";
import { ErrorText, Page } from "./page.tsx";

const errors: Record<string, string> = {
  not_owner: "Only the owner can do that.",
  invalid_email: "Enter a valid email address.",
  invalid_name: `Use 1–${ORG_NAME_MAX} characters.`,
  already_member: "That person is already a member.",
  invite_pending: "That email already has a pending invite.",
  own_email: "That is your own email.",
  invite_cap: "This organization has too many pending invites.",
  member_cap: "This organization has reached its member limit.",
  invite_not_found: "That invite is gone.",
  cannot_remove_owner: "The owner cannot be removed.",
  not_a_member: "That person is no longer a member.",
  owner_cannot_leave: "The owner cannot leave the organization.",
};

function message(reason: unknown): string {
  const code = reason instanceof Error ? reason.message : "request_failed";
  return errors[code] ?? "Something went wrong. Try again.";
}

export function Organization({
  cloudOrigin,
  org,
  accountEmail,
  onChanged,
  onLeft,
}: {
  cloudOrigin: string;
  org: OrgRef | null;
  /** The signed-in Cloudflare email, to spot the current member's own row. */
  accountEmail: string;
  /** The org name or membership changed: refresh status and the org list. */
  onChanged: () => void;
  /** The member left: fall back to the personal org and open Overview. */
  onLeft: () => void;
}) {
  const [data, setData] = useState<OrgMembers | null>(null);
  const [error, setError] = useState("");
  const [name, setName] = useState(org?.name ?? "");
  const [email, setEmail] = useState("");
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<null | { kind: "remove"; member: OrgMember } | { kind: "leave" }>(null);
  const orgId = org?.id ?? "";
  const actions = orgActions(org?.role ?? "member");

  useEffect(() => {
    setName(org?.name ?? "");
  }, [org?.name]);

  useEffect(() => {
    if (!orgId) return;
    const controller = new AbortController();
    setData(null);
    setLink("");
    setError("");
    connectOrgMembers(cloudOrigin, controller.signal)
      .then(setData)
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(message(reason));
      });
    return () => controller.abort();
  }, [cloudOrigin, orgId]);

  async function reload() {
    setData(await connectOrgMembers(cloudOrigin));
  }

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (reason: unknown) {
      setError(message(reason));
    } finally {
      setBusy(false);
    }
  }

  const rename = () =>
    run(async () => {
      const saved = await connectOrgRename(cloudOrigin, name.trim());
      setName(saved);
      onChanged();
    });

  const invite = () =>
    run(async () => {
      const created = await connectInviteCreate(cloudOrigin, email.trim());
      setLink(created.link);
      setEmail("");
      await reload();
    });

  const revoke = (id: string) =>
    run(async () => {
      await connectInviteRevoke(cloudOrigin, id);
      await reload();
    });

  const remove = (member: OrgMember) =>
    run(async () => {
      await connectMemberRemove(cloudOrigin, member.account_id);
      setConfirm(null);
      await reload();
    });

  const leave = () =>
    run(async () => {
      await connectOrgLeave(cloudOrigin);
      setConfirm(null);
      onLeft();
    });

  if (!org) return <Page title="Organization"><Text variant="secondary">Sign in to see your organization.</Text></Page>;

  return (
    <Page title="Organization">
      <section className="flex flex-col gap-3">
        <Text as="h2" bold>
          Name
        </Text>
        {actions.rename ? (
          <form
            className="flex flex-wrap gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void rename();
            }}
          >
            <Input value={name} onChange={(event) => setName(event.target.value)} maxLength={ORG_NAME_MAX} aria-label="Organization name" disabled={busy} />
            <Button type="submit" variant="primary" disabled={busy || !validOrgName(name) || name.trim() === org.name}>
              Save
            </Button>
          </form>
        ) : (
          <Text>{org.name}</Text>
        )}
      </section>

      <section className="flex flex-col gap-3 border-t border-kumo-line pt-4">
        <Text as="h2" bold>
          Members
        </Text>
        {data === null ? (
          <Text variant="secondary">Loading…</Text>
        ) : (
          <LayerCard>
            <Table>
              <Table.Header>
                <Table.Row>
                  <Table.Head>Email</Table.Head>
                  <Table.Head>Role</Table.Head>
                  <Table.Head>Joined</Table.Head>
                  <Table.Head />
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {data.members.map((member) => {
                  const self = member.email.toLowerCase() === accountEmail.toLowerCase();
                  return (
                    <Table.Row key={member.account_id}>
                      <Table.Cell>{member.email}</Table.Cell>
                      <Table.Cell>
                        <Badge variant={member.role === "owner" ? "primary" : "secondary"}>{member.role}</Badge>
                      </Table.Cell>
                      <Table.Cell>{formatWhen(member.joined_at)}</Table.Cell>
                      <Table.Cell>
                        {actions.remove && member.role !== "owner" && !self ? (
                          <Button type="button" size="sm" variant="secondary-destructive" disabled={busy} onClick={() => setConfirm({ kind: "remove", member })}>
                            Remove
                          </Button>
                        ) : actions.leave && self ? (
                          <Button type="button" size="sm" variant="secondary-destructive" disabled={busy} onClick={() => setConfirm({ kind: "leave" })}>
                            Leave
                          </Button>
                        ) : null}
                      </Table.Cell>
                    </Table.Row>
                  );
                })}
              </Table.Body>
            </Table>
          </LayerCard>
        )}
      </section>

      {actions.seeInvites ? (
        <section className="flex flex-col gap-3 border-t border-kumo-line pt-4">
          <Text as="h2" bold>
            Invites
          </Text>
          {data?.invites && data.invites.length > 0 ? (
            <LayerCard>
              <Table>
                <Table.Header>
                  <Table.Row>
                    <Table.Head>Email</Table.Head>
                    <Table.Head>Expires</Table.Head>
                    <Table.Head />
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {data.invites.map((item) => (
                    <Table.Row key={item.id}>
                      <Table.Cell>{item.email}</Table.Cell>
                      <Table.Cell>{formatWhen(item.expires_at)}</Table.Cell>
                      <Table.Cell>
                        {actions.revoke ? (
                          <Button type="button" size="sm" variant="secondary-destructive" disabled={busy} onClick={() => void revoke(item.id)}>
                            Revoke
                          </Button>
                        ) : null}
                      </Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table>
            </LayerCard>
          ) : (
            <Text variant="secondary">No pending invites.</Text>
          )}
          <form
            className="flex flex-wrap gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void invite();
            }}
          >
            <Input type="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="name@example.com" aria-label="Invite email" disabled={busy} />
            <Button type="submit" variant="primary" disabled={busy || !email.trim()}>
              Create invite link
            </Button>
          </form>
          {link ? (
            <div className="flex flex-col gap-2">
              <Text variant="secondary">Copy this link and send it to them. It is shown once, and works for their Cloudflare email only.</Text>
              <ClipboardText text={link} size="sm" />
            </div>
          ) : null}
        </section>
      ) : null}

      <ErrorText>{error}</ErrorText>
      {confirm ? (
        <ConfirmModal
          title={confirm.kind === "remove" ? "Remove member?" : "Leave organization?"}
          confirmLabel={confirm.kind === "remove" ? "Remove" : "Leave"}
          busy={busy}
          onClose={() => setConfirm(null)}
          onConfirm={() => void (confirm.kind === "remove" ? remove(confirm.member) : leave())}
        >
          {confirm.kind === "remove" ? (
            <>
              <Text>{confirm.member.email} will lose access to this organization now.</Text>
              <Banner
                variant="alert"
                title="Their Projects stay"
                description="Projects that member created stay in the org on their Connection. Cloudflare tools on them are refused until the owner runs projects.repoint."
              />
            </>
          ) : (
            <Text>You will lose access to {org.name} and go back to your personal organization.</Text>
          )}
        </ConfirmModal>
      ) : null}
    </Page>
  );
}

function ConfirmModal({
  title,
  confirmLabel,
  busy,
  onClose,
  onConfirm,
  children,
}: {
  title: string;
  confirmLabel: string;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
  children: React.ReactNode;
}) {
  const titleId = useId();
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape" && !busy) onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);
  return (
    <div className="fp-scrim z-50 flex items-start justify-center p-6" role="presentation">
      <div role="dialog" aria-modal="true" aria-labelledby={titleId} className="fp-modal mt-16 w-full max-w-[440px]">
        <div className="flex flex-col gap-3 px-5 py-[18px]">
          <h2 id={titleId} className="text-[16px] font-semibold text-hyper-ink">
            {title}
          </h2>
          {children}
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-hyper-line bg-hyper-sidebar px-5 py-3">
          <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" variant="destructive" disabled={busy} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}
