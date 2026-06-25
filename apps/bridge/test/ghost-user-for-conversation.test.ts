import assert from "node:assert/strict";
import { test } from "node:test";
import { ghostUserIdForConversation } from "../src/storage/remote-users.js";

const DOMAIN = "localhost";

void test("contact- prefix → ghost for that contact identity", () => {
  assert.equal(ghostUserIdForConversation("contact-ECHOECHO", DOMAIN), "@threema_echoecho:localhost");
});

void test("contact- with mixed-case identity is sanitised", () => {
  assert.equal(ghostUserIdForConversation("contact-ABCD1234", DOMAIN), "@threema_abcd1234:localhost");
});

void test("group- prefix → ghost for the creator (first segment after 'group-')", () => {
  assert.equal(ghostUserIdForConversation("group-CREATOR-abcdef0123456789", DOMAIN), "@threema_creator:localhost");
});

void test("group- with single-segment id (no trailing suffix) → ghost for creator", () => {
  assert.equal(ghostUserIdForConversation("group-CREATOR", DOMAIN), "@threema_creator:localhost");
});

void test("unknown prefix → undefined", () => {
  assert.equal(ghostUserIdForConversation("unknown-XXXX", DOMAIN), undefined);
});

void test("empty string → undefined", () => {
  assert.equal(ghostUserIdForConversation("", DOMAIN), undefined);
});

void test("group- with empty creator segment → undefined", () => {
  // "group-" with nothing after the dash means creatorIdentity === ""
  assert.equal(ghostUserIdForConversation("group-", DOMAIN), undefined);
});
