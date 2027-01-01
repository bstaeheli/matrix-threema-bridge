import pino, { type Logger } from "pino";
import type { ThreemaBridgeClient } from "../threema/ThreemaBridgeClient.js";
import type {
  ChildToParentMessage,
  DeleteMessageCommand,
  DisconnectCommand,
  EditMessageCommand,
  FetchBackfillCommand,
  FinishSendingCommand,
  HasIdentityCommand,
  ListBackfillCommand,
  AttemptSavedCommand,
  ListUnsentCommand,
  SendAgainCommand,
  LoadCommand,
  MarkReadCommand,
  ParentToChildMessage,
  SendMediaCommand,
  SendReactionCommand,
  SendTextCommand,
  StartPairingCommand,
  WaitForBacklogCommand
} from "./ipc-protocol.js";
import { maskErrorSecrets } from "../threema/HeadlessBackendRuntimeLoader.js";
import { HeadlessThreemaBackendHost } from "../threema/HeadlessThreemaBackendHost.js";
import { ThreemaDesktopAdapter } from "../threema/ThreemaDesktopAdapter.js";
import { installThreemaTlsPinning } from "../threema/tls-pinning.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function serializeError(err: unknown): { message: string; name: string } {
  if (err instanceof Error) {
    return { message: err.message, name: err.name };
  }
  return { message: String(err), name: "Error" };
}

// ---------------------------------------------------------------------------
// Testable core
// ---------------------------------------------------------------------------

export interface WorkerDispatcherOptions {
  readonly client: ThreemaBridgeClient;
  readonly send: (msg: ChildToParentMessage) => void;
  /**
   * The key-storage password, sourced from the environment by the bootstrap.
   * A `load` command uses THIS, never the password field on the command — the
   * secret must never travel over the IPC channel. Undefined in load-mode
   * workers that auto-load on boot (the `load` command is then unsupported).
   */
  readonly keyStoragePassword?: string;
  readonly logger?: Logger;
  /** The bridge has saved that this message is sent again. */
  readonly onAttemptSaved?: (messageId: string) => void;
}

export interface WorkerDispatcher {
  handleCommand(command: ParentToChildMessage): Promise<void>;
}

export function createWorkerDispatcher(options: WorkerDispatcherOptions): WorkerDispatcher {
  const { client, send, keyStoragePassword, logger } = options;

  async function handleLoad(command: LoadCommand): Promise<void> {
    // Security: ignore command.options.keyStoragePassword entirely and use the
    // env-sourced password injected into the dispatcher. The secret must never
    // travel over the IPC channel in a command payload.
    if (keyStoragePassword === undefined) {
      send({
        kind: "response",
        id: command.id,
        ok: false,
        error: {
          message: "load command is not supported: this worker has no injected key-storage password",
          name: "UnsupportedOperationError"
        }
      });
      return;
    }
    await client.loadExistingIdentity({ keyStoragePassword });
    send({ kind: "response", id: command.id, ok: true, result: undefined });
  }

  async function handleHasIdentity(command: HasIdentityCommand): Promise<void> {
    const result = await client.hasIdentity();
    send({ kind: "response", id: command.id, ok: true, result });
  }

  async function handleSendText(command: SendTextCommand): Promise<void> {
    const result = await client.sendTextMessage(command.options);
    send({ kind: "response", id: command.id, ok: true, result });
  }

  async function handleSendMedia(command: SendMediaCommand): Promise<void> {
    const result = await client.sendMediaMessage(command.options);
    send({ kind: "response", id: command.id, ok: true, result });
  }

  async function handleSendReaction(command: SendReactionCommand): Promise<void> {
    await client.sendReaction(command.options);
    send({ kind: "response", id: command.id, ok: true, result: undefined });
  }

  async function handleEditMessage(command: EditMessageCommand): Promise<void> {
    await client.editMessage(command.options);
    send({ kind: "response", id: command.id, ok: true, result: undefined });
  }

  async function handleDeleteMessage(command: DeleteMessageCommand): Promise<void> {
    await client.deleteMessage(command.options);
    send({ kind: "response", id: command.id, ok: true, result: undefined });
  }

  async function handleMarkRead(command: MarkReadCommand): Promise<void> {
    await client.markRead(command.options);
    send({ kind: "response", id: command.id, ok: true, result: undefined });
  }

  async function handleWaitForBacklog(command: WaitForBacklogCommand): Promise<void> {
    await client.waitForBacklogProcessed();
    send({ kind: "response", id: command.id, ok: true, result: undefined });
  }

  async function handleListBackfill(command: ListBackfillCommand): Promise<void> {
    const result = await client.listBackfillCandidates(command.sinceMs);
    send({ kind: "response", id: command.id, ok: true, result });
  }

  async function handleFetchBackfill(command: FetchBackfillCommand): Promise<void> {
    const result = await client.fetchBackfillMessage(command.conversationTag, command.messageId);
    send({ kind: "response", id: command.id, ok: true, result });
  }

  async function handleListUnsent(command: ListUnsentCommand): Promise<void> {
    const result = await client.listUnsentMessages();
    send({ kind: "response", id: command.id, ok: true, result });
  }

  async function handleSendAgain(command: SendAgainCommand): Promise<void> {
    await client.sendMessagesAgain(command.messages, command.heldBackIds);
    send({ kind: "response", id: command.id, ok: true, result: undefined });
  }

  function handleAttemptSaved(command: AttemptSavedCommand): void {
    options.onAttemptSaved?.(command.messageId);
    send({ kind: "response", id: command.id, ok: true, result: undefined });
  }

  async function handleFinishSending(command: FinishSendingCommand): Promise<void> {
    await client.finishSending?.();
    send({ kind: "response", id: command.id, ok: true, result: undefined });
  }

  async function handleDisconnect(command: DisconnectCommand): Promise<void> {
    await client.disconnect();
    // Do NOT exit here — the parent kills the child. Just respond.
    send({ kind: "response", id: command.id, ok: true, result: undefined });
  }

  function handleStartPairing(command: StartPairingCommand): void {
    // pairing is not supported in load-mode workers; it is handled by WI-6.
    send({
      kind: "response",
      id: command.id,
      ok: false,
      error: { message: "pairing not supported in load-mode worker", name: "UnsupportedOperationError" }
    });
  }

  return {
    async handleCommand(command: ParentToChildMessage): Promise<void> {
      try {
        switch (command.type) {
          case "load":
            await handleLoad(command);
            break;
          case "hasIdentity":
            await handleHasIdentity(command);
            break;
          case "sendText":
            await handleSendText(command);
            break;
          case "sendMedia":
            await handleSendMedia(command);
            break;
          case "sendReaction":
            await handleSendReaction(command);
            break;
          case "editMessage":
            await handleEditMessage(command);
            break;
          case "deleteMessage":
            await handleDeleteMessage(command);
            break;
          case "markRead":
            await handleMarkRead(command);
            break;
          case "waitForBacklog":
            await handleWaitForBacklog(command);
            break;
          case "listBackfill":
            await handleListBackfill(command);
            break;
          case "fetchBackfill":
            await handleFetchBackfill(command);
            break;
          case "listUnsent":
            await handleListUnsent(command);
            break;
          case "sendAgain":
            await handleSendAgain(command);
            break;
          case "attemptSaved":
            handleAttemptSaved(command);
            break;
          case "finishSending":
            await handleFinishSending(command);
            break;
          case "disconnect":
            await handleDisconnect(command);
            break;
          case "startPairing":
            handleStartPairing(command);
            break;
        }
      } catch (err) {
        // The user edited or reacted to a message that was given up. They get an answer.
        const isExpected = err instanceof Error && err.name === "MessageNotSentError";
        logger?.[isExpected ? "info" : "error"]({ err }, `Worker command '${command.type}' failed`);
        send({
          kind: "response",
          id: command.id,
          ok: false,
          error: serializeError(err)
        });
      }
    }
  };
}

// ---------------------------------------------------------------------------
// Thin bootstrap (runs only when this module is the direct entrypoint)
// ---------------------------------------------------------------------------

function createLogger(loginId?: string): Logger {
  const base = pino({
    level: process.env.BRIDGE_LOG_LEVEL ?? "info",
    serializers: {
      err: pino.stdSerializers.err
    },
    redact: {
      paths: ["keyStoragePassword", "options.keyStoragePassword"],
      remove: true
    }
  });
  return loginId !== undefined ? base.child({ loginId }) : base;
}

/** How long a worker that is already shutting down keeps running once the bridge process is gone. */
const ORPHANED_SHUTDOWN_MS = 3_000;

async function bootstrap(): Promise<void> {
  const loginId = process.env.BRIDGE_LOGIN_ID;
  const profileDir = process.env.BRIDGE_PROFILE_DIR;
  const rawEnv = process.env.BRIDGE_THREEMA_ENV ?? "sandbox";
  const environment: "sandbox" | "live" = rawEnv === "live" ? "live" : "sandbox";

  const logger = createLogger(loginId);

  if (!process.send) {
    logger.fatal("Worker must be forked with an IPC channel (process.send is not available). Exiting.");
    process.exitCode = 1;
    return;
  }

  const send = (msg: ChildToParentMessage): void => {
    // Can fail before the "disconnect" event arrives. Without the callback, that is an uncaught exception.
    process.send?.(msg, undefined, undefined, (err) => {
      if (err) onBridgeGone();
    });
  };

  // Without this, the open connection to Threema keeps the worker running after the bridge was killed or has crashed.
  let stopping = false;
  const onBridgeGone = (): void => {
    if (!stopping) {
      logger.fatal("Lost the connection to the bridge process. Exiting.");
      process.exit(1);
    }
    logger.info("The bridge process ended during the shutdown of this worker");
    setTimeout(() => process.exit(0), ORPHANED_SHUTDOWN_MS);
  };
  process.once("disconnect", onBridgeGone);
  // The event is not repeated if the bridge ended while this module was loading.
  if (!process.connected) onBridgeGone();

  function fatalExit(message: string): void {
    send({ kind: "event", type: "fatal", error: { message } });
    process.exitCode = 1;
    // Allow the fatal event to flush before exiting.
    setImmediate(() => process.exit(1));
  }

  if (profileDir === undefined || profileDir === "") {
    fatalExit("BRIDGE_PROFILE_DIR is not set");
    return;
  }

  if (loginId === undefined || loginId === "") {
    fatalExit("BRIDGE_LOGIN_ID is not set");
    return;
  }

  // Security-critical: read the password from env only. Never log it, never
  // read it from a LoadCommand payload. An empty or missing password would
  // leave Threema identities unencrypted at rest; refuse to start.
  const keyStoragePassword = process.env.THREEMA_KEY_STORAGE_PASSWORD;
  if (keyStoragePassword === undefined || keyStoragePassword === "") {
    fatalExit(
      "THREEMA_KEY_STORAGE_PASSWORD is not set. Refusing to start: an empty key-storage password leaves Threema identities unencrypted at rest."
    );
    return;
  }

  // Pin the Threema server certificates' public keys before any connection is opened (ARC-06).
  // Enabled by default; `BRIDGE_THREEMA_TLS_PINNING=off` is an operator kill-switch in case
  // Threema rotates to a certificate whose SPKI is not yet in the pinned set.
  if (process.env.BRIDGE_THREEMA_TLS_PINNING !== "off") {
    installThreemaTlsPinning(logger);
  } else {
    logger.warn("Threema TLS certificate pinning is DISABLED (BRIDGE_THREEMA_TLS_PINNING=off)");
  }

  process.on("uncaughtException", (err: Error) => {
    logger.fatal({ err }, "Uncaught exception in worker process");
    fatalExit(err.message);
  });

  process.on("unhandledRejection", (reason: unknown) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    logger.fatal({ err }, "Unhandled rejection in worker process");
    fatalExit(err.message);
  });

  // Import a prebuilt runtime artifact (built once by the parent) when available, instead of
  // re-bundling the vendor source in every child (WI-9). Falls back to in-place build if unset.
  const prebuiltArtifactPath = process.env.BRIDGE_RUNTIME_ARTIFACT;
  const backendHost = new HeadlessThreemaBackendHost({
    environment,
    logger,
    ...(prebuiltArtifactPath !== undefined && prebuiltArtifactPath !== "" ? { prebuiltArtifactPath } : {}),
    skipPreflight: process.env.BRIDGE_PREBUILT_RUNTIME === "1"
  });

  const savingAttempts = new Map<string, () => void>();
  const client = new ThreemaDesktopAdapter({
    profileDir,
    loginId,
    logger,
    backendHost,
    onIncomingMessage: (msg) => {
      send({ kind: "event", type: "incomingMessage", event: msg });
    },
    onIncomingReaction: (reaction) => {
      send({ kind: "event", type: "incomingReaction", event: reaction });
    },
    onOwnReaction: (reaction) => {
      send({ kind: "event", type: "ownReaction", event: reaction });
    },
    onIncomingEdit: (edit) => {
      send({ kind: "event", type: "incomingEdit", event: edit });
    },
    onIncomingDelete: (deletion) => {
      send({ kind: "event", type: "incomingDelete", event: deletion });
    },
    onIncomingReadReceipt: (receipt) => {
      send({ kind: "event", type: "incomingReadReceipt", event: receipt });
    },
    onOwnReadReceipt: (receipt) => {
      send({ kind: "event", type: "ownReadReceipt", event: receipt });
    },
    onOwnMessage: (message) => {
      send({ kind: "event", type: "ownMessage", event: message });
    },
    onConnectionError: (err) => {
      send({ kind: "event", type: "connectionError", error: { message: err.message, name: err.name } });
    },
    onConnectionState: (state) => {
      send({ kind: "event", type: "connectionState", state });
    },
    onMessageGivenUp: () => {
      send({ kind: "event", type: "messageGivenUp" });
    },
    onUnsentCheckNeeded: () => {
      send({ kind: "event", type: "unsentCheckNeeded" });
    },
    onSendingAgain: async (messageId) => {
      await new Promise<void>((resolve) => {
        savingAttempts.set(messageId, resolve);
        send({ kind: "event", type: "sendingAgain", messageId });
      });
    }
  });

  const mode = process.env.BRIDGE_WORKER_MODE === "pair" ? "pair" : "load";

  if (mode === "pair") {
    // Pairing worker: transient. Wait for the startPairing command, stream
    // pairing state to the parent, then write key storage and exit — so the
    // pairing connection is closed before a session child loads (COR-08).
    // Pair and load never share a process (one backend per process, ARC-08).
    process.on("message", (raw) => {
      const msg = raw as ParentToChildMessage;
      if (msg.kind !== "command") {
        return;
      }
      if (msg.type === "startPairing") {
        void runPairing(msg.id, client, keyStoragePassword, send, logger);
      } else if (msg.type === "disconnect") {
        // Cancel / shutdown: nothing to tear down beyond exiting.
        sendResponseAndExit({ kind: "response", id: msg.id, ok: true, result: undefined }, 0);
      }
    });
    logger.info({ loginId }, "Pairing worker ready");
    return;
  }

  const dispatcher = createWorkerDispatcher({
    client,
    send,
    keyStoragePassword,
    logger,
    onAttemptSaved: (messageId) => {
      savingAttempts.get(messageId)?.();
      savingAttempts.delete(messageId);
    }
  });

  process.on("message", (raw) => {
    const msg = raw as ParentToChildMessage;
    if (msg.type === "disconnect") stopping = true;
    void dispatcher.handleCommand(msg);
  });

  // Perform the single load for load-mode. One child = one login.
  try {
    const loaded = await client.loadExistingIdentity({ keyStoragePassword });
    send({ kind: "event", type: "ready", ownThreemaIdentity: loaded.ownThreemaIdentity });
    logger.info({ loginId }, "Worker ready");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.fatal({ err }, "Worker failed to load existing identity");
    fatalExit(message);
  }
}

/**
 * Run a single pairing in a pair-mode worker: stream pairing state to the
 * parent, then respond and exit. The response is flushed over IPC before exit
 * (process.send ack) so the parent reliably sees success/failure; exiting then
 * closes the pairing connection before any session child loads (COR-08).
 */
async function runPairing(
  id: string,
  client: ThreemaBridgeClient,
  keyStoragePassword: string,
  send: (msg: ChildToParentMessage) => void,
  logger: Logger
): Promise<void> {
  try {
    await client.startPairing({
      keyStoragePassword,
      onPairingState: (state) => {
        send({ kind: "event", type: "pairingState", state });
      }
    });
    sendResponseAndExit({ kind: "response", id, ok: true, result: undefined }, 0);
  } catch (error) {
    const err = maskErrorSecrets(error); // the message contains the stack of upstream
    logger.error({ err }, "Threema pairing failed in pairing worker");
    sendResponseAndExit({ kind: "response", id, ok: false, error: serializeError(err) }, 1);
  }
}

function sendResponseAndExit(response: ChildToParentMessage, code: number): void {
  if (process.send) {
    // Flush the response over the IPC channel, then exit so the pairing
    // connection is torn down by the process dying.
    process.send(response, () => process.exit(code));
    // Safety net if the flush ack never fires.
    setTimeout(() => process.exit(code), 3_000).unref();
  } else {
    process.exit(code);
  }
}

// Guard: only run bootstrap when this module is the direct entrypoint.
// When imported by tests, `import.meta.url` will NOT match the process argv[1].
const isEntrypoint =
  process.argv[1] !== undefined &&
  new URL(import.meta.url).pathname === new URL(process.argv[1], import.meta.url).pathname;

if (isEntrypoint) {
  void bootstrap();
}
