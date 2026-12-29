import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { HeadlessBackendRuntimeLoader } from "../src/threema/HeadlessBackendRuntimeLoader.js";
import { findImageRuntimeArtifact, HeadlessThreemaBackendHost } from "../src/threema/HeadlessThreemaBackendHost.js";

// Verifies the WI-9 fast path: when a prebuilt artifact is provided and exists, the loader
// imports it directly and does NOT re-bundle the vendor source. We point upstreamRoot at a
// non-existent directory so a real esbuild build would fail — if the call resolves, the loader
// must have taken the prebuilt path.
void test("loadExistingIdentity imports the prebuilt artifact instead of rebuilding", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "prebuilt-runtime-"));
  try {
    const artifact = path.join(dir, "headless-backend-runtime.mjs");
    await writeFile(
      artifact,
      [
        "export async function loadExistingIdentityWithHeadlessBackend(input) {",
        "  return {",
        "    disconnect: async () => {},",
        "    sendTextMessage: async (identity, text) => ({ messageId: `stub-${identity}-${text}` })",
        "  };",
        "}"
      ].join("\n"),
      "utf8"
    );

    const loader = new HeadlessBackendRuntimeLoader({
      upstreamRoot: path.join(dir, "does-not-exist"),
      buildWiring: { aliases: [], importMetaEnv: {}, define: {} },
      prebuiltArtifactPath: artifact
    });

    const identity = await loader.loadExistingIdentity({
      keyStoragePassword: "pw",
      profileDir: "/tmp/profile"
    });

    assert.equal(identity.profileDir, "/tmp/profile");
    assert.equal(typeof identity.sendTextMessage, "function");
    const sent = await identity.sendTextMessage!("ABCD1234", "hi");
    assert.equal(sent.messageId, "stub-ABCD1234-hi");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

void test("falls back to building when the prebuilt artifact path does not exist", async () => {
  // A missing prebuilt path must not short-circuit; with a bogus upstreamRoot the in-place build
  // then fails, proving the loader did attempt to build rather than silently using the artifact.
  const loader = new HeadlessBackendRuntimeLoader({
    upstreamRoot: path.join(tmpdir(), "nonexistent-upstream-root"),
    buildWiring: { aliases: [], importMetaEnv: {}, define: {} },
    prebuiltArtifactPath: path.join(tmpdir(), "nope", "headless-backend-runtime.mjs")
  });

  await assert.rejects(loader.loadExistingIdentity({ keyStoragePassword: "pw", profileDir: "/tmp/profile" }));
});

void test("the image artifact is used only on request, and a missing one is an error", async () => {
  const upstreamRoot = await mkdtemp(path.join(tmpdir(), "image-runtime-"));
  const artifact = path.join(
    upstreamRoot,
    "apps/desktop/.matrix-threema-bridge-runtime-prebuilt/headless-backend-runtime-live.mjs"
  );
  try {
    await mkdir(path.dirname(artifact), { recursive: true });
    await writeFile(
      artifact,
      'export async function loadExistingIdentityWithHeadlessBackend() { return { ownThreemaIdentity: "IMAGE001" }; }'
    );
    assert.equal(await findImageRuntimeArtifact("live", upstreamRoot), undefined);

    process.env.BRIDGE_PREBUILT_RUNTIME = "1";
    assert.equal(await findImageRuntimeArtifact("live", upstreamRoot), artifact);
    await assert.rejects(findImageRuntimeArtifact("sandbox", upstreamRoot), /Rebuild the image/);

    // Without the vendor sources a preflight or a build would fail, so this load used neither.
    const host = new HeadlessThreemaBackendHost({ upstreamRoot, prebuiltArtifactPath: artifact, skipPreflight: true });
    const identity = await host.loadExistingIdentity({ keyStoragePassword: "pw", profileDir: "/tmp/profile" });
    assert.equal(identity.ownThreemaIdentity, "IMAGE001");
  } finally {
    delete process.env.BRIDGE_PREBUILT_RUNTIME;
    await rm(upstreamRoot, { recursive: true, force: true });
  }
});
