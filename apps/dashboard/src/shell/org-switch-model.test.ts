import assert from "node:assert/strict";
import { test } from "node:test";
import type { OrgSummary } from "../connect-api.ts";
import { showOrgSwitch } from "./org-switch-model.ts";

const personal: OrgSummary = { id: "o1", name: "Me", role: "owner", personal: true, active: true };
const team: OrgSummary = { id: "o2", name: "Team", role: "member", personal: false, active: false };

test("org switcher is hidden with zero or one org", () => {
  assert.equal(showOrgSwitch([]), false);
  assert.equal(showOrgSwitch([personal]), false);
});

test("org switcher is shown with more than one org", () => {
  assert.equal(showOrgSwitch([personal, team]), true);
});
