import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Text } from "@cloudflare/kumo/components/text";
import { Avatar } from "@cloudflare/kumo/primitives/avatar";
import { BuildingsIcon, HeadsetIcon, SignOutIcon } from "@phosphor-icons/react";

export type Account = { name: string; detail: string };

export function avatarInitial(value: string): string {
  const trimmed = value.trim();
  const local = trimmed.includes("@") ? trimmed.slice(0, trimmed.indexOf("@")) : trimmed;
  const match = local.match(/[A-Za-z0-9]/);
  return match?.[0]?.toUpperCase() ?? "A";
}

export function accountFrom(members: { subject: string; role: string }[], userName?: string): Account {
  const name = userName?.trim();
  if (members.length !== 1) {
    return { name: name || "Account", detail: members.length > 1 ? `${members.length} members` : "" };
  }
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
}: {
  account: Account;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOrganization: () => void;
  onSupport: () => void;
  onLogout: () => void;
}) {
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
        <DropdownMenu.Item icon={HeadsetIcon} onClick={onSupport}>
          Contact Support
        </DropdownMenu.Item>
        <DropdownMenu.Separator />
        <DropdownMenu.Item icon={SignOutIcon} variant="danger" onClick={onLogout}>
          Logout
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}
