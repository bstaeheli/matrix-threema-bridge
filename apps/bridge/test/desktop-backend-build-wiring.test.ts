import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import {
  createDesktopBackendBuildWiring,
  extractImportMetaEnvKeys
} from "../src/threema/DesktopBackendBuildWiring.js";

test("creates Desktop alias mappings for a headless bridge build", () => {
  const upstreamRoot = path.resolve("vendor", "threema-desktop");
  const wiring = createDesktopBackendBuildWiring(upstreamRoot);

  assert.deepEqual(
    wiring.aliases.map((alias) => alias.find),
    ["~/electron", "~/common/dom/crypto/random", "~/common", "~/app", "~/test", "~/worker", "~/translations"]
  );
  assert.equal(
    wiring.aliases.find((alias) => alias.find === "~/common")?.replacement,
    path.join(upstreamRoot, "apps", "desktop", "src", "common")
  );
});

test("creates define entries for Desktop import.meta.env values", () => {
  const wiring = createDesktopBackendBuildWiring("upstream");

  assert.equal(wiring.importMetaEnv.BUILD_VARIANT, "consumer");
  assert.equal(wiring.importMetaEnv.BUILD_ENVIRONMENT, "sandbox");
  assert.equal(wiring.define["import.meta.env.BUILD_VARIANT"], "\"consumer\"");
  assert.equal(wiring.define["import.meta.env.KEY_STORAGE_PATH"], "[\"data\",\"keystorage.bin\"]");
  assert.equal(
    wiring.define["import.meta.env.LOG_PATH.BACKEND_WORKER"],
    "[\"data\",\"debug-bw.log\"]"
  );
});

test("extracts import.meta.env keys from Desktop source", () => {
  assert.deepEqual(
    extractImportMetaEnvKeys(`
      import.meta.env.BUILD_VARIANT;
      import.meta.env.BUILD_ENVIRONMENT;
      import.meta.env.BUILD_VARIANT;
      // <define:import.meta.env.LOG_PATH.BACKEND_WORKER>
    `),
    ["BUILD_ENVIRONMENT", "BUILD_VARIANT"]
  );
});
