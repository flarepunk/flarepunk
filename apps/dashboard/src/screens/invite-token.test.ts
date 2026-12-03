import assert from "node:assert/strict";
import { test } from "node:test";
import { readInviteToken, takeInviteToken } from "./invite-token.ts";

test("reads t from the hash", () => {
  assert.equal(readInviteToken("#t=abc_DEF-123"), "abc_DEF-123");
  assert.equal(readInviteToken("t=abc"), "abc");
});

test("returns null without a token", () => {
  assert.equal(readInviteToken(""), null);
  assert.equal(readInviteToken("#"), null);
  assert.equal(readInviteToken("#t="), null);
  assert.equal(readInviteToken("#x=1"), null);
});

test("takeInviteToken clears the hash and keeps path and search", () => {
  const calls: string[] = [];
  const token = takeInviteToken({ pathname: "/invite", search: "?a=1", hash: "#t=secret" }, (url) => calls.push(url));
  assert.equal(token, "secret");
  assert.deepEqual(calls, ["/invite?a=1"]);
});

test("takeInviteToken leaves the URL alone when there is no token", () => {
  const calls: string[] = [];
  assert.equal(takeInviteToken({ pathname: "/invite", search: "", hash: "" }, (url) => calls.push(url)), null);
  assert.deepEqual(calls, []);
});
