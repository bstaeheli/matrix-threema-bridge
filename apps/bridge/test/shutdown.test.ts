import assert from "node:assert/strict";
import { test } from "node:test";
import { registerShutdownHandlers } from "../src/session/shutdown.js";

void test("the shutdown releases waiting transactions first, and ends the repeats of own events before the sessions", async (t) => {
  const handlers = new Map<string, () => void>();
  t.mock.method(process, "on", (event: string, handler: () => void) => void handlers.set(event, handler));
  const exited = Promise.withResolvers<void>();
  t.mock.method(process, "exit", () => exited.resolve());
  const calls: string[] = [];
  const step = (name: string) => () => void calls.push(name);
  const logger = { info: () => {}, debug: () => {}, error: () => {} };
  registerShutdownHandlers({
    logger,
    bootstrapLogger: logger,
    getBridgeInstance: () => ({ close: step("listener") }),
    transactionGate: { close: step("gate") },
    runtime: { cancelDelayedReadReceipts: step("receipts"), finishEvents: step("events") },
    database: { close: step("database") },
    sessionManager: { stopAllSessions: step("sessions") },
    reconnectSupervisor: { cancelAll: step("reconnects") },
    ownEvents: { stop: step("own events") },
    runtimeArtifactDir: () => undefined
  } as unknown as Parameters<typeof registerShutdownHandlers>[0]);
  handlers.get("SIGTERM")!();
  await exited.promise;
  assert.deepEqual(calls, [
    "gate",
    "listener",
    "events",
    "reconnects",
    "receipts",
    "own events",
    "sessions",
    "database"
  ]);
});
