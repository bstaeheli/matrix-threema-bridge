import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BridgeSessionManager } from "../src/session/BridgeSessionManager.js";
import { InMemoryUserLoginStore } from "../src/storage/InMemoryUserLoginStore.js";
import { ThreemaDesktopAdapter } from "../src/threema/ThreemaDesktopAdapter.js";
import { activatePairedProfile } from "../src/threema/profileDirectory.js";
import { ChildWorkerClient } from "../src/worker/ChildWorkerClient.js";

// To the bridge, files of another uid look like files without permissions. Root ignores file modes.
const options = { skip: process.getuid?.() === 0 };
const owner = "@alice:example.com";
const noAccess = /No access to the Threema profile .*uid \d+, gid \d+.*Nothing was changed/;

async function withProfile(
  run: (context: {
    readonly root: string;
    readonly profileDir: string;
    readonly files: () => Promise<string[]>;
    readonly load: () => Promise<boolean>;
    readonly pair: () => Promise<unknown>;
    readonly unpair: () => Promise<boolean>;
    readonly hasLogin: () => Promise<boolean>;
  }) => Promise<void>
): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-profiles-"));
  const logins = new InMemoryUserLoginStore({ profileRoot: root });
  const { loginId, profileDir } = await logins.createUserLogin({ ownerMatrixUserId: owner });
  await logins.updateUserLoginStatus(loginId, "paired");
  await mkdir(path.join(profileDir, "data", "files", "ab"), { recursive: true });
  await mkdir(path.join(profileDir, "temp"));
  for (const file of ["keystorage.bin", "threema.sqlite", "files/ab/blob"]) {
    await writeFile(path.join(profileDir, "data", file), file);
  }
  const files = async () => (await readdir(root, { recursive: true })).sort();
  const adapter = new ThreemaDesktopAdapter({
    profileDir,
    backendHost: {
      loadExistingIdentity: () => Promise.reject(new Error("not used")),
      startPairing: (input) => Promise.resolve({ profileDir: input.profileDir, states: [] })
    }
  });
  const sessions = new BridgeSessionManager({
    logins,
    clientFactory: () => new ChildWorkerClient({ loginId, profileDir })
  });
  try {
    await run({
      root,
      profileDir,
      files,
      load: () => new ChildWorkerClient({ loginId, profileDir }).hasIdentity(),
      pair: () => adapter.startPairing({ keyStoragePassword: "" }),
      unpair: () => sessions.unpairUser(owner),
      hasLogin: async () => (await logins.getDefaultLogin(owner)) !== undefined
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

for (const [inaccessible, loadable] of [
  ["", false],
  ["data", false],
  ["data/keystorage.bin", false],
  ["data/threema.sqlite", false],
  ["data/files", true],
  ["data/files/ab", true],
  ["data/files/ab/blob", true],
  ["temp", true]
] as const) {
  void test(`a profile without access to "${inaccessible}" is neither replaced nor deleted`, options, async () => {
    await withProfile(async ({ profileDir, files, load, pair, unpair, hasLogin }) => {
      const before = await files();
      await chmod(path.join(profileDir, inaccessible), 0o000);
      try {
        if (loadable) assert.equal(await load(), true);
        else await assert.rejects(load(), noAccess);
        await assert.rejects(pair(), noAccess);
        await assert.rejects(unpair(), noAccess);
      } finally {
        await chmod(path.join(profileDir, inaccessible), 0o700);
      }
      assert.deepEqual(await files(), before);
      assert.equal(await hasLogin(), true);
    });
  });
}

void test(
  "a profile in a profiles directory without write access is neither replaced nor deleted",
  options,
  async () => {
    await withProfile(async ({ root, files, load, pair, unpair, hasLogin }) => {
      const before = await files();
      await chmod(root, 0o500);
      try {
        assert.equal(await load(), true);
        await assert.rejects(pair(), noAccess);
        await assert.rejects(unpair(), noAccess);
      } finally {
        await chmod(root, 0o700);
      }
      assert.deepEqual(await files(), before);
      assert.equal(await hasLogin(), true);
    });
  }
);

void test("the first pairing explains a profiles directory without write access", options, async () => {
  await withProfile(async ({ root, profileDir, pair }) => {
    await rm(profileDir, { recursive: true });
    await chmod(root, 0o500);
    try {
      await assert.rejects(pair(), noAccess);
    } finally {
      await chmod(root, 0o700);
    }
    await pair();
  });
});

void test("a dangling key storage link does not hide an unreadable database", options, async () => {
  await withProfile(async ({ profileDir, files, load, pair, unpair }) => {
    const keyStorage = path.join(profileDir, "data", "keystorage.bin");
    await rm(keyStorage);
    await symlink("/nonexistent", keyStorage);
    await chmod(path.join(profileDir, "data", "threema.sqlite"), 0o000);
    const before = await files();
    await assert.rejects(load(), noAccess);
    await assert.rejects(pair(), noAccess);
    await assert.rejects(unpair(), noAccess);
    assert.deepEqual(await files(), before);
  });
});

void test("unrelated files without access do not stop a healthy profile", options, async () => {
  await withProfile(async ({ root, profileDir, load }) => {
    await writeFile(path.join(root, ".keep"), "", { mode: 0o000 });
    await writeFile(path.join(profileDir, "data", "keystorage.bin.bak"), "", { mode: 0o000 });
    assert.equal(await load(), true);
  });
});

void test("unpair deletes the login, the profile and the leftovers of an interrupted pairing", async () => {
  await withProfile(async ({ root, profileDir, files, unpair, hasLogin }) => {
    await writeFile(path.join(root, ".keep"), "");
    await mkdir(`${profileDir}.pairing`);
    await mkdir(`${profileDir}.replaced`);
    assert.equal(await unpair(), true);
    assert.deepEqual(await files(), [".keep"]);
    assert.equal(await hasLogin(), false);
  });
});

void test("unpair keeps the profile if the login cannot be deleted", async () => {
  await withProfile(async ({ root, profileDir, files }) => {
    const before = await files();
    const logins = new InMemoryUserLoginStore({ profileRoot: root });
    const login = await logins.createUserLogin({ ownerMatrixUserId: owner });
    assert.equal(login.profileDir, profileDir);
    logins.deleteUserLogin = () => Promise.reject(new Error("database is down"));
    const sessions = new BridgeSessionManager({ logins, clientFactory: () => assert.fail("not used") });
    await assert.rejects(sessions.unpairUser(owner), /database is down/);
    assert.deepEqual(await files(), before);
  });
});

for (const suffix of [".pairing", ".replaced"]) {
  void test(`a "${suffix}" directory without access stops pairing and unpairing`, options, async () => {
    await withProfile(async ({ profileDir, files, load, pair, unpair, hasLogin }) => {
      await mkdir(`${profileDir}${suffix}`);
      await writeFile(path.join(`${profileDir}${suffix}`, "key"), "other");
      const before = await files();
      await chmod(`${profileDir}${suffix}`, 0o000);
      try {
        assert.equal(await load(), true);
        await assert.rejects(pair(), noAccess);
        await assert.rejects(unpair(), noAccess);
      } finally {
        await chmod(`${profileDir}${suffix}`, 0o700);
      }
      assert.deepEqual(await files(), before);
      assert.equal(await hasLogin(), true);
    });
  });
}

for (const paired of [true, false]) {
  const expected = paired ? "new" : "old";
  for (const next of ["load", "pair"] as const) {
    void test(`an interrupted swap is recovered to the ${expected} profile by the next ${next}`, async () => {
      await withProfile(async (context) => {
        const { root, profileDir } = context;
        const key = path.join("data", "keystorage.bin");
        await writeFile(path.join(profileDir, key), "old");
        await rename(profileDir, `${profileDir}.replaced`);
        if (paired) {
          await mkdir(path.join(`${profileDir}.pairing`, "data"), { recursive: true });
          await writeFile(path.join(`${profileDir}.pairing`, key), "new");
        }
        await context[next]();
        assert.equal(await readFile(path.join(profileDir, key), "utf8"), expected);
        if (next === "pair") {
          // The new attempt is incomplete now. Without the replaced profile it cannot be taken for a complete one.
          const name = path.basename(profileDir);
          assert.deepEqual((await readdir(root)).sort(), [name, `${name}.pairing`]);
          assert.deepEqual(await readdir(`${profileDir}.pairing`), []);
          await rm(profileDir, { recursive: true });
          assert.equal(await context.load(), false);
        }
      });
    });
  }
}

void test("a failed swap says which profile is in use and what to do", options, async () => {
  await withProfile(async ({ root, profileDir }) => {
    await mkdir(`${profileDir}.pairing`);
    await chmod(root, 0o500);
    try {
      await assert.rejects(
        activatePairedProfile(profileDir),
        (error: Error) =>
          /already linked the new device.*previous profile is still in use.*remove the new device.*pair again/.test(
            error.message
          ) &&
          !error.message.includes(root) &&
          (error.cause as NodeJS.ErrnoException).code === "EACCES"
      );
    } finally {
      await chmod(root, 0o700);
    }
    await rm(`${profileDir}.pairing`, { recursive: true });
    await assert.rejects(activatePairedProfile(profileDir), /No profile is in use right now.*restart the bridge/);
    await rm(`${profileDir}.replaced`, { recursive: true });
    await assert.rejects(activatePairedProfile(profileDir), /No profile is in use\. .*pair again/);
  });
});

void test("unpair logs and reports files that it could not delete", options, async () => {
  await withProfile(async ({ root, profileDir }) => {
    const logins = new InMemoryUserLoginStore({ profileRoot: root });
    await logins.createUserLogin({ ownerMatrixUserId: owner });
    const logged: unknown[] = [];
    const sessions = new BridgeSessionManager({
      logins,
      clientFactory: () => assert.fail("not used"),
      logger: { error: (details: unknown) => void logged.push(details) }
    });
    // The access is lost after the check.
    const deleteUserLogin = logins.deleteUserLogin.bind(logins);
    logins.deleteUserLogin = async (loginId) => {
      await chmod(root, 0o500);
      return await deleteUserLogin(loginId);
    };
    try {
      await assert.rejects(
        sessions.unpairUser(owner),
        (error: Error) =>
          error.name === "UserFacingError" &&
          /some of its files could not be deleted\. Ask your bridge administrator/.test(error.message) &&
          !error.message.includes(root)
      );
    } finally {
      await chmod(root, 0o700);
    }
    assert.equal((logged[0] as { dir: string }).dir, profileDir);
  });
});
