import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ThreemaDesktopAdapter } from "../src/threema/ThreemaDesktopAdapter.js";
import {
  NoThreemaIdentityError,
  ThreemaBackendIntegrationBlockedError
} from "../src/threema/ThreemaBridgeClient.js";

test("returns false when no Threema key storage exists in the profile", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "bridge-profile-"));

  try {
    const adapter = new ThreemaDesktopAdapter({ profileDir });

    assert.equal(await adapter.hasIdentity(), false);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

test("returns true when current Threema key storage exists in the profile", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "bridge-profile-"));

  try {
    await mkdir(path.join(profileDir, "data"), { recursive: true });
    await writeFile(path.join(profileDir, "data", "keystorage.bin"), "");

    const adapter = new ThreemaDesktopAdapter({ profileDir });

    assert.equal(await adapter.hasIdentity(), true);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

test("returns true when deprecated Threema key storage exists in the profile", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "bridge-profile-"));

  try {
    await mkdir(path.join(profileDir, "data"), { recursive: true });
    await writeFile(path.join(profileDir, "data", "keystorage.pb3"), "");

    const adapter = new ThreemaDesktopAdapter({ profileDir });

    assert.equal(await adapter.hasIdentity(), true);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

test("rejects loading an existing identity when no key storage exists", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "bridge-profile-"));

  try {
    const adapter = new ThreemaDesktopAdapter({ profileDir });

    await assert.rejects(
      adapter.loadExistingIdentity({ keyStoragePassword: "" }),
      NoThreemaIdentityError
    );
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

test("reports the exact upstream blocker for loading an existing identity", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "bridge-profile-"));
  let loadAttemptProfileDir: string | undefined;

  try {
    await mkdir(path.join(profileDir, "data"), { recursive: true });
    await writeFile(path.join(profileDir, "data", "keystorage.bin"), "");

    const adapter = new ThreemaDesktopAdapter({
      profileDir,
      backendHost: {
        async loadExistingIdentity(options) {
          loadAttemptProfileDir = options.profileDir;
          throw new ThreemaBackendIntegrationBlockedError("Backend.createFromKeyStorage is not wired");
        }
      }
    });

    await assert.rejects(adapter.loadExistingIdentity({ keyStoragePassword: "" }), {
      name: ThreemaBackendIntegrationBlockedError.name,
      message: /Backend\.createFromKeyStorage/
    });
    assert.equal(loadAttemptProfileDir, profileDir);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});
