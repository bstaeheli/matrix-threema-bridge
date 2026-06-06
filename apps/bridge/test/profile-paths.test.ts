import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { createProfileResolver } from "../src/storage/profile-paths.js";

const profileRoot = "/var/lib/bridge/profiles";

void test("resolves a valid login id to a directory directly under the profile root", () => {
  const resolver = createProfileResolver(profileRoot);
  // base64url-shaped id (the production createLoginId charset) and a hyphenated id both pass.
  assert.equal(resolver.resolve("aB3-_xYz0123456789ABCD"), path.join(profileRoot, "aB3-_xYz0123456789ABCD"));
  assert.equal(resolver.resolve("alice-login"), path.join(profileRoot, "alice-login"));
});

void test("rejects login ids containing path separators or traversal segments (SEC-06)", () => {
  const resolver = createProfileResolver(profileRoot);
  for (const malicious of ["..", "../etc", "../../etc/passwd", "a/b", "a\\b", ".", "foo/../../bar"]) {
    assert.throws(() => resolver.resolve(malicious), /Invalid login id/, `expected "${malicious}" to be rejected`);
  }
});

void test("rejects an empty login id and absolute paths", () => {
  const resolver = createProfileResolver(profileRoot);
  assert.throws(() => resolver.resolve(""), /Invalid login id/);
  assert.throws(() => resolver.resolve("/etc/passwd"), /Invalid login id/);
});

void test("the resolved path is always strictly contained in the profile root", () => {
  const resolver = createProfileResolver(profileRoot);
  const resolved = resolver.resolve("login123");
  const relative = path.relative(profileRoot, resolved);
  assert.ok(!relative.startsWith(".."));
  assert.ok(!path.isAbsolute(relative));
});
