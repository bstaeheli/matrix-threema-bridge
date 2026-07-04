import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createAllowedUserMatcher, loadConfig } from "../src/config.js";

const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const exampleConfigPath = path.join(workspaceRoot, "dev", "config", "bridge.dev.yaml.example");

/** Load the example config with extra YAML appended (for config-variant tests). */
async function loadExampleWithExtra(extraYaml: string) {
  const base = await readFile(exampleConfigPath, "utf8");
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "bridge-config-"));
  try {
    const configPath = path.join(tempDir, "config.yaml");
    await writeFile(configPath, `${base}\n${extraYaml}\n`);
    return await loadConfig(configPath);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

void test("loads the development example config", async () => {
  const config = await loadConfig(path.join(workspaceRoot, "dev", "config", "bridge.dev.yaml.example"));

  assert.equal(config.homeserver.domain, "localhost");
  assert.equal(config.database.type, "postgres");
  assert.equal(config.threema.environment, "sandbox");
  assert.equal(config.logging.format, "json");
  assert.equal(config.appservice.as_token, "REPLACE_WITH_RANDOM_TOKEN");
  assert.equal(config.appservice.hs_token, "REPLACE_WITH_RANDOM_TOKEN");
  assert.equal(config.appservice.sender_localpart, "threemabot");
  assert.equal(config.appservice.id, "matrix-threema-bridge");
  assert.deepEqual(config.bridge.allowed_users, ["@*:localhost"]);
  // Double puppeting is opt-in: absent block defaults to disabled.
  assert.equal(config.double_puppet.enabled, false);
  assert.equal(config.double_puppet.as_token, undefined);
});

void test("double_puppet enabled with as_token parses", async () => {
  const config = await loadExampleWithExtra('double_puppet:\n  enabled: true\n  as_token: "dp-token"');

  assert.equal(config.double_puppet.enabled, true);
  assert.equal(config.double_puppet.as_token, "dp-token");
});

void test("double_puppet enabled without as_token is rejected", async () => {
  await assert.rejects(loadExampleWithExtra("double_puppet:\n  enabled: true"), /as_token/);
});

void test("createAllowedUserMatcher denies all when no patterns given (fail-closed)", () => {
  const matcher = createAllowedUserMatcher(undefined);
  assert.equal(matcher("@anyone:example.com"), false);
});

void test("createAllowedUserMatcher denies all when empty array given (fail-closed)", () => {
  const matcher = createAllowedUserMatcher([]);
  assert.equal(matcher("@anyone:example.com"), false);
});

void test("createAllowedUserMatcher matches glob patterns", () => {
  const matcher = createAllowedUserMatcher(["@*:example.com", "@admin:other.org"]);
  assert.equal(matcher("@user:example.com"), true);
  assert.equal(matcher("@admin:other.org"), true);
  assert.equal(matcher("@user:other.org"), false);
  assert.equal(matcher("@someone:third.net"), false);
});

void test("createAllowedUserMatcher treats special regex characters literally except *", () => {
  const matcher = createAllowedUserMatcher(["@user.name+tag:my.server.com"]);
  assert.equal(matcher("@user.name+tag:my.server.com"), true);
  assert.equal(matcher("@userXname+tag:myXserverXcom"), false);
});
