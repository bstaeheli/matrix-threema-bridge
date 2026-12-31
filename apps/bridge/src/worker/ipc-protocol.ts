import { randomUUID } from "node:crypto";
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
  LoadExistingIdentityOptions,
  MarkReadOptions,
  PairingState,
  SendMediaMessageOptions,
  SendReactionOptions,
  SendTextMessageOptions,
  SentThreemaMessage,
  MessageToSendAgain,
  UnsentMessageList
} from "../threema/ThreemaBridgeClient.js";

// ---------------------------------------------------------------------------
// Commands (parent → child)
// ---------------------------------------------------------------------------

export interface LoadCommand {
  readonly kind: "command";
  readonly type: "load";
  readonly id: string;
  readonly options: LoadExistingIdentityOptions;
}

export interface HasIdentityCommand {
  readonly kind: "command";
  readonly type: "hasIdentity";
  readonly id: string;
}

export interface SendTextCommand {
  readonly kind: "command";
  readonly type: "sendText";
  readonly id: string;
  readonly options: SendTextMessageOptions;
}

export interface SendMediaCommand {
  readonly kind: "command";
  readonly type: "sendMedia";
  readonly id: string;
  readonly options: SendMediaMessageOptions;
}

export interface SendReactionCommand {
  readonly kind: "command";
  readonly type: "sendReaction";
  readonly id: string;
  readonly options: SendReactionOptions;
}

export interface EditMessageCommand {
  readonly kind: "command";
  readonly type: "editMessage";
  readonly id: string;
  readonly options: EditMessageOptions;
}

export interface DeleteMessageCommand {
  readonly kind: "command";
  readonly type: "deleteMessage";
  readonly id: string;
  readonly options: DeleteMessageOptions;
}

export interface MarkReadCommand {
  readonly kind: "command";
  readonly type: "markRead";
  readonly id: string;
  readonly options: MarkReadOptions;
}

export interface WaitForBacklogCommand {
  readonly kind: "command";
  readonly type: "waitForBacklog";
  readonly id: string;
}

export interface ListBackfillCommand {
  readonly kind: "command";
  readonly type: "listBackfill";
  readonly id: string;
  readonly sinceMs: number;
}

export interface FetchBackfillCommand {
  readonly kind: "command";
  readonly type: "fetchBackfill";
  readonly id: string;
  readonly conversationTag: string;
  readonly messageId: string;
}

export interface ListUnsentCommand {
  readonly kind: "command";
  readonly type: "listUnsent";
  readonly id: string;
}

export interface SendAgainCommand {
  readonly kind: "command";
  readonly type: "sendAgain";
  readonly id: string;
  readonly messages: readonly MessageToSendAgain[];
  readonly heldBackIds: readonly string[];
}

/** The answer to a {@link SendingAgainEvent}. */
export interface AttemptSavedCommand {
  readonly kind: "command";
  readonly type: "attemptSaved";
  readonly id: string;
  readonly messageId: string;
}

export interface FinishSendingCommand {
  readonly kind: "command";
  readonly type: "finishSending";
  readonly id: string;
}

export interface DisconnectCommand {
  readonly kind: "command";
  readonly type: "disconnect";
  readonly id: string;
}

export interface StartPairingCommand {
  readonly kind: "command";
  readonly type: "startPairing";
  readonly id: string;
  readonly keyStoragePassword: string;
}

export type ParentToChildMessage =
  | LoadCommand
  | HasIdentityCommand
  | SendTextCommand
  | SendMediaCommand
  | SendReactionCommand
  | EditMessageCommand
  | DeleteMessageCommand
  | MarkReadCommand
  | WaitForBacklogCommand
  | ListBackfillCommand
  | FetchBackfillCommand
  | ListUnsentCommand
  | SendAgainCommand
  | AttemptSavedCommand
  | FinishSendingCommand
  | DisconnectCommand
  | StartPairingCommand;

// ---------------------------------------------------------------------------
// Response result types per command
// ---------------------------------------------------------------------------

export type CommandResultMap = {
  load: void;
  hasIdentity: boolean;
  sendText: SentThreemaMessage;
  sendMedia: SentThreemaMessage;
  sendReaction: void;
  editMessage: void;
  deleteMessage: void;
  markRead: void;
  waitForBacklog: void;
  listBackfill: BackfillCandidateList;
  fetchBackfill: BackfillFetchResult;
  listUnsent: UnsentMessageList;
  sendAgain: void;
  attemptSaved: void;
  finishSending: void;
  disconnect: void;
  startPairing: void;
};

// ---------------------------------------------------------------------------
// Responses (child → parent, correlated by id)
// ---------------------------------------------------------------------------

export interface OkResponse<R> {
  readonly kind: "response";
  readonly id: string;
  readonly ok: true;
  readonly result: R;
}

export interface ErrorResponse {
  readonly kind: "response";
  readonly id: string;
  readonly ok: false;
  readonly error: { readonly message: string; readonly name?: string };
}

export type CommandResponse<T extends ParentToChildMessage["type"] = ParentToChildMessage["type"]> =
  OkResponse<CommandResultMap[T]> | ErrorResponse;

// ---------------------------------------------------------------------------
// Events (child → parent, unsolicited, no id)
// ---------------------------------------------------------------------------

export interface ReadyEvent {
  readonly kind: "event";
  readonly type: "ready";
  readonly ownThreemaIdentity?: string;
}

export interface IncomingMessageEvent {
  readonly kind: "event";
  readonly type: "incomingMessage";
  readonly event: IncomingThreemaMessageEvent;
}

export interface IncomingReactionEvent {
  readonly kind: "event";
  readonly type: "incomingReaction";
  readonly event: IncomingThreemaReactionEvent;
}

export interface OwnReactionEvent {
  readonly kind: "event";
  readonly type: "ownReaction";
  readonly event: IncomingThreemaOwnReactionEvent;
}

export interface IncomingEditEvent {
  readonly kind: "event";
  readonly type: "incomingEdit";
  readonly event: IncomingThreemaEditEvent;
}

export interface IncomingDeleteEvent {
  readonly kind: "event";
  readonly type: "incomingDelete";
  readonly event: IncomingThreemaDeleteEvent;
}

export interface IncomingReadReceiptEvent {
  readonly kind: "event";
  readonly type: "incomingReadReceipt";
  readonly event: IncomingThreemaReadReceiptEvent;
}

export interface OwnReadReceiptEvent {
  readonly kind: "event";
  readonly type: "ownReadReceipt";
  readonly event: IncomingThreemaOwnReadReceiptEvent;
}

/** The owner's own Threema message (phone-sent), for double-puppet mirroring (WP8/#60). Media
 * bytes cross the worker boundary the same way inbound media already does (advanced serialization
 * over the forked child's IPC channel — Buffer survives structured clone). */
export interface OwnMessageEvent {
  readonly kind: "event";
  readonly type: "ownMessage";
  readonly event: IncomingThreemaOwnMessageEvent;
}

export interface ConnectionErrorEvent {
  readonly kind: "event";
  readonly type: "connectionError";
  readonly error: { readonly message: string; readonly name?: string };
}

/** Upstream's `ConnectionState`, for the `status` command. */
export interface ConnectionStateEvent {
  readonly kind: "event";
  readonly type: "connectionState";
  readonly state: number;
}

/** `listUnsent` names the message. */
export interface MessageGivenUpEvent {
  readonly kind: "event";
  readonly type: "messageGivenUp";
}

/** The bridge should decide now about the messages that it holds back: a new one waits for that. */
export interface UnsentCheckNeededEvent {
  readonly kind: "event";
  readonly type: "unsentCheckNeeded";
}

/** The worker waits a moment for the `attemptSaved` command, then sends the message again. */
export interface SendingAgainEvent {
  readonly kind: "event";
  readonly type: "sendingAgain";
  readonly messageId: string;
}

export interface PairingStateEvent {
  readonly kind: "event";
  readonly type: "pairingState";
  readonly state: PairingState;
}

export interface FatalEvent {
  readonly kind: "event";
  readonly type: "fatal";
  readonly error: { readonly message: string };
}

export type ChildEvent =
  | ReadyEvent
  | IncomingMessageEvent
  | IncomingReactionEvent
  | OwnReactionEvent
  | IncomingEditEvent
  | IncomingDeleteEvent
  | IncomingReadReceiptEvent
  | OwnReadReceiptEvent
  | OwnMessageEvent
  | ConnectionErrorEvent
  | ConnectionStateEvent
  | MessageGivenUpEvent
  | UnsentCheckNeededEvent
  | SendingAgainEvent
  | PairingStateEvent
  | FatalEvent;

// ---------------------------------------------------------------------------
// Combined child → parent message union
// ---------------------------------------------------------------------------

export type ChildToParentMessage = CommandResponse | ChildEvent;

// ---------------------------------------------------------------------------
// Serialized error shape
// ---------------------------------------------------------------------------

export interface SerializedError {
  readonly message: string;
  readonly name?: string;
}

function deserializeError(serialized: SerializedError): Error {
  const err = new Error(serialized.message);
  if (serialized.name !== undefined) {
    err.name = serialized.name;
  }
  return err;
}

// ---------------------------------------------------------------------------
// RpcEndpoint
// ---------------------------------------------------------------------------

export interface RpcEndpointOptions {
  /** Sends a message to the remote side. */
  readonly send: (msg: ChildToParentMessage | ParentToChildMessage) => void;
  /** Called when an unsolicited event arrives from the child. */
  readonly onEvent?: (event: ChildEvent) => void;
  /** Per-request timeout in milliseconds. Defaults to no timeout. */
  readonly timeoutMs?: number;
}

interface PendingRequest {
  readonly resolve: (result: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timeoutHandle?: ReturnType<typeof setTimeout>;
}

/**
 * Transport-agnostic RPC helper for parent↔child IPC.
 *
 * Inject a `send` function pointing at the remote side's input. Call
 * `handleMessage` whenever a message arrives from the remote side.
 * Use `request` to send a command and await its correlated response.
 */
/** The worker ended before it answered, so the command may or may not have been carried out. */
export class WorkerInterruptedError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "WorkerInterruptedError";
  }
}

export class RpcEndpoint {
  private readonly _send: (msg: ChildToParentMessage | ParentToChildMessage) => void;
  private readonly _onEvent: ((event: ChildEvent) => void) | undefined;
  private readonly _timeoutMs: number | undefined;
  private readonly _pending = new Map<string, PendingRequest>();
  private _disposed = false;

  public constructor(options: RpcEndpointOptions) {
    this._send = options.send;
    this._onEvent = options.onEvent;
    this._timeoutMs = options.timeoutMs;
  }

  /**
   * Send a command and return a Promise that resolves/rejects when the
   * matching response (same `id`) arrives.
   */
  public request<T extends ParentToChildMessage>(
    command: Omit<T, "kind" | "id"> & { type: T["type"] }
  ): Promise<CommandResultMap[T["type"]]> {
    if (this._disposed) {
      return Promise.reject(new WorkerInterruptedError("RpcEndpoint has been disposed"));
    }

    const id = randomUUID();
    const msg = { ...command, kind: "command" as const, id } as unknown as ParentToChildMessage;

    return new Promise<CommandResultMap[T["type"]]>((resolve, reject) => {
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      if (this._timeoutMs !== undefined) {
        timeoutHandle = setTimeout(() => {
          if (this._pending.delete(id)) {
            reject(new Error(`RPC request timed out after ${this._timeoutMs}ms (id=${id}, type=${command.type})`));
          }
        }, this._timeoutMs);
      }

      this._pending.set(id, {
        resolve: resolve as (result: unknown) => void,
        reject,
        timeoutHandle
      });

      this._send(msg);
    });
  }

  /**
   * Feed an incoming message from the remote side into this endpoint.
   * Responses are correlated by id; events are forwarded to `onEvent`.
   */
  public handleMessage(msg: ChildToParentMessage | ParentToChildMessage): void {
    if (msg.kind === "response") {
      const pending = this._pending.get(msg.id);
      if (pending === undefined) return;

      clearTimeout(pending.timeoutHandle);
      this._pending.delete(msg.id);

      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        pending.reject(deserializeError(msg.error));
      }
    } else if (msg.kind === "event") {
      this._onEvent?.(msg);
    }
    // "command" messages arriving on this side are ignored by the RpcEndpoint
    // (the worker side will handle them through a separate dispatch layer).
  }

  /**
   * Dispose this endpoint, rejecting all still-pending requests immediately.
   */
  public dispose(): void {
    if (this._disposed) return;
    this._disposed = true;

    for (const [id, pending] of this._pending) {
      clearTimeout(pending.timeoutHandle);
      pending.reject(new WorkerInterruptedError(`RpcEndpoint disposed with pending request (id=${id})`));
    }
    this._pending.clear();
  }
}
