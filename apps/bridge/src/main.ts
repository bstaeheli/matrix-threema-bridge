import { access } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import pino from "pino";
import { ZodError } from "zod";
import { loadConfig } from "./config.js";
import { InMemoryUserLoginStore } from "./storage/InMemoryUserLoginStore.js";
import { schemaStatementsFor } from "./storage/schema.js";
import { HeadlessThreemaBackendHost } from "./threema/HeadlessThreemaBackendHost.js";
import { ThreemaDesktopAdapter } from "./threema/ThreemaDesktopAdapter.js";
import {
  NoThreemaIdentityError,
  ThreemaBackendIntegrationBlockedError
} from "./threema/ThreemaBridgeClient.js";

const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const defaultConfigPath = path.join(workspaceRoot, "dev", "config", "bridge.dev.yaml");
const exampleConfigPath = path.join(workspaceRoot, "dev", "config", "bridge.dev.yaml.example");

function createLogger(level = "info") {
  return pino({
    level,
    redact: {
      paths: [
        "database.uri",
        "config.database.uri",
        "homeserver.accessToken",
        "appservice.asToken",
        "appservice.hsToken",
        "config.homeserver.accessToken",
        "config.appservice.asToken",
        "config.appservice.hsToken"
      ],
      remove: true
    }
  });
}

async function resolveConfigPath(): Promise<string> {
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

function getArgumentValue(name: string): string | undefined {
  const prefix = `${name}=`;
  const inlineValue = process.argv.find((argument) => argument.startsWith(prefix));
  if (inlineValue !== undefined) {
    return inlineValue.slice(prefix.length);
  }

  const argumentIndex = process.argv.indexOf(name);
  if (argumentIndex === -1) {
    return undefined;
  }

  return process.argv[argumentIndex + 1];
}

function hasArgument(name: string): boolean {
  return process.argv.includes(name);
}

async function main(): Promise<void> {
  const configPath = await resolveConfigPath();
  const bootstrapLogger = createLogger();

  try {
    const config = await loadConfig(configPath);
    const logger = createLogger(config.logging.level);
    const schemaStatements = schemaStatementsFor(config.database.type);
    const userLoginStore = new InMemoryUserLoginStore({ profileRoot: config.profiles_dir });
    const backendHost = new HeadlessThreemaBackendHost();
    const matrixUserId = getArgumentValue("--check-identity-for");
    const loadExistingIdentityFor = getArgumentValue("--load-existing-identity-for");
    const checkBackendHost = hasArgument("--check-threema-backend-host");

    logger.info(
      {
        configPath,
        homeserverDomain: config.homeserver.domain,
        appservicePort: config.appservice.port,
        threemaEnvironment: config.threema.environment
      },
      "Matrix-Threema bridge started in headless mode"
    );

    logger.debug(
      {
        databaseType: config.database.type,
        schemaStatementCount: schemaStatements.length
      },
      "Bridge metadata schema is available"
    );

    if (checkBackendHost) {
      const existingLogin =
        matrixUserId === undefined ? undefined : await userLoginStore.getDefaultLogin(matrixUserId);
      const login =
        matrixUserId === undefined
          ? undefined
          : existingLogin ?? (await userLoginStore.createUserLogin({ ownerMatrixUserId: matrixUserId }));
      const report = await backendHost.preflight(login === undefined ? {} : { profileDir: login.profileDir });
      logger.info(report, "Checked Threema Desktop headless backend host readiness");
      if (!report.ready) {
        process.exitCode = 1;
      }
      return;
    }

    const targetMatrixUserId = loadExistingIdentityFor ?? matrixUserId;
    if (targetMatrixUserId !== undefined) {
      const existingLogin = await userLoginStore.getDefaultLogin(targetMatrixUserId);
      const login =
        existingLogin ?? (await userLoginStore.createUserLogin({ ownerMatrixUserId: targetMatrixUserId }));
      const client = new ThreemaDesktopAdapter({ profileDir: login.profileDir, backendHost });
      const hasIdentity = await client.hasIdentity();

      logger.info(
        {
          matrixUserId: targetMatrixUserId,
          loginId: login.loginId,
          profileDir: login.profileDir,
          hasIdentity
        },
        "Checked Threema profile identity"
      );

      if (loadExistingIdentityFor !== undefined || hasArgument("--load-existing-identity")) {
        const loadedIdentity = await client.loadExistingIdentity({
          keyStoragePassword: process.env.THREEMA_KEY_STORAGE_PASSWORD ?? ""
        });
        logger.info(
          { matrixUserId: targetMatrixUserId, loginId: login.loginId, profileDir: loadedIdentity.profileDir },
          "Loaded existing Threema identity"
        );
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      bootstrapLogger.error(
        { configPath },
        "Bridge config file not found. Copy dev\\config\\bridge.dev.yaml.example to dev\\config\\bridge.dev.yaml first."
      );
      process.exitCode = 1;
      return;
    }

    if (error instanceof ZodError) {
      bootstrapLogger.error(
        { issues: error.issues, configPath },
        "Bridge config validation failed"
      );
      process.exitCode = 1;
      return;
    }

    if (error instanceof NoThreemaIdentityError) {
      bootstrapLogger.error({ message: error.message }, "No Threema identity is available for loading");
      process.exitCode = 1;
      return;
    }

    if (error instanceof ThreemaBackendIntegrationBlockedError) {
      bootstrapLogger.error({ message: error.message }, "Gate G3 is blocked");
      process.exitCode = 1;
      return;
    }

    bootstrapLogger.error({ error }, "Bridge startup failed");
    process.exitCode = 1;
  }
}

await main();
