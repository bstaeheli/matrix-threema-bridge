import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createAllowedUserMatcher, DEFAULT_WORKER_STARTUP_TIMEOUT_SECONDS, loadConfig } from "../src/config.js";

const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const exampleConfigPath = path.join(workspaceRoot, "dev", "config", "bridge.dev.yaml.example");

/** The example config with the placeholder tokens replaced, as an operator has to do it. */
async function readExample(): Promise<string> {
  return (await readFile(exampleConfigPath, "utf8")).replaceAll("REPLACE_WITH_RANDOM_TOKEN", "test-token");
}

/** Load the example config with extra YAML appended (for config-variant tests). */
async function loadExampleWithExtra(extraYaml = "") {
  const base = await readExample();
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
  const config = await loadExampleWithExtra();

  assert.equal(config.homeserver.domain, "localhost");
  assert.equal(config.database.type, "postgres");
  assert.equal(config.threema.environment, "sandbox");
  assert.equal(config.logging.format, "json");
  assert.equal(config.appservice.as_token, "test-token");
  assert.equal(config.appservice.hs_token, "test-token");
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

/** Load the example config with extra keys inserted into the `threema:` block. */
async function loadExampleWithThreemaKeys(threemaYaml: string) {
  const base = await readExample();
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "bridge-config-"));
  try {
    const configPath = path.join(tempDir, "config.yaml");
    await writeFile(configPath, base.replace(/^threema:\n/m, `threema:\n${threemaYaml}\n`));
    return await loadConfig(configPath);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

void test("worker startup timeout defaults, is configurable, and can be overridden by env", async () => {
  const envKey = "BRIDGE_WORKER_STARTUP_TIMEOUT_SECONDS";
  const previous = process.env[envKey];
  delete process.env[envKey];
  try {
    const defaults = await loadExampleWithExtra();
    assert.equal(defaults.threema.worker_startup_timeout_seconds, DEFAULT_WORKER_STARTUP_TIMEOUT_SECONDS);

    const configured = await loadExampleWithThreemaKeys("  worker_startup_timeout_seconds: 900");
    assert.equal(configured.threema.worker_startup_timeout_seconds, 900);

    await assert.rejects(loadExampleWithThreemaKeys("  worker_startup_timeout_seconds: 0"));
    await assert.rejects(loadExampleWithThreemaKeys("  worker_startup_timeout_seconds: 2147484"));
    const maxed = await loadExampleWithThreemaKeys("  worker_startup_timeout_seconds: 2147483");
    assert.equal(maxed.threema.worker_startup_timeout_seconds, 2147483);

    process.env[envKey] = "1200";
    assert.equal((await loadExampleWithExtra()).threema.worker_startup_timeout_seconds, 1200);

    process.env[envKey] = "2147483";
    assert.equal((await loadExampleWithExtra()).threema.worker_startup_timeout_seconds, 2147483);
    process.env[envKey] = "2147484";
    await assert.rejects(loadExampleWithExtra(), /BRIDGE_WORKER_STARTUP_TIMEOUT_SECONDS/);

    process.env[envKey] = "soon";
    await assert.rejects(loadExampleWithExtra(), /BRIDGE_WORKER_STARTUP_TIMEOUT_SECONDS/);
  } finally {
    if (previous === undefined) {
      delete process.env[envKey];
    } else {
      process.env[envKey] = previous;
    }
  }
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

void test("unknown keys are reported with their path, and do not stop the start", async () => {
  const keysOf = async (file: string, change: (yaml: string) => string = (yaml) => yaml) => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "bridge-config-"));
    try {
      const yaml = await readFile(path.join(workspaceRoot, file), "utf8");
      const configPath = path.join(tempDir, "config.yaml");
      await writeFile(configPath, change(yaml.replaceAll(/REPLACE_WITH_RANDOM_TOKEN|GENERATE_ME/g, "test-token")));
      const reported: (readonly string[])[] = [];
      await loadConfig(configPath, (keys) => reported.push(keys));
      return reported;
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  };
  const production = "docker/config.production.yaml.example";
  assert.deepEqual(await keysOf("dev/config/bridge.dev.yaml.example"), []);
  assert.deepEqual(await keysOf(production), []);
  assert.deepEqual(
    await keysOf(production, (yaml) => `${yaml.replace("allowed_users:", "allowed_user:")}\ndoublepuppet: { a: 1 }\n`),
    [["bridge.allowed_user", "doublepuppet"]]
  );
});
