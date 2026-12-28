import { access, constants, lstat, mkdir, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";

const { R_OK, W_OK, X_OK } = constants;

/** " (running as uid X, gid Y)", or nothing on platforms without POSIX ids. */
export function describeProcessUser(): string {
  return process.getuid === undefined ? "" : ` (running as uid ${process.getuid()}, gid ${process.getgid?.()})`;
}

/**
 * Rejects if this process may not read and write the files that loading an existing profile needs,
 * typically because the bridge now runs under another uid. A missing profile passes.
 */
export async function assertProfileLoadable(profileDir: string): Promise<void> {
  const dataDir = path.join(profileDir, "data");
  await explainNoAccess(profileDir, async () => {
    for (const dir of [profileDir, dataDir]) {
      if (!(await exists(dir))) return;
      await access(dir, R_OK | W_OK | X_OK);
    }
    for (const name of [
      "keystorage.bin",
      "keystorage.pb3",
      "threema.sqlite",
      "threema.sqlite-wal",
      "threema.sqlite-shm"
    ]) {
      const file = path.join(dataDir, name);
      if (await exists(file)) await access(file, R_OK | W_OK);
    }
  });
}

/**
 * Rejects unless the whole profile can be replaced or deleted. Deleting a file only needs write access
 * to its directory, so without this check a profile that is merely unreadable could be destroyed, and
 * a recursive delete could stop halfway. A missing profile passes if it could be created.
 */
export async function assertProfileReplaceable(profileDir: string): Promise<void> {
  const profilesRoot = path.dirname(profileDir);
  await explainNoAccess(profileDir, async () => {
    await mkdir(profilesRoot, { recursive: true });
    await access(profilesRoot, W_OK | X_OK);
    if (await exists(profileDir)) await assertTreeAccessible(profileDir);
  });
}

async function assertTreeAccessible(dir: string): Promise<void> {
  await access(dir, R_OK | W_OK | X_OK);
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await assertTreeAccessible(entryPath);
    } else if (entry.isFile() && (await exists(entryPath))) {
      await access(entryPath, R_OK);
    }
  }
}

/** Pairing writes here, next to the profile, so that a failed attempt does not cost the old profile. */
export function pairingProfileDir(profileDir: string): string {
  return `${profileDir}.pairing`;
}

/** Holds the old profile from the moment a new one takes its place until it is deleted. */
export function replacedProfileDir(profileDir: string): string {
  return `${profileDir}.replaced`;
}

/**
 * Puts the newly paired profile in place of the old one, which is moved aside but not deleted yet.
 * Only call this once the pairing process has exited: it uses the files by path.
 */
export async function activatePairedProfile(profileDir: string): Promise<void> {
  const replacedDir = replacedProfileDir(profileDir);
  await rm(replacedDir, { recursive: true, force: true });
  if (await exists(profileDir)) await rename(profileDir, replacedDir);
  await rename(pairingProfileDir(profileDir), profileDir);
}

/** Deletes a profile, including anything that an interrupted pairing left next to it. */
export async function deleteProfile(profileDir: string): Promise<void> {
  for (const dir of [profileDir, pairingProfileDir(profileDir), replacedProfileDir(profileDir)]) {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Does not follow a symlink, so a dangling one counts as existing. */
async function exists(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

async function explainNoAccess(profileDir: string, check: () => Promise<void>): Promise<void> {
  try {
    await check();
  } catch (error) {
    throw new Error(
      `No access to the Threema profile ${profileDir}${describeProcessUser()}: ${(error as Error).message}. ` +
        "Nothing was changed. Give the bridge's user ownership of the whole profiles directory (chown -R) and restart.",
      { cause: error }
    );
  }
}
