import { access } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import type { Logger } from "pino";
import type { BridgeConfig } from "./config.js";
import { PostgresBridgeDatabase } from "./storage/PostgresBridgeDatabase.js";
import { SqliteBridgeDatabase } from "./storage/SqliteBridgeDatabase.js";
import type { SqlExecutor } from "./storage/sql.js";

export const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const defaultConfigPath = path.join(workspaceRoot, "dev", "config", "bridge.dev.yaml");
export const exampleConfigPath = path.join(workspaceRoot, "dev", "config", "bridge.dev.yaml.example");

// Bridge release version, injected at image build time via the BRIDGE_VERSION
// build-arg/env. Falls back to "dev" for local runs. This is the bridge's own
// version and is intentionally separate from the Threema client BUILD_VERSION.
export const BRIDGE_VERSION = process.env.BRIDGE_VERSION ?? "dev";

export async function resolveConfigPath(): Promise<string> {
  if (process.env.BRIDGE_CONFIG !== undefined) {
    return process.env.BRIDGE_CONFIG;
  }

  try {
    await access(defaultConfigPath);
    return defaultConfigPath;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  return exampleConfigPath;
}

export function hasArgument(name: string): boolean {
  return process.argv.includes(name);
}

export async function openDatabase(
  config: BridgeConfig,
  logger: Logger
): Promise<SqlExecutor & { close(): void | Promise<void>; migrate(): Promise<void> }> {
  if (config.database.type === "sqlite") {
    return await SqliteBridgeDatabase.open(config.database.uri);
  }
  return await PostgresBridgeDatabase.connect({ connectionString: config.database.uri, logger });
}
