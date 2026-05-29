import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.js";

const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

test("loads the development example config", async () => {
  const config = await loadConfig(path.join(workspaceRoot, "dev", "config", "bridge.dev.yaml.example"));

  assert.equal(config.homeserver.domain, "localhost");
  assert.equal(config.database.type, "postgres");
  assert.equal(config.threema.environment, "sandbox");
  assert.equal(config.logging.format, "json");
});
