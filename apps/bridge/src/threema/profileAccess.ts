import { access, constants, readdir } from "node:fs/promises";
import path from "node:path";

const { R_OK, W_OK, X_OK } = constants;

/** " (running as uid X, gid Y)", or nothing on platforms without POSIX ids. */
export function describeProcessUser(): string {
  return process.getuid === undefined ? "" : ` (running as uid ${process.getuid()}, gid ${process.getgid?.()})`;
}

/**
 * Rejects if this process may not read and write an existing Threema profile, typically because the
 * bridge now runs under another uid than the one that owns the files. A missing profile passes.
 * Pairing wipes the profile directory, and deleting a file only needs write access to its directory,
 * so without this check a profile that is merely unreadable could be destroyed.
 */
export async function assertProfileAccessible(profileDir: string): Promise<void> {
  const dataDir = path.join(profileDir, "data");
  try {
    await access(profileDir, R_OK | W_OK | X_OK);
    await access(dataDir, R_OK | W_OK | X_OK);
    for (const name of await readdir(dataDir)) {
      if (/^(keystorage|threema\.sqlite)/.test(name)) {
        await access(path.join(dataDir, name), R_OK | W_OK);
      }
    }
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (code === "ENOENT") {
      return;
    }
    throw new Error(
      `No access to the existing Threema profile ${profileDir}${describeProcessUser()}: ${message}. ` +
        "The profile was left unchanged. Give the bridge's user ownership of the whole profiles directory (chown -R) and restart.",
      { cause: error }
    );
  }
}
