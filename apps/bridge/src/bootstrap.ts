import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import type { Logger } from "pino";
import type { BridgeConfig } from "./config.js";
import { databaseConnectionError, StartupError } from "./startup/StartupError.js";
import { PostgresBridgeDatabase } from "./storage/PostgresBridgeDatabase.js";
import { SqliteBridgeDatabase } from "./storage/SqliteBridgeDatabase.js";
import type { SqlExecutor } from "./storage/sql.js";
import { withTimeout } from "./worker/ChildWorkerClient.js";
import { describeProcessUser } from "./threema/profileDirectory.js";

export const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const defaultConfigPath = path.join(workspaceRoot, "dev", "config", "bridge.dev.yaml");

// Bridge release version, injected at image build time via the BRIDGE_VERSION
// build-arg/env. Falls back to "dev" for local runs. This is the bridge's own
// version and is intentionally separate from the Threema client BUILD_VERSION.
export const BRIDGE_VERSION = process.env.BRIDGE_VERSION ?? "dev";

export function resolveConfigPath(): string {
  return process.env.BRIDGE_CONFIG ?? defaultConfigPath;
}

/** Tells how to create the missing config file, in the container image or when running from source. */
export function missingConfigHint(): string {
  return process.env.BRIDGE_PREBUILT_RUNTIME === "1"
    ? "Create it from docker/config.production.yaml.example, see docs/DEPLOYMENT.md, Step 2."
    : "Copy dev/config/bridge.dev.yaml.example to dev/config/bridge.dev.yaml, or set BRIDGE_CONFIG to your file.";
}

export function hasArgument(name: string): boolean {
  return process.argv.includes(name);
}

export async function openDatabase(
  config: BridgeConfig,
  logger: Logger,
  timeoutMs = 30_000
): Promise<SqlExecutor & { close(): void | Promise<void>; migrate(): Promise<void> }> {
  if (config.database.type === "sqlite") {
    try {
      return await SqliteBridgeDatabase.open(config.database.uri);
    } catch (error) {
      throw new StartupError(
        `Cannot open the database file (database.uri): ${(error as Error).message}. The path must be writable for ` +
          `the bridge${describeProcessUser()}.`
      );
    }
  }
  try {
    const database = await PostgresBridgeDatabase.connect({ connectionString: config.database.uri, logger });
    // The pool connects only when it is used. Something that is no database may never answer.
    await withTimeout(database.get("SELECT 1"), timeoutMs, "no answer in time");
    return database;
  } catch (error) {
    throw databaseConnectionError(error);
  }
}
