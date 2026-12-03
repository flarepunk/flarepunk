import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { BuildingsIcon, CheckIcon } from "@phosphor-icons/react";
import type { OrgSummary } from "../connect-api.ts";
import { showOrgSwitch } from "./org-switch-model.ts";

export function OrgSwitch({
  orgs,
  open,
  onOpenChange,
  onSwitch,
}: {
  orgs: OrgSummary[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSwitch: (orgId: string) => void;
}) {
  if (!showOrgSwitch(orgs)) return null;
  const active = orgs.find((org) => org.active);
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenu.Trigger
        render={
          <button
            type="button"
            className={`fp-btn fp-btn-secondary h-[34px] max-w-[180px] gap-1.5 px-2.5 text-[13px] font-medium ${open ? "ring-1 ring-hyper-primary" : ""}`}
            aria-label="Switch organization"
          />
        }
      >
        <BuildingsIcon size={14} className="shrink-0 text-hyper-primary" aria-hidden />
        <span className="truncate max-md:hidden">{active?.name ?? "Organization"}</span>
      </DropdownMenu.Trigger>
      <DropdownMenu.Content className="z-50 w-60" align="end">
        {orgs.map((org) => (
          <DropdownMenu.Item key={org.id} icon={org.active ? CheckIcon : undefined} onClick={() => (org.active ? undefined : onSwitch(org.id))}>
            {org.name}
          </DropdownMenu.Item>
        ))}
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}
