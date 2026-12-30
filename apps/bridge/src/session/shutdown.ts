import { rm } from "node:fs/promises";
import process from "node:process";
import type { Logger } from "pino";
import type { BridgeInstance } from "../matrix/createDeferredIntentProvider.js";
import type { MatrixAppServiceRuntime } from "../matrix/MatrixAppServiceRuntime.js";
import type { TransactionGate } from "../matrix/TransactionGate.js";
import type { BridgeSessionManager } from "./BridgeSessionManager.js";
import type { OwnEventQueue } from "./OwnEventQueue.js";
import type { ReconnectSupervisor } from "./ReconnectSupervisor.js";
import { GracefulShutdown } from "./GracefulShutdown.js";

/** How long a stop waits for messages from Matrix that are not in Threema yet. */
const FINISH_EVENTS_MS = 5_000;

/** Call this before the listener and the first session start. */
export function registerShutdownHandlers(deps: {
  logger: Logger;
  bootstrapLogger: Logger;
  getBridgeInstance: () => BridgeInstance | undefined;
  transactionGate: Pick<TransactionGate, "close">;
  runtime: Pick<MatrixAppServiceRuntime, "cancelDelayedReadReceipts" | "finishEvents">;
  database: { close(): void | Promise<void> };
  sessionManager: BridgeSessionManager;
  reconnectSupervisor: ReconnectSupervisor;
  ownEvents: Pick<OwnEventQueue, "stop">;
  runtimeArtifactDir: () => string | undefined;
}): void {
  const {
    logger,
    bootstrapLogger,
    getBridgeInstance,
    transactionGate,
    runtime,
    database,
    sessionManager,
    reconnectSupervisor,
    ownEvents,
    runtimeArtifactDir
  } = deps;

  const shutdown = new GracefulShutdown();
  shutdown.addTask({
    name: "cleanup-runtime-artifact",
    run: async () => {
      const artifactDir = runtimeArtifactDir();
      if (artifactDir !== undefined) {
        await rm(artifactDir, { recursive: true, force: true });
      }
    }
  });
  shutdown.addTask({
    name: "close-database",
    run: async () => {
      await database.close();
    }
  });
  shutdown.addTask({
    name: "stop-threema-sessions",
    run: async () => {
      // Cancel pending reconnects and read receipts first so none fires mid-teardown.
      reconnectSupervisor.cancelAll();
      runtime.cancelDelayedReadReceipts();
      ownEvents.stop();
      await sessionManager.stopAllSessions();
    }
  });
  shutdown.addTask({
    name: "finish-matrix-events",
    // The homeserver does not send them again.
    run: async () => await runtime.finishEvents(FINISH_EVENTS_MS)
  });
  shutdown.addTask({
    name: "close-matrix-listener",
    run: async () => {
      transactionGate.close(); // the listener waits for open requests
      await getBridgeInstance()?.close();
    }
  });

  const handleShutdownSignal = async (signal: string) => {
    logger.info({ signal }, "Shutdown signal received");
    const results = await shutdown.run();
    for (const result of results) {
      if (result.ok) {
        logger.debug({ task: result.taskName }, "Shutdown task completed");
      } else {
        logger.error({ task: result.taskName, error: result.error }, "Shutdown task failed");
      }
    }
    process.exit(0);
  };

  process.on("SIGTERM", () => {
    void handleShutdownSignal("SIGTERM");
  });
  process.on("SIGINT", () => {
    void handleShutdownSignal("SIGINT");
  });
  process.on("SIGABRT", () => {
    bootstrapLogger.fatal("Process received SIGABRT (WASM abort?)");
    process.exit(134);
  });
  process.on("uncaughtException", (err) => {
    bootstrapLogger.fatal({ err }, "Uncaught exception");
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    // Non-fatal by design: known Threema connection rejections (Duplicate connection, device
    // limit, …) are handled and deregistered per session inside the headless runtime. This
    // global handler only logs genuinely unexpected rejections — killing the process here
    // would tear down every user's session for a single stray rejection.
    bootstrapLogger.error({ reason }, "Unhandled rejection in main process");
  });
  process.on("exit", (code) => {
    bootstrapLogger.info({ code }, "Process exiting");
  });
}
