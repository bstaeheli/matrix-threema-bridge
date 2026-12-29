/** Started by orphaned-worker.test.ts: a small bridge process with one real worker, which the test then ends. */
import pino from "pino";
import { registerShutdownHandlers } from "../src/session/shutdown.js";
import { ChildWorkerClient } from "../src/worker/ChildWorkerClient.js";

const [action, profileDir] = process.argv.slice(2) as [string, string];
const client = new ChildWorkerClient({ loginId: "alice", profileDir, disconnectTimeoutMs: 20_000 });
const logger = pino({ level: "silent" });

registerShutdownHandlers({
  logger,
  bootstrapLogger: logger,
  getBridgeInstance: () => undefined,
  transactionGate: { close: () => undefined },
  runtime: { cancelDelayedReadReceipts: () => undefined, finishEvents: () => Promise.resolve() },
  database: { close: () => undefined },
  sessionManager: { stopAllSessions: () => client.disconnect() },
  reconnectSupervisor: { cancelAll: () => undefined },
  ownEvents: { stop: () => undefined },
  runtimeArtifactDir: () => undefined
} as unknown as Parameters<typeof registerShutdownHandlers>[0]);

process.on("SIGHUP", () => {
  setImmediate(() => {
    throw new Error("unexpected");
  });
});

if (action === "pair") {
  await client.startPairing({ keyStoragePassword: "test" });
  process.exit(0);
}
const loaded = client.loadExistingIdentity({ keyStoragePassword: "test" });
if (action === "exit-at-once") process.exit(1);
await loaded;
