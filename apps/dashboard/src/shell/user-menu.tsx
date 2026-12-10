import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { useKumoToastManager } from "@cloudflare/kumo/components/toast";
import { Text } from "@cloudflare/kumo/components/text";
import { Avatar } from "@cloudflare/kumo/primitives/avatar";
import { BuildingsIcon, GithubLogoIcon, HeadsetIcon, LinkIcon, SignOutIcon } from "@phosphor-icons/react";
import { LICENSE_ID, SOURCE_URL, sourceUrl } from "../attribution.ts";
import { shortAccountId } from "../connect-api.ts";
import { runtimeOrigin } from "../service-apis/transport.ts";

/** Release version baked in at build time (vite.config.ts `releaseVersion`). */
const APP_VERSION = typeof __FP_VERSION__ === "string" ? __FP_VERSION__ : "";

export type Account = { name: string; detail: string };

export function avatarInitial(value: string): string {
  const trimmed = value.trim();
  const local = trimmed.includes("@") ? trimmed.slice(0, trimmed.indexOf("@")) : trimmed;
  const match = local.match(/[A-Za-z0-9]/);
  return match?.[0]?.toUpperCase() ?? "A";
}

/**
 * The account the menu shows. No members means one signed-in Cloudflare account: its name (or a neutral label) and its
 * short id. One or more members is an installation with its own people, so the member list stays what the detail says.
 */
export function accountFrom(
  members: { subject: string; role: string }[],
  userName?: string,
  accountId?: string,
): Account {
  const name = userName?.trim();
  if (members.length === 0) return { name: name || "Cloudflare account", detail: shortAccountId(accountId) };
  if (members.length > 1) return { name: name || "Account", detail: `${members.length} members` };
  const member = members[0];
  if (!member || member.subject === "local") return { name: name || "Local", detail: member?.role ?? "" };
  return { name: name || member.subject, detail: member.role };
}

export function UserMenu({
  account,
  open,
  onOpenChange,
  onOrganization,
  onSupport,
  onLogout,
  repoUrl,
}: {
  account: Account;
  repoUrl?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOrganization: () => void;
  onSupport: () => void;
  onLogout: () => void;
}) {
  const toasts = useKumoToastManager();
  // The user's own backend. Empty before one is known, and then there is no URL to copy.
  const workerUrl = runtimeOrigin();

  async function copyWorkerUrl(): Promise<void> {
    try {
      await navigator.clipboard.writeText(workerUrl);
      toasts.add({ title: "Worker URL copied", description: workerUrl, timeout: 3000 });
    } catch {
      // No clipboard (insecure context, denied permission): show the URL so it can be copied by hand.
      toasts.add({ title: "Could not copy", description: workerUrl, timeout: 3000 });
    }
  }

  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenu.Trigger
        render={
          <button
            type="button"
            className={`rounded-[18px] p-0.5 ${open ? "ring-1 ring-hyper-primary" : ""}`}
            aria-label="Account"
          />
        }
      >
        <Avatar.Root className="flex size-8 items-center justify-center overflow-hidden rounded-full border border-hyper-ring bg-hyper-tint text-[13px] font-medium text-hyper-ink">
          <Avatar.Fallback>{avatarInitial(account.name)}</Avatar.Fallback>
        </Avatar.Root>
      </DropdownMenu.Trigger>
      <DropdownMenu.Content className="z-50 w-60" align="end">
        <div className="flex flex-col gap-0.5 px-2 pt-1.5 pb-2.5">
          <Text as="p" bold>
            {account.name}
          </Text>
          {account.detail ? (
            <Text as="p" variant="secondary" size="xs">
              {account.detail}
            </Text>
          ) : null}
        </div>
        <DropdownMenu.Separator />
        {/* Hidden until the 6B members gate is run (2026-11-30).
        <DropdownMenu.Item icon={BuildingsIcon} onClick={onOrganization}>
          Organization
        </DropdownMenu.Item>
        */}
        {workerUrl ? (
          <DropdownMenu.Item
            icon={LinkIcon}
            onClick={() => {
              void copyWorkerUrl();
            }}
          >
            Copy worker URL
          </DropdownMenu.Item>
        ) : null}
        <DropdownMenu.Item icon={HeadsetIcon} onClick={onSupport}>
          Contact Support
        </DropdownMenu.Item>
        <DropdownMenu.Item icon={GithubLogoIcon} onClick={() => window.open(sourceUrl(repoUrl), "_blank", "noopener,noreferrer")}>
          View GitHub
        </DropdownMenu.Item>
        <DropdownMenu.Separator />
        <DropdownMenu.Item icon={SignOutIcon} variant="danger" onClick={onLogout}>
          Logout
        </DropdownMenu.Item>
        <DropdownMenu.Separator />
        {/* AGPLv3 §7(b) attribution notice (see NOTICE). Keep it in the UI. */}
        <p className="px-2 pt-1 pb-1.5 text-[11px] leading-snug text-hyper-muted">
          Based on{" "}
          <a className="underline" href={SOURCE_URL} target="_blank" rel="noreferrer">
            Flarepunk
          </a>
          , © Aubry LLC. {LICENSE_ID}.
          {APP_VERSION ? <span className="mt-0.5 block font-mono text-hyper-muted">v{APP_VERSION}</span> : null}
        </p>
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}
