export type OrgRole = "owner" | "member";

export type OrgActions = {
  rename: boolean;
  invite: boolean;
  revoke: boolean;
  remove: boolean;
  leave: boolean;
  seeMembers: boolean;
  seeInvites: boolean;
};

/** What a cloud Organization role may do. The server checks the same rules. */
export function orgActions(role: OrgRole): OrgActions {
  const owner = role === "owner";
  return { rename: owner, invite: owner, revoke: owner, remove: owner, leave: !owner, seeMembers: true, seeInvites: owner };
}

export const ORG_NAME_MAX = 60;

export function validOrgName(name: string): boolean {
  const trimmed = name.trim();
  return trimmed.length >= 1 && trimmed.length <= ORG_NAME_MAX;
}

export function formatWhen(value: number | string): string {
  const date = new Date(typeof value === "number" && value < 1e12 ? value * 1000 : value);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString().slice(0, 10);
}
