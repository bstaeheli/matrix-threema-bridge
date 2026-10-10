import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { createDesktopBackendBuildWiring, extractImportMetaEnvKeys } from "../src/threema/DesktopBackendBuildWiring.js";

void test("creates Desktop alias mappings for a headless bridge build", () => {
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

void test("creates define entries for Desktop import.meta.env values", () => {
  const wiring = createDesktopBackendBuildWiring("upstream");

  assert.equal(wiring.importMetaEnv.BUILD_VARIANT, "consumer");
  assert.equal(wiring.importMetaEnv.BUILD_ENVIRONMENT, "sandbox");
  assert.equal(wiring.define["import.meta.env.BUILD_VARIANT"], '"consumer"');
  assert.equal(wiring.define["import.meta.env.KEY_STORAGE_PATH"], '["data","keystorage.bin"]');
  assert.equal(wiring.define["import.meta.env.LOG_PATH.BACKEND_WORKER"], '["data","debug-bw.log"]');
});

void test("wires the Work, SFU and RTC stats env keys required by upstream beta66", () => {
  const sandbox = createDesktopBackendBuildWiring("upstream");
  assert.equal(sandbox.importMetaEnv.WORK_SERVER_LEGACY_URL, "https://ds-apip-work.test.threema.ch/");
  assert.equal(sandbox.importMetaEnv.WORK_SERVER_URL, "https://work.test.threema.ch/");
  assert.equal(sandbox.define["import.meta.env.SFU_TOKEN"], "undefined");
  assert.equal(sandbox.define["import.meta.env.ALLOW_RTC_STATS_RECORDING"], "false");

  const live = createDesktopBackendBuildWiring("upstream", { environment: "live" });
  assert.equal(live.importMetaEnv.WORK_SERVER_LEGACY_URL, "https://ds-apip-work.threema.ch/");
  assert.equal(live.importMetaEnv.WORK_SERVER_URL, "https://work.threema.ch/");
});

void test("extracts import.meta.env keys from Desktop source", () => {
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
