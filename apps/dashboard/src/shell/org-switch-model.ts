import type { OrgSummary } from "../connect-api.ts";

/** The switcher shows only when the Account belongs to more than one org. */
export function showOrgSwitch(orgs: readonly OrgSummary[]): boolean {
  return orgs.length > 1;
}
