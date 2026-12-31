import { fork } from "node:child_process";
import { access, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import type pino from "pino";
import type {
  BackfillCandidateList,
  BackfillFetchResult,
  DeleteMessageOptions,
  EditMessageOptions,
  IncomingThreemaDeleteEvent,
  IncomingThreemaEditEvent,
  IncomingThreemaMessageEvent,
  IncomingThreemaOwnMessageEvent,
  IncomingThreemaOwnReactionEvent,
  IncomingThreemaOwnReadReceiptEvent,
  IncomingThreemaReactionEvent,
  IncomingThreemaReadReceiptEvent,
  LoadedThreemaIdentity,
  LoadExistingIdentityOptions,
  MarkReadOptions,
  PairingResult,
  PairingState,
  SendMediaMessageOptions,
  SendReactionOptions,
  SendTextMessageOptions,
  SentThreemaMessage,
  StartPairingOptions,
  ThreemaBridgeClient,
  MessageToSendAgain,
  UnsentMessageList
} from "../threema/ThreemaBridgeClient.js";
import {
  activatePairedProfile,
  assertProfileLoadable,
  pairingProfileDir,
  recoverProfile,
  replacedProfileDir
} from "../threema/profileDirectory.js";
import type {
  ChildEvent,
  ChildToParentMessage,
  DeleteMessageCommand,
  DisconnectCommand,
  EditMessageCommand,
  FetchBackfillCommand,
  FinishSendingCommand,
  ListBackfillCommand,
  AttemptSavedCommand,
  ListUnsentCommand,
  SendAgainCommand,
  MarkReadCommand,
  ParentToChildMessage,
  SendMediaCommand,
  SendReactionCommand,
  SendTextCommand,
  StartPairingCommand,
  WaitForBacklogCommand
} from "./ipc-protocol.js";
import { ConnectionTracker, type ThreemaConnectionStatus } from "../session/ConnectionTracker.js";
import { parseSessionRefusal, SessionRefusedError } from "../session/sessionRefusal.js";
import {
  PairingInProgressError,
  PairingStoppedError,
  PairingTimeoutError,
  WorkerStillRunningError
} from "../threema/ThreemaBridgeClient.js";
import { UserFacingError } from "../userMessage.js";
import { RpcEndpoint } from "./ipc-protocol.js";

// ---------------------------------------------------------------------------
// ChildHandle — minimal surface the class uses from a forked child process.
// The real child_process.ChildProcess structurally satisfies this interface.
// ---------------------------------------------------------------------------

export interface ChildHandle {
  /** Undefined if the process could not be started. */
  readonly pid?: number | undefined;
  send(msg: ParentToChildMessage): void;
  on(event: "message", listener: (msg: ChildToParentMessage) => void): void;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  on(event: "error", listener: (err: Error) => void): void;
  kill(signal?: string): void;
}

// ---------------------------------------------------------------------------
// SpawnChildParams — parameters passed to the child factory.
// ---------------------------------------------------------------------------

export interface SpawnChildParams {
  readonly modulePath: string;
  readonly env: NodeJS.ProcessEnv;
}

// ---------------------------------------------------------------------------
// resolveWorkerForkTarget — pure helper to find the sibling worker module.
// Pass the current module's import.meta.url.
// ---------------------------------------------------------------------------

export function resolveWorkerForkTarget(currentModuleUrl: string): { modulePath: string; execArgv: string[] } {
  if (currentModuleUrl.endsWith(".ts")) {
    return {
      modulePath: fileURLToPath(new URL("./worker.ts", currentModuleUrl)),
      execArgv: ["--import", resolveTsxLoader(currentModuleUrl)]
    };
  }
  return {
    modulePath: fileURLToPath(new URL("./worker.js", currentModuleUrl)),
    execArgv: []
  };
}

/**
 * Resolve the tsx ESM loader to an absolute `file://` URL so a forked child can
 * load TypeScript. The bare `--import tsx` specifier is resolved against the
 * child's cwd, which in a pnpm workspace does NOT contain a top-level
 * `node_modules/tsx` link — so it fails with ERR_MODULE_NOT_FOUND. Resolving
 * from this module's own location finds tsx in the pnpm store. Falls back to the
 * bare specifier if resolution fails (e.g. a synthetic URL in tests).
 */
function resolveTsxLoader(fromModuleUrl: string): string {
  try {
    const require = createRequire(fromModuleUrl);
    return pathToFileURL(require.resolve("tsx")).href;
  } catch {
    return "tsx";
  }
}

// ---------------------------------------------------------------------------
// Default spawnChild implementation — real child_process.fork.
// Isolated in a closure so child_process is only imported at call-time,
// keeping the class logic testable without any real processes.
// ---------------------------------------------------------------------------

function defaultSpawnChild(params: SpawnChildParams): ChildHandle {
  const { execArgv } = resolveWorkerForkTarget(import.meta.url);
  // `fork` is imported at the top of this module but only CALLED here,
  // inside the default spawnChild function, so the class logic is fully
  // testable by injecting a fake via ChildWorkerClientOptions.spawnChild.
  return fork(params.modulePath, [], {
    serialization: "advanced",
    execArgv,
    env: params.env
  }) as unknown as ChildHandle;
}

// ---------------------------------------------------------------------------
// ChildWorkerClientOptions
// ---------------------------------------------------------------------------

const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
// Pairing is interactive (scan a QR, confirm an emoji), so it gets a generous bound.
const DEFAULT_PAIRING_TIMEOUT_MS = 300_000;
// The worker itself stops waiting after 10 s.
const DEFAULT_FINISH_SENDING_TIMEOUT_MS = 11_000;
// How long to wait for the graceful `disconnect` round-trip before killing.
const DEFAULT_DISCONNECT_TIMEOUT_MS = 3_000;
// How long to wait after SIGTERM before escalating to SIGKILL.
const DEFAULT_KILL_GRACE_MS = 3_000;

export interface ChildWorkerClientOptions {
  readonly loginId: string;
  readonly profileDir: string;
  readonly environment?: "sandbox" | "live";
  /** SPKI certificate pinning for Threema servers (ARC-06). Defaults to enabled. */
  readonly tlsPinning?: boolean;
  readonly onIncomingMessage?: (message: IncomingThreemaMessageEvent) => void | Promise<void>;
  readonly onIncomingReaction?: (reaction: IncomingThreemaReactionEvent) => void | Promise<void>;
  readonly onOwnReaction?: (reaction: IncomingThreemaOwnReactionEvent) => void | Promise<void>;
  readonly onIncomingEdit?: (edit: IncomingThreemaEditEvent) => void | Promise<void>;
  readonly onIncomingDelete?: (deletion: IncomingThreemaDeleteEvent) => void | Promise<void>;
  readonly onIncomingReadReceipt?: (receipt: IncomingThreemaReadReceiptEvent) => void | Promise<void>;
  readonly onOwnReadReceipt?: (receipt: IncomingThreemaOwnReadReceiptEvent) => void | Promise<void>;
  readonly onOwnMessage?: (message: IncomingThreemaOwnMessageEvent) => void | Promise<void>;
  readonly onConnectionError?: (error: Error) => void;
  /** The connection has been failing for minutes. See {@link ConnectionTracker}. */
  readonly onConnectionFailing?: () => void;
  /** {@link ThreemaBridgeClient.listUnsentMessages} names one more message. */
  readonly onMessageGivenUp?: () => void;
  /** A new message waits for the next {@link ThreemaBridgeClient.sendMessagesAgain}. */
  readonly onUnsentCheckNeeded?: () => void;
  /** Must save that the message is sent again; the worker waits for that, but not for long. */
  readonly onSendingAgain?: (messageId: string) => Promise<void>;
  /** Management command prefix for messages to the user. Default `!threema`. */
  readonly commandPrefix?: string;
  /** True while the bridge tries on its own to bring this session up again. Only for messages to the user. */
  readonly isReconnecting?: () => boolean;
  readonly logger?: pino.Logger;
  readonly startupTimeoutMs?: number;
  readonly pairingTimeoutMs?: number;
  /** In case the child hangs, see {@link ThreemaBridgeClient.finishSending}. */
  readonly finishSendingTimeoutMs?: number;
  /** Bound on the graceful disconnect round-trip before the child is killed. */
  readonly disconnectTimeoutMs?: number;
  /** Grace period after SIGTERM before escalating to SIGKILL. */
  readonly killGraceMs?: number;
  /** Injectable for testing — defaults to a real child_process.fork. */
  readonly spawnChild?: (params: SpawnChildParams) => ChildHandle;
}

// ---------------------------------------------------------------------------
// Filesystem helper (mirrors ThreemaDesktopAdapter.hasIdentity)
// ---------------------------------------------------------------------------

const KEY_STORAGE_PATHS = [
  ["data", "keystorage.bin"],
  ["data", "keystorage.pb3"]
] as const;

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/** Reject with `message` if `promise` does not settle within `ms`. */
export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    );
  });
}

// ---------------------------------------------------------------------------
// ChildWorkerClient
// ---------------------------------------------------------------------------

export class ChildWorkerClient implements ThreemaBridgeClient {
  /**
   * Profiles being paired, across all clients: a reconnect uses a new client and must not load the old
   * profile while it is about to be replaced. A second pairing would write to the same directory.
   * The value stops the pairing.
   */
  static readonly #pairings = new Map<string, (discard: boolean) => Promise<boolean>>();
  /** The worker process of each profile until it has exited, also if it does not react to SIGKILL. */
  static readonly #workers = new Map<string, ChildHandle>();

  readonly #loginId: string;
  readonly #profileDir: string;
  readonly #environment: "sandbox" | "live";
  readonly #tlsPinning: boolean;
  readonly #onIncomingMessage: ((message: IncomingThreemaMessageEvent) => void | Promise<void>) | undefined;
  readonly #onIncomingReaction: ((reaction: IncomingThreemaReactionEvent) => void | Promise<void>) | undefined;
  readonly #onOwnReaction: ((reaction: IncomingThreemaOwnReactionEvent) => void | Promise<void>) | undefined;
  readonly #onIncomingEdit: ((edit: IncomingThreemaEditEvent) => void | Promise<void>) | undefined;
  readonly #onIncomingDelete: ((deletion: IncomingThreemaDeleteEvent) => void | Promise<void>) | undefined;
  readonly #onIncomingReadReceipt: ((receipt: IncomingThreemaReadReceiptEvent) => void | Promise<void>) | undefined;
  readonly #onOwnReadReceipt: ((receipt: IncomingThreemaOwnReadReceiptEvent) => void | Promise<void>) | undefined;
  readonly #onOwnMessage: ((message: IncomingThreemaOwnMessageEvent) => void | Promise<void>) | undefined;
  readonly #onConnectionError: ((error: Error) => void) | undefined;
  readonly #onConnectionFailing: (() => void) | undefined;
  readonly #onMessageGivenUp: (() => void) | undefined;
  readonly #onUnsentCheckNeeded: (() => void) | undefined;
  readonly #onSendingAgain: ((messageId: string) => Promise<void>) | undefined;
  readonly #commandPrefix: string;
  readonly #isReconnecting: () => boolean;
  readonly #logger: pino.Logger | undefined;
  readonly #startupTimeoutMs: number;
  readonly #pairingTimeoutMs: number;
  readonly #finishSendingTimeoutMs: number;
  readonly #disconnectTimeoutMs: number;
  readonly #killGraceMs: number;
  readonly #spawnChild: (params: SpawnChildParams) => ChildHandle;

  public isStarting = false;

  // Set when a child is running.
  #child: ChildHandle | undefined = undefined;
  #endpoint: RpcEndpoint | undefined = undefined;
  /** True once the child has loaded the session. Until then it can only be ended. */
  #ready = false;
  /** Of the current child. */
  #connection = new ConnectionTracker();
  // True once we have initiated a deliberate disconnect, so the child `exit`
  // it causes is not surfaced as a connection error (which would wrongly
  // trigger a reconnect of an intentionally-stopped session).
  #stopping = false;
  /** Settles when a child that is being ended has exited; it may use the profile until then. */
  #childExit: Promise<void> | undefined;

  public constructor(options: ChildWorkerClientOptions) {
    this.#loginId = options.loginId;
    this.#profileDir = options.profileDir;
    this.#environment = options.environment ?? "sandbox";
    this.#tlsPinning = options.tlsPinning ?? true;
    this.#onIncomingMessage = options.onIncomingMessage;
    this.#onIncomingReaction = options.onIncomingReaction;
    this.#onOwnReaction = options.onOwnReaction;
    this.#onIncomingEdit = options.onIncomingEdit;
    this.#onIncomingDelete = options.onIncomingDelete;
    this.#onIncomingReadReceipt = options.onIncomingReadReceipt;
    this.#onOwnReadReceipt = options.onOwnReadReceipt;
    this.#onOwnMessage = options.onOwnMessage;
    this.#onConnectionError = options.onConnectionError;
    this.#onConnectionFailing = options.onConnectionFailing;
    this.#onMessageGivenUp = options.onMessageGivenUp;
    this.#onUnsentCheckNeeded = options.onUnsentCheckNeeded;
    this.#onSendingAgain = options.onSendingAgain;
    this.#commandPrefix = options.commandPrefix ?? "!threema";
    this.#isReconnecting = options.isReconnecting ?? (() => false);
    this.#logger = options.logger;
    this.#startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.#pairingTimeoutMs = options.pairingTimeoutMs ?? DEFAULT_PAIRING_TIMEOUT_MS;
    this.#finishSendingTimeoutMs = options.finishSendingTimeoutMs ?? DEFAULT_FINISH_SENDING_TIMEOUT_MS;
    this.#disconnectTimeoutMs = options.disconnectTimeoutMs ?? DEFAULT_DISCONNECT_TIMEOUT_MS;
    this.#killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.#spawnChild = options.spawnChild ?? defaultSpawnChild;
  }

  public get connectionStatus(): ThreemaConnectionStatus | undefined {
    return this.#connection.status;
  }

  // ---------------------------------------------------------------------------
  // hasIdentity — filesystem check in the parent; no child needed.
  // ---------------------------------------------------------------------------

  public async hasIdentity(): Promise<boolean> {
    await this.#childExit;
    if (ChildWorkerClient.#pairings.has(this.#profileDir)) {
      throw new PairingInProgressError(this.#loginId);
    }
    if (this.#isProfileInUse()) throw new WorkerStillRunningError();
    await recoverProfile(this.#profileDir, this.#logger);
    await assertProfileLoadable(this.#profileDir);
    for (const segments of KEY_STORAGE_PATHS) {
      if (await fileExists(path.join(this.#profileDir, ...segments))) {
        return true;
      }
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // loadExistingIdentity — fork the child and wait for `ready` / `fatal` event.
  // The password travels ONLY via env; it is NEVER logged or put in an IPC message.
  // ---------------------------------------------------------------------------

  public loadExistingIdentity(options: LoadExistingIdentityOptions): Promise<LoadedThreemaIdentity> {
    if (this.#child !== undefined) {
      return Promise.reject(
        new Error(
          `ChildWorkerClient: a session child is already running for loginId=${this.#loginId}. ` +
            "Create a new ChildWorkerClient to start a fresh session."
        )
      );
    }

    if (ChildWorkerClient.#pairings.has(this.#profileDir)) {
      return Promise.reject(new PairingInProgressError(this.#loginId));
    }
    if (this.#isProfileInUse()) return Promise.reject(new WorkerStillRunningError());

    // The password travels ONLY via the child's environment variable.
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      THREEMA_KEY_STORAGE_PASSWORD: options.keyStoragePassword,
      BRIDGE_LOGIN_ID: this.#loginId,
      BRIDGE_PROFILE_DIR: this.#profileDir,
      BRIDGE_THREEMA_ENV: this.#environment,
      BRIDGE_THREEMA_TLS_PINNING: this.#tlsPinning ? "on" : "off"
    };

    const child = this.#fork(childEnv);
    this.#child = child;
    this.#connection = new ConnectionTracker(() => {
      if (this.#child === child && !this.#stopping) this.#onConnectionFailing?.();
    });

    return new Promise<LoadedThreemaIdentity>((resolve, reject) => {
      let settled = false;

      const settleResolve = (identity: LoadedThreemaIdentity): void => {
        if (settled) return;
        settled = true;
        clearTimeout(startupTimeout);
        resolve(identity);
      };

      // The caller learns from the rejection that the start failed, so the end of the child is no news.
      let failed = false;
      const settleReject = (err: Error): void => {
        if (settled) return;
        settled = true;
        failed = true;
        clearTimeout(startupTimeout);
        reject(err);
      };

      const startupTimeout = setTimeout(() => {
        this.#teardownChild();
        settleReject(
          new Error(
            `ChildWorkerClient: worker for loginId=${this.#loginId} did not become ready within ${this.#startupTimeoutMs}ms`
          )
        );
      }, this.#startupTimeoutMs);

      // Build the RPC endpoint. Its send calls child.send; events are routed here.
      const endpoint = new RpcEndpoint({
        send: (msg) => child.send(msg as ParentToChildMessage),
        onEvent: (event: ChildEvent) => {
          switch (event.type) {
            case "ready": {
              // The child is up. Resolve with a minimal LoadedThreemaIdentity proxy.
              // Top-level send* methods are called on this ChildWorkerClient; the
              // identity object is only used by callers who need profileDir / disconnect.
              const identity: LoadedThreemaIdentity = {
                profileDir: this.#profileDir,
                ownThreemaIdentity: event.ownThreemaIdentity,
                disconnect: () => this.disconnect()
              };
              this.#ready = true;
              settleResolve(identity);
              break;
            }

            case "fatal": {
              const err = new Error(`ChildWorkerClient: worker fatal error: ${event.error.message}`);
              const refused = this.#endIfRefused(err);
              this.#teardownChild();
              settleReject(refused ?? err);
              break;
            }

            case "incomingMessage":
              void this.#onIncomingMessage?.(event.event);
              break;

            case "incomingReaction":
              void this.#onIncomingReaction?.(event.event);
              break;

            case "ownReaction":
              void this.#onOwnReaction?.(event.event);
              break;

            case "incomingEdit":
              void this.#onIncomingEdit?.(event.event);
              break;

            case "incomingDelete":
              void this.#onIncomingDelete?.(event.event);
              break;

            case "incomingReadReceipt":
              void this.#onIncomingReadReceipt?.(event.event);
              break;

            case "ownReadReceipt":
              void this.#onOwnReadReceipt?.(event.event);
              break;

            case "ownMessage":
              void this.#onOwnMessage?.(event.event);
              break;

            case "connectionError": {
              const err = new Error(event.error.message);
              if (event.error.name !== undefined) {
                err.name = event.error.name;
              }
              const refused = this.#endIfRefused(err);
              if (refused !== undefined) settleReject(refused);
              else if (!this.#stopping && !failed) this.#onConnectionError?.(err);
              break;
            }

            case "connectionState":
              this.#connection.update(event.state);
              break;

            case "messageGivenUp":
              if (!this.#stopping) this.#onMessageGivenUp?.();
              break;

            case "unsentCheckNeeded":
              if (!this.#stopping) this.#onUnsentCheckNeeded?.();
              break;

            case "sendingAgain":
              void this.#saveAttempt(endpoint, event.messageId);
              break;

            case "pairingState":
              // Not expected in a load-mode worker; ignore.
              break;
          }
        }
      });
      this.#endpoint = endpoint;

      // Feed every incoming message from the child into the endpoint.
      child.on("message", (msg) => endpoint.handleMessage(msg));

      // Child process-level error (e.g., spawn failure).
      child.on("error", (err) => {
        this.#logger?.error({ err }, "ChildWorkerClient: child process error");
        this.#teardownChild();
        settleReject(err);
      });

      // Child process exit.
      child.on("exit", (code, signal) => {
        this.#logger?.warn({ code, signal, loginId: this.#loginId }, "ChildWorkerClient: child process exited");

        if (!settled) {
          // Exited before ready — reject the load promise.
          endpoint.dispose();
          this.#clearChildState();
          settleReject(
            new Error(
              `ChildWorkerClient: worker for loginId=${this.#loginId} exited before becoming ready ` +
                `(code=${code ?? "null"}, signal=${signal ?? "null"})`
            )
          );
        } else {
          // Exited after ready. Dispose the endpoint to reject any in-flight
          // RPCs, then clear local state.
          endpoint.dispose();
          this.#clearChildState();
          // Surface an unexpected exit as a connection error so the parent can
          // re-fork (WI-5). Suppress it when WE initiated the disconnect — that
          // exit is expected and must not trigger a reconnect.
          if (!this.#stopping && !failed) {
            this.#onConnectionError?.(
              new Error(
                `ChildWorkerClient: worker for loginId=${this.#loginId} exited unexpectedly ` +
                  `(code=${code ?? "null"}, signal=${signal ?? "null"})`
              )
            );
          }
        }
      });
    });
  }

  // ---------------------------------------------------------------------------
  // sendTextMessage
  // ---------------------------------------------------------------------------

  public sendTextMessage(options: SendTextMessageOptions): Promise<SentThreemaMessage> {
    const endpoint = this.#ready ? this.#endpoint : undefined;
    if (endpoint === undefined) {
      return Promise.reject(this.#notLoadedError());
    }
    return endpoint.request<SendTextCommand>({ type: "sendText", options });
  }

  // ---------------------------------------------------------------------------
  // sendMediaMessage
  // ---------------------------------------------------------------------------

  public sendMediaMessage(options: SendMediaMessageOptions): Promise<SentThreemaMessage> {
    const endpoint = this.#ready ? this.#endpoint : undefined;
    if (endpoint === undefined) {
      return Promise.reject(this.#notLoadedError());
    }
    return endpoint.request<SendMediaCommand>({ type: "sendMedia", options });
  }

  // ---------------------------------------------------------------------------
  // sendReaction / markRead
  // ---------------------------------------------------------------------------

  public sendReaction(options: SendReactionOptions): Promise<void> {
    const endpoint = this.#ready ? this.#endpoint : undefined;
    if (endpoint === undefined) {
      return Promise.reject(this.#notLoadedError());
    }
    return endpoint.request<SendReactionCommand>({ type: "sendReaction", options });
  }

  public editMessage(options: EditMessageOptions): Promise<void> {
    const endpoint = this.#ready ? this.#endpoint : undefined;
    if (endpoint === undefined) {
      return Promise.reject(this.#notLoadedError());
    }
    return endpoint.request<EditMessageCommand>({ type: "editMessage", options });
  }

  public deleteMessage(options: DeleteMessageOptions): Promise<void> {
    const endpoint = this.#ready ? this.#endpoint : undefined;
    if (endpoint === undefined) {
      return Promise.reject(this.#notLoadedError());
    }
    return endpoint.request<DeleteMessageCommand>({ type: "deleteMessage", options });
  }

  public markRead(options: MarkReadOptions): Promise<void> {
    const endpoint = this.#ready ? this.#endpoint : undefined;
    if (endpoint === undefined) {
      return Promise.reject(this.#notLoadedError());
    }
    return endpoint.request<MarkReadCommand>({ type: "markRead", options });
  }

  // ---------------------------------------------------------------------------
  // waitForBacklogProcessed / listBackfillCandidates / fetchBackfillMessage
  // ---------------------------------------------------------------------------

  public waitForBacklogProcessed(): Promise<void> {
    const endpoint = this.#ready ? this.#endpoint : undefined;
    if (endpoint === undefined) {
      return Promise.reject(this.#notLoadedError());
    }
    return endpoint.request<WaitForBacklogCommand>({ type: "waitForBacklog" });
  }

  public listBackfillCandidates(sinceMs: number): Promise<BackfillCandidateList> {
    const endpoint = this.#ready ? this.#endpoint : undefined;
    if (endpoint === undefined) {
      return Promise.reject(this.#notLoadedError());
    }
    return endpoint.request<ListBackfillCommand>({ type: "listBackfill", sinceMs });
  }

  public fetchBackfillMessage(conversationTag: string, messageId: string): Promise<BackfillFetchResult> {
    const endpoint = this.#ready ? this.#endpoint : undefined;
    if (endpoint === undefined) {
      return Promise.reject(this.#notLoadedError());
    }
    return endpoint.request<FetchBackfillCommand>({ type: "fetchBackfill", conversationTag, messageId });
  }

  // ---------------------------------------------------------------------------
  // listUnsentMessages / sendMessagesAgain / finishSending
  // ---------------------------------------------------------------------------

  public listUnsentMessages(): Promise<UnsentMessageList> {
    const endpoint = this.#ready ? this.#endpoint : undefined;
    if (endpoint === undefined) {
      return Promise.reject(this.#notLoadedError());
    }
    return endpoint.request<ListUnsentCommand>({ type: "listUnsent" });
  }

  public sendMessagesAgain(messages: readonly MessageToSendAgain[], heldBackIds: readonly string[]): Promise<void> {
    const endpoint = this.#ready ? this.#endpoint : undefined;
    if (endpoint === undefined) {
      return Promise.reject(this.#notLoadedError());
    }
    return endpoint.request<SendAgainCommand>({ type: "sendAgain", messages, heldBackIds });
  }

  async #saveAttempt(endpoint: RpcEndpoint, messageId: string): Promise<void> {
    try {
      await this.#onSendingAgain?.(messageId);
      await endpoint.request<AttemptSavedCommand>({ type: "attemptSaved", messageId });
    } catch (err) {
      this.#logger?.warn({ err, loginId: this.#loginId, messageId }, "Could not save that a message is sent again");
    }
  }

  public async finishSending(): Promise<void> {
    if (!this.#ready || this.#endpoint === undefined) return;
    try {
      const finished = this.#endpoint.request<FinishSendingCommand>({ type: "finishSending" });
      await withTimeout(finished, this.#finishSendingTimeoutMs, "the worker did not answer in time");
    } catch (err) {
      this.#logger?.warn({ err, loginId: this.#loginId }, "Could not wait until Threema has all messages");
    }
  }

  // ---------------------------------------------------------------------------
  // disconnect — best-effort graceful shutdown, then SIGTERM.
  // Idempotent: safe to call when no child is running.
  // ---------------------------------------------------------------------------

  public async disconnect(): Promise<void> {
    if (this.#child === undefined || this.#endpoint === undefined) {
      await this.#childExit;
      return;
    }

    const endpoint = this.#endpoint;
    const child = this.#child;

    // Mark this as a deliberate stop so the resulting child `exit` is not
    // surfaced as a connection error, and clear state first so a re-entrant
    // call is a no-op.
    this.#stopping = true;
    this.#clearChildState();
    this.#childExit = this.#endChild(child, endpoint);
    await this.#childExit;
  }

  async #endChild(child: ChildHandle, endpoint: RpcEndpoint): Promise<void> {
    // Best-effort graceful disconnect, bounded so a hung child can't stall
    // shutdown (the disconnect RPC would otherwise wait forever).
    try {
      await withTimeout(
        endpoint.request<DisconnectCommand>({ type: "disconnect" }),
        this.#disconnectTimeoutMs,
        `disconnect command did not complete within ${this.#disconnectTimeoutMs}ms`
      );
    } catch (err) {
      this.#logger?.warn({ err, loginId: this.#loginId }, "ChildWorkerClient: disconnect command failed/timed out");
    }

    endpoint.dispose();
    await this.#terminateChild(child);
  }

  // ---------------------------------------------------------------------------
  // terminateChild — SIGTERM, escalating to SIGKILL if the child does not exit
  // within the grace period. Always resolves within a bound so it cannot hang.
  // ---------------------------------------------------------------------------

  #terminateChild(child: ChildHandle): Promise<void> {
    if (ChildWorkerClient.#workers.get(this.#profileDir) !== child) return Promise.resolve(); // has exited, or never started
    return new Promise<void>((resolve) => {
      let done = false;
      const killTimer = setTimeout(() => {
        this.#logger?.warn(
          { loginId: this.#loginId },
          "ChildWorkerClient: child did not exit after SIGTERM; escalating to SIGKILL"
        );
        child.kill("SIGKILL");
      }, this.#killGraceMs);
      // Absolute bound: resolve even if no `exit` ever arrives. (Not unref'd —
      // this timer is what guarantees disconnect() resolves; both timers are
      // cleared in finish() so they never leak.)
      const hardTimer = setTimeout(() => {
        this.#logger?.error(
          { loginId: this.#loginId, pid: child.pid },
          "The worker process does not end, not even after SIGKILL. Its Threema profile cannot be used until it does"
        );
        finish();
      }, this.#killGraceMs * 2);

      function finish(): void {
        if (done) {
          return;
        }
        done = true;
        clearTimeout(killTimer);
        clearTimeout(hardTimer);
        resolve();
      }

      child.on("exit", () => finish());
      child.kill("SIGTERM");
    });
  }

  // ---------------------------------------------------------------------------
  // startPairing — fork a transient pairing child (mode=pair), stream pairing
  // state to the caller, and resolve only after that child has EXITED so its
  // pairing connection is closed before a session child loads (COR-08). The
  // password travels only via env; the command carries no secret.
  // ---------------------------------------------------------------------------

  public startPairing(options: StartPairingOptions): Promise<PairingResult> {
    if (this.#child !== undefined) {
      return Promise.reject(
        new UserFacingError(
          `Your Threema session is already running. To link it again, send \`${this.#commandPrefix} unpair\` ` +
            `and then \`${this.#commandPrefix} pair\`.`
        )
      );
    }
    if (ChildWorkerClient.#pairings.has(this.#profileDir)) {
      return Promise.reject(
        new UserFacingError(
          `A pairing is already running. Scan its QR code, or stop it with \`${this.#commandPrefix} stop-pairing\`.`
        )
      );
    }

    if (this.#isProfileInUse()) {
      return Promise.reject(
        new UserFacingError(
          `${new WorkerStillRunningError().message} Please try this again in a minute. ` +
            "If this lasts, ask your bridge administrator."
        )
      );
    }

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      THREEMA_KEY_STORAGE_PASSWORD: options.keyStoragePassword,
      BRIDGE_LOGIN_ID: this.#loginId,
      BRIDGE_PROFILE_DIR: this.#profileDir,
      BRIDGE_THREEMA_ENV: this.#environment,
      BRIDGE_THREEMA_TLS_PINNING: this.#tlsPinning ? "on" : "off",
      BRIDGE_WORKER_MODE: "pair"
    };

    const child = this.#fork(childEnv);

    const states: PairingState[] = [];
    let fatalError: Error | undefined;
    /** The key storage is being written and Threema links the device: too late to stop. */
    let completing = false;
    let discarded = false;

    const endpoint = new RpcEndpoint({
      send: (msg) => child.send(msg as ParentToChildMessage),
      onEvent: (event: ChildEvent) => {
        if (event.type === "pairingState") {
          if (fatalError !== undefined) return; // already ended: nothing more to tell the user
          const { state } = event;
          completing ||= state.state === "registered" || (state.state === "syncing" && state.phase === "encrypting");
          states.push(event.state);
          void options.onPairingState?.(event.state);
        } else if (event.type === "fatal") {
          fatalError ??= new Error(`Pairing worker fatal error: ${event.error.message}`);
        }
      }
    });
    child.on("message", (msg) => endpoint.handleMessage(msg));

    // Resolves once the pairing child has fully exited (connection closed), or does not even end after SIGKILL.
    let resolveExit!: () => void;
    const exited = new Promise<void>((resolve) => (resolveExit = resolve));
    const onExit = (): void => {
      endpoint.dispose();
      resolveExit();
    };
    /** Set `fatalError` first. */
    const endChild = (): void => void this.#terminateChild(child).then(onExit);
    child.on("exit", onExit);
    // The child may still be alive (e.g. a failed IPC send), and then it still writes to the profile.
    child.on("error", (err) => {
      endpoint.dispose();
      if (fatalError !== undefined) return;
      fatalError = err;
      endChild();
    });

    ChildWorkerClient.#pairings.set(this.#profileDir, async (discard) => {
      if (!discard && (completing || fatalError !== undefined)) return false;
      discarded ||= discard;
      if (fatalError === undefined) {
        fatalError = new PairingStoppedError();
        this.#logger?.info({ loginId: this.#loginId }, "Stopping the Threema pairing");
        endChild();
      }
      // The pairing can still win, if the child succeeded before the signal reached it.
      return await result.then(
        () => false,
        (err: unknown) => err instanceof PairingStoppedError
      );
    });

    const result = (async (): Promise<PairingResult> => {
      const timeout = setTimeout(() => {
        this.#logger?.warn({ loginId: this.#loginId, timeoutMs: this.#pairingTimeoutMs }, "Threema pairing timed out");
        fatalError ??= new PairingTimeoutError();
        endChild();
      }, this.#pairingTimeoutMs);

      try {
        try {
          // The command carries no password (the child uses its env value).
          await endpoint.request<StartPairingCommand>({ type: "startPairing", keyStoragePassword: "" });
        } catch (err) {
          // Pairing failed or the child died mid-pairing — make sure it is gone.
          await exited;
          await this.#discardFailedPairing();
          throw fatalError ?? (err instanceof Error ? err : new Error(String(err)));
        }

        // Pairing succeeded; wait for the child to exit so its connection is
        // closed before the caller forks a session child (COR-08).
        await exited;
        const hangs = this.#isProfileInUse(); // only possible if it was stopped or took too long
        if (discarded || hangs) {
          await this.#discardFailedPairing();
          throw (hangs ? fatalError : undefined) ?? new PairingStoppedError();
        }
        await activatePairedProfile(this.#profileDir);
        await this.#removeProfileCopy(replacedProfileDir(this.#profileDir));
        // An unpair can arrive while the profile is put in place. It waits for this, then deletes everything.
        if (discarded) throw new PairingStoppedError();
        return { profileDir: this.#profileDir, states };
      } finally {
        ChildWorkerClient.#pairings.delete(this.#profileDir);
        clearTimeout(timeout);
      }
    })();
    return result;
  }

  public async stopPairing(discard = false): Promise<boolean> {
    return (await ChildWorkerClient.#pairings.get(this.#profileDir)?.(discard)) ?? false;
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  #fork(env: NodeJS.ProcessEnv): ChildHandle {
    const { modulePath } = resolveWorkerForkTarget(import.meta.url);
    const child = this.#spawnChild({ modulePath, env });
    const workers = ChildWorkerClient.#workers;
    workers.set(this.#profileDir, child);
    const onGone = (): void => {
      if (workers.get(this.#profileDir) === child) workers.delete(this.#profileDir);
    };
    child.on("exit", onGone);
    child.on("error", () => {
      if (child.pid === undefined) onGone(); // otherwise the error is about a process that still exists
    });
    return child;
  }

  #isProfileInUse(): boolean {
    return ChildWorkerClient.#workers.has(this.#profileDir);
  }

  /** Recovers first: if the pairing failed before it started, the directory can be a complete profile. */
  async #discardFailedPairing(): Promise<void> {
    try {
      await recoverProfile(this.#profileDir, this.#logger);
    } catch (err) {
      this.#logger?.warn({ err }, "Could not recover the Threema profile");
      return;
    }
    await this.#removeProfileCopy(pairingProfileDir(this.#profileDir));
  }

  /** Best-effort: it must not change the pairing result. The next pairing or unpairing tries again. */
  async #removeProfileCopy(dir: string): Promise<void> {
    await rm(dir, { recursive: true, force: true }).catch((err: unknown) => {
      this.#logger?.warn({ err, dir }, "Could not delete an obsolete Threema profile copy");
    });
  }

  /**
   * If Threema refused the session for good, stops the worker and reports that once, instead of the
   * worker exit that follows.
   */
  #endIfRefused(err: Error): SessionRefusedError | undefined {
    const refusal = parseSessionRefusal(err.message);
    if (refusal === undefined) return undefined;
    const refused = new SessionRefusedError(refusal);
    if (this.#stopping) return refused;
    this.#stopping = true;
    this.#endpoint?.dispose();
    this.#teardownChild();
    this.#onConnectionError?.(refused);
    return refused;
  }

  #notLoadedError(): Error {
    // Shown to the user in the room of the message that could not be sent.
    const status = `\`${this.#commandPrefix} status\``;
    if (this.#child === undefined && !this.isStarting && !this.#isReconnecting()) {
      return new UserFacingError(`Your Threema session is not active. Send ${status} to see why.`);
    }
    const state = this.#isReconnecting()
      ? "Your Threema session is interrupted, the bridge is reconnecting." // the words of the status command
      : "Your Threema session is still starting.";
    return new UserFacingError(`${state} Please try this again once ${status} says "Connected".`);
  }

  #clearChildState(): void {
    this.#child = undefined;
    this.#endpoint = undefined;
    this.#ready = false;
  }

  #teardownChild(): void {
    this.#endpoint?.dispose();
    if (this.#child !== undefined) this.#childExit = this.#terminateChild(this.#child);
    this.#clearChildState();
  }
}
