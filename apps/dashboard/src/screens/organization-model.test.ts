import assert from "node:assert/strict";
import { test } from "node:test";
import { formatWhen, orgActions, validOrgName } from "./organization-model.ts";

test("owner can rename, invite, revoke and remove, and cannot leave", () => {
  assert.deepEqual(orgActions("owner"), { rename: true, invite: true, revoke: true, remove: true, leave: false, seeMembers: true, seeInvites: true });
});

test("member can only leave and sees members, not invites", () => {
  assert.deepEqual(orgActions("member"), { rename: false, invite: false, revoke: false, remove: false, leave: true, seeMembers: true, seeInvites: false });
});

test("org name is 1 to 60 trimmed characters", () => {
  assert.equal(validOrgName("  "), false);
  assert.equal(validOrgName(" a "), true);
  assert.equal(validOrgName("x".repeat(60)), true);
  assert.equal(validOrgName("x".repeat(61)), false);
});

test("formatWhen reads seconds, milliseconds and ISO strings", () => {
  assert.equal(formatWhen(1_700_000_000), "2023-11-14");
  assert.equal(formatWhen(1_700_000_000_000), "2023-11-14");
  assert.equal(formatWhen("2023-11-14T01:00:00Z"), "2023-11-14");
  assert.equal(formatWhen("nope"), "");
});
