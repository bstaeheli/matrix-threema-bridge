import { access, constants, lstat, mkdir, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { Logger } from "pino";
import { UserFacingError } from "../userMessage.js";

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
 * a recursive delete could stop halfway. A missing profile passes if it could be created. Leftovers of
 * an interrupted pairing count too, because they are deleted together with the profile.
 */
export async function assertProfileReplaceable(profileDir: string): Promise<void> {
  const profilesRoot = path.dirname(profileDir);
  await explainNoAccess(profileDir, async () => {
    await mkdir(profilesRoot, { recursive: true });
    await access(profilesRoot, W_OK | X_OK);
    for (const dir of profileDirs(profileDir)) {
      if (await exists(dir)) await assertTreeAccessible(dir);
    }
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

/** Every directory that can hold key material of this profile. */
export function profileDirs(profileDir: string): readonly string[] {
  return [profileDir, pairingProfileDir(profileDir), replacedProfileDir(profileDir)];
}

/**
 * Empties the place for a new pairing. The replaced profile must go first: as long as it exists,
 * {@link recoverProfile} takes the pairing directory for a complete profile.
 */
export async function preparePairing(profileDir: string, logger?: Pick<Logger, "warn">): Promise<string> {
  await assertProfileReplaceable(profileDir);
  await recoverProfile(profileDir, logger);
  await rm(replacedProfileDir(profileDir), { recursive: true, force: true });
  const pairingDir = pairingProfileDir(profileDir);
  await rm(pairingDir, { recursive: true, force: true });
  await mkdir(pairingDir);
  return pairingDir;
}

/**
 * Puts the newly paired profile in place of the old one, which is moved aside but not deleted yet.
 * Only call this once the pairing process has exited: it uses the files by path.
 */
export async function activatePairedProfile(profileDir: string): Promise<void> {
  try {
    if (await exists(profileDir)) await rename(profileDir, replacedProfileDir(profileDir));
    await rename(pairingProfileDir(profileDir), profileDir);
  } catch (error) {
    const pairAgain = "Fix the cause, remove the new device in the Threema app and pair again.";
    let advice = `No profile is in use. ${pairAgain}`;
    if (await exists(profileDir)) {
      advice = `The previous profile is still in use. ${pairAgain}`;
    } else if (await exists(replacedProfileDir(profileDir))) {
      advice = "No profile is in use right now. Fix the cause and restart the bridge, which then finishes the change.";
    }
    throw new UserFacingError(
      `Threema has already linked the new device, but the bridge could not put its profile in place. ${advice}`,
      { cause: error }
    );
  }
}

/**
 * Finishes an {@link activatePairedProfile} that was interrupted between its two renames. Only then is
 * the profile missing while the replaced one exists, so a pairing directory found next to it is complete.
 */
export async function recoverProfile(profileDir: string, logger?: Pick<Logger, "warn">): Promise<void> {
  await explainNoAccess(profileDir, async () => {
    const replacedDir = replacedProfileDir(profileDir);
    if ((await exists(profileDir)) || !(await exists(replacedDir))) return;
    const pairingDir = pairingProfileDir(profileDir);
    const source = (await exists(pairingDir)) ? pairingDir : replacedDir;
    await rename(source, profileDir);
    logger?.warn({ profileDir, source }, "Recovered a Threema profile after an interrupted pairing");
  });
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
    const explained = new Error(
      `No access to the Threema profile ${profileDir}${describeProcessUser()}: ${(error as Error).message}. ` +
        "Nothing was changed. Give the bridge's user ownership of the whole profiles directory (chown -R) and restart.",
      { cause: error }
    );
    explained.name = "ProfileAccessError";
    throw explained;
  }
}
