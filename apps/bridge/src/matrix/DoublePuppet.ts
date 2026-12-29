import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { BridgeStateStore } from "../storage/bridge-state.js";
import type { BackfillMessageMedia } from "../threema/ThreemaBridgeClient.js";

/**
 * Up to v0.7.2, the bridge logged in as each owner and stored the access token in `bridge_state` under this
 * key, with this instead of a login ID.
 */
const STORED_TOKEN_KEY = "double_puppet_access_token";
const STORED_TOKEN_LOGIN_ID = "-";

/** For the requests that are not part of the bridging itself. */
const CHECK_TIMEOUT_MS = 10_000;

/**
 * Content key that marks what the bridge sent as an owner, so that it is not taken for something new when
 * the homeserver delivers it (like `fi.mau.double_puppet_source` of mautrix). A Matrix client can copy it
 * into another message, e.g. when forwarding, so the marker also names the room and the Threema message.
 */
const MIRRORED_KEY = "io.github.bstaeheli.matrix_threema_bridge.mirrored";

export interface MirroredMarker {
  /** The bot of the bridge that sent the event. */
  readonly source: string;
  readonly roomId: string;
  /** Only for messages. */
  readonly threemaMessageId?: string;
}

function markMirrored(marker: MirroredMarker): Record<string, unknown> {
  return {
    [MIRRORED_KEY]: { source: marker.source, room_id: marker.roomId, threema_message_id: marker.threemaMessageId }
  };
}

export function mirroredMarkerFrom(content: Record<string, unknown>): MirroredMarker | undefined {
  const marker = content[MIRRORED_KEY];
  if (typeof marker !== "object" || marker === null) return undefined;
  const { source, room_id: roomId, threema_message_id: threemaMessageId } = marker as Record<string, unknown>;
  if (typeof source !== "string" || typeof roomId !== "string") return undefined;
  return { source, roomId, ...(typeof threemaMessageId === "string" && { threemaMessageId }) };
}

/** Minimal fetch surface so tests can inject a recording fake. */
export interface FetchResponseLike {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}

export type FetchLike = (
  url: string,
  init?: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    /** JSON string for client-API calls; raw bytes for media uploads. */
    readonly body?: string | Buffer;
    readonly signal?: AbortSignal;
  }
) => Promise<FetchResponseLike>;

/** Request body variant for `#request`/`#send`: JSON client-API calls vs. raw-bytes media uploads. */
type RequestBody =
  | { readonly kind: "json"; readonly value: Record<string, unknown> }
  | { readonly kind: "bytes"; readonly bytes: Buffer; readonly contentType: string };

export interface DoublePuppetServiceOptions {
  readonly enabled: boolean;
  /** Identifies this bridge in the events that it sends as an owner. */
  readonly botUserId: string;
  /** The double-puppet appservice's as_token (NOT the bridge's own AS token). Required when enabled. */
  readonly asToken?: string;
  /** Homeserver client API base URL, e.g. http://localhost:8008. */
  readonly homeserverUrl: string;
  readonly state: BridgeStateStore;
  readonly logger?: Logger;
  /** Sends a notice to the management room of the owner. A failure is only logged. */
  readonly notifyOwner?: (ownerMatrixUserId: string, body: string) => Promise<void>;
  /** Injectable for tests; defaults to global fetch. */
  readonly fetchImpl?: FetchLike;
}

export type DoublePuppetState = "disabled" | "enabled" | "failed";

function refusedNotice(status: number): string {
  const cause =
    status === 401
      ? "the double-puppet AppService registration is missing on the homeserver, or its as_token differs from the " +
        "one in the bridge configuration"
      : "the user namespace of the double-puppet AppService registration does not include your Matrix ID";
  return (
    "⚠️ Double puppeting does not work: the homeserver does not let the bridge act as you. Messages, reactions " +
    "and read receipts from your own phone will not appear in Matrix. Everything else works.\n" +
    `Likely cause: ${cause}. Please tell the administrator of the bridge. The status command shows whether it ` +
    "works again."
  );
}

/** An echo normally arrives within moments, but a request can wait, and a homeserver can be busy. */
const REMEMBER_READ_RECEIPTS_MS = 60 * 60 * 1000;

/**
 * Appservice double puppeting (#26): client API calls as an owner, with the `as_token` of a dedicated
 * AppService and the `user_id` parameter. With `rate_limited: false` in its registration, the message limit
 * of the homeserver does not apply, unlike with an access token of the owner (#125). Everything is
 * best-effort: any failure degrades to single-puppet behavior (callers no-op on undefined).
 *
 * Before the first action of an owner, the bridge asks the homeserver whether it accepts the token for them.
 * If not, the owner is told once, and the next action asks again. The token is only ever sent in the
 * Authorization header. Logs carry the HTTP status, Matrix errcode and error name only.
 */
export class DoublePuppetService {
  readonly #enabled: boolean;
  readonly #botUserId: string;
  readonly #asToken: string | undefined;
  readonly #homeserverUrl: string;
  readonly #state: BridgeStateStore;
  readonly #logger: Logger | undefined;
  readonly #fetch: FetchLike;
  /** Owners the homeserver lets the bridge act as. */
  readonly #accepted = new Set<string>();
  /** Owners who know that the homeserver refuses it. */
  readonly #notified = new Set<string>();
  readonly #notifyOwner: DoublePuppetServiceOptions["notifyOwner"];
  /** When the latest read receipts were sent as an owner, by `<owner>|<event ID>`, oldest first. */
  readonly #sentReadReceipts = new Map<string, number>();

  public constructor(options: DoublePuppetServiceOptions) {
    this.#enabled = options.enabled;
    this.#botUserId = options.botUserId;
    this.#asToken = options.asToken;
    this.#homeserverUrl = options.homeserverUrl.replace(/\/+$/, "");
    this.#state = options.state;
    this.#logger = options.logger;
    this.#notifyOwner = options.notifyOwner;
    this.#fetch = options.fetchImpl ?? (fetch as unknown as FetchLike);
  }

  public isEnabled(): boolean {
    return this.#enabled;
  }

  /** Asks the homeserver whether the bridge can act as this owner. */
  public async stateFor(ownerMatrixUserId: string): Promise<DoublePuppetState> {
    if (!this.#enabled) return "disabled";
    this.#accepted.delete(ownerMatrixUserId);
    try {
      const response = await this.#send(ownerMatrixUserId, "GET", "client", "/account/whoami", undefined, {
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS)
      });
      const { user_id: userId, errcode } = ((await response.json().catch(() => undefined)) ?? {}) as {
        readonly user_id?: unknown;
        readonly errcode?: unknown;
      };
      if (response.ok && userId === ownerMatrixUserId) {
        this.#accepted.add(ownerMatrixUserId);
        this.#notified.delete(ownerMatrixUserId);
        return "enabled";
      }
      this.#logger?.warn(
        { ownerMatrixUserId, status: response.status, errcode },
        "Homeserver does not let the bridge act as this owner; double puppeting does not work for now"
      );
      // Without an errcode, the answer is not from the homeserver, but from a proxy in front of it.
      if (response.ok || ((response.status === 401 || response.status === 403) && errcode !== undefined)) {
        void this.#notifyRefused(ownerMatrixUserId, response.status);
      }
    } catch (error) {
      this.#logger?.warn({ ownerMatrixUserId, ...describeError(error) }, "Double-puppet check errored");
    }
    return "failed";
  }

  /**
   * Logs out the access tokens that versions up to v0.7.2 stored, so that their sessions disappear from the
   * accounts of the owners. A token that cannot be logged out now stays for the next start. Never throws.
   */
  public async removeStoredTokens(): Promise<void> {
    try {
      for (const { ownerMatrixUserId, value } of await this.#state.list(STORED_TOKEN_LOGIN_ID, STORED_TOKEN_KEY)) {
        try {
          const response = await this.#fetch(`${this.#homeserverUrl}/_matrix/client/v3/logout`, {
            method: "POST",
            headers: { Authorization: `Bearer ${value}` },
            signal: AbortSignal.timeout(CHECK_TIMEOUT_MS)
          });
          const errcode = response.ok ? undefined : await errcodeOf(response);
          if (response.ok || errcode === "M_UNKNOWN_TOKEN") {
            await this.#state.delete(ownerMatrixUserId, STORED_TOKEN_LOGIN_ID, STORED_TOKEN_KEY);
          } else {
            this.#logger?.warn(
              { ownerMatrixUserId, status: response.status, errcode },
              "Could not log out an old double-puppet token; trying again at the next start"
            );
          }
        } catch (error) {
          this.#logger?.warn(
            { ownerMatrixUserId, ...describeError(error) },
            "Could not log out an old double-puppet token; trying again at the next start"
          );
        }
      }
    } catch (error) {
      this.#logger?.warn(describeError(error), "Could not look for old double-puppet tokens");
    }
  }

  /** Advance the owner's read receipt on an event. Best-effort no-op on failure/disabled. */
  public async sendReadReceiptAsOwner(ownerMatrixUserId: string, roomId: string, eventId: string): Promise<void> {
    // Before the request: the homeserver can deliver the echo before it answers.
    const key = `${ownerMatrixUserId}|${eventId}`;
    const now = Date.now();
    this.#sentReadReceipts.delete(key);
    this.#sentReadReceipts.set(key, now);
    for (const [oldest, sentAt] of this.#sentReadReceipts) {
      if (now - sentAt < REMEMBER_READ_RECEIPTS_MS) break;
      this.#sentReadReceipts.delete(oldest);
    }
    await this.#request(
      ownerMatrixUserId,
      "POST",
      "client",
      `/rooms/${encodeURIComponent(roomId)}/receipt/m.read/${encodeURIComponent(eventId)}`,
      { kind: "json", value: {} }
    );
  }

  /** Tells the echo of {@link sendReadReceiptAsOwner} from a receipt that the owner's client sent (#114). */
  public isMirroredReadReceipt(ownerMatrixUserId: string, eventId: string): boolean {
    return this.#sentReadReceipts.has(`${ownerMatrixUserId}|${eventId}`);
  }

  /** Send an m.reaction annotation as the owner. Returns the event id, or undefined on failure/disabled. */
  public async sendReactionAsOwner(
    ownerMatrixUserId: string,
    roomId: string,
    targetEventId: string,
    emoji: string
  ): Promise<{ readonly matrixEventId: string } | undefined> {
    const result = await this.#request(
      ownerMatrixUserId,
      "PUT",
      "client",
      `/rooms/${encodeURIComponent(roomId)}/send/m.reaction/${randomUUID()}`,
      {
        kind: "json",
        value: {
          "m.relates_to": { rel_type: "m.annotation", event_id: targetEventId, key: emoji },
          ...markMirrored({ source: this.#botUserId, roomId })
        }
      }
    );
    return matrixEventIdOf(result);
  }

  /** Redact an event the owner sent (withdraw a mirrored reaction). Best-effort. */
  public async redactAsOwner(ownerMatrixUserId: string, roomId: string, eventId: string): Promise<void> {
    await this.#request(
      ownerMatrixUserId,
      "PUT",
      "client",
      `/rooms/${encodeURIComponent(roomId)}/redact/${encodeURIComponent(eventId)}/${randomUUID()}`,
      { kind: "json", value: markMirrored({ source: this.#botUserId, roomId }) }
    );
  }

  /** Join a room as the owner (portal/space auto-join). Returns true when the join succeeded. */
  public async joinRoomAsOwner(ownerMatrixUserId: string, roomId: string): Promise<boolean> {
    return (
      (await this.#request(ownerMatrixUserId, "POST", "client", `/join/${encodeURIComponent(roomId)}`, {
        kind: "json",
        value: {}
      })) !== undefined
    );
  }

  /**
   * Send an `m.room.message` (m.text) as the owner (double puppeting, WP8/#60). `inReplyToEventId`
   * threads it as a Matrix rich reply (mirrors {@link MatrixAppServiceRoomService.sendTextAsGhost}'s
   * content shape, minus the html fallback — the owner's own client renders the relation natively).
   * Returns the sent event id, or undefined on failure/disabled (single-puppet fallback).
   */
  public async sendMessageAsOwner(
    ownerMatrixUserId: string,
    roomId: string,
    options: { readonly threemaMessageId: string; readonly text: string; readonly inReplyToEventId?: string }
  ): Promise<{ readonly matrixEventId: string } | undefined> {
    const { threemaMessageId } = options;
    const content: Record<string, unknown> = {
      msgtype: "m.text",
      body: options.text,
      ...markMirrored({ source: this.#botUserId, roomId, threemaMessageId })
    };
    if (options.inReplyToEventId !== undefined) {
      content["m.relates_to"] = { "m.in_reply_to": { event_id: options.inReplyToEventId } };
    }
    const result = await this.#request(
      ownerMatrixUserId,
      "PUT",
      "client",
      `/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${transactionId(threemaMessageId)}`,
      { kind: "json", value: content }
    );
    return matrixEventIdOf(result);
  }

  /**
   * Upload media to the homeserver and send it as an `m.room.message` as the owner (double
   * puppeting, WP8/#60). Content shape mirrors
   * {@link MatrixAppServiceRoomService.uploadAndSendMediaAsGhost} (`MatrixAppServiceRuntime.ts`) —
   * duplicated rather than shared to keep this service free of Matrix-intent/ghost knowledge (it
   * only ever calls the plain client API as the owner). Returns the sent event id, or
   * undefined on failure/disabled.
   */
  public async sendMediaAsOwner(
    ownerMatrixUserId: string,
    roomId: string,
    media: BackfillMessageMedia,
    threemaMessageId: string
  ): Promise<{ readonly matrixEventId: string } | undefined> {
    const filename = media.fileName ?? `threema-media.${media.mimeType.split("/")[1] ?? "bin"}`;
    const uploaded = await this.#request(
      ownerMatrixUserId,
      "POST",
      "media",
      `/upload?filename=${encodeURIComponent(filename)}`,
      { kind: "bytes", bytes: media.bytes, contentType: media.mimeType }
    );
    const contentUri = (uploaded as { readonly content_uri?: string } | undefined)?.content_uri;
    if (typeof contentUri !== "string") return undefined;

    const msgtype = mediaMsgtype(media.type, media.mimeType);
    // Matrix spec 1.10: if caption is present, body = caption and filename = actual file name.
    const body = media.caption ?? media.fileName ?? contentUri;
    const content: Record<string, unknown> = {
      msgtype,
      body,
      url: contentUri,
      info: { mimetype: media.mimeType, size: media.bytes.length },
      ...markMirrored({ source: this.#botUserId, roomId, threemaMessageId })
    };
    if (media.caption !== undefined && media.fileName !== undefined) {
      content["filename"] = media.fileName;
    }
    const result = await this.#request(
      ownerMatrixUserId,
      "PUT",
      "client",
      `/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${transactionId(threemaMessageId)}`,
      { kind: "json", value: content }
    );
    return matrixEventIdOf(result);
  }

  /**
   * Request as the owner against `/_matrix/{client,media}/v3`. Returns the response JSON, or undefined on
   * any failure (single-puppet fallback).
   */
  async #request(
    ownerMatrixUserId: string,
    method: string,
    apiBase: "client" | "media",
    path: string,
    body: RequestBody
  ): Promise<unknown> {
    if (!this.#enabled) return undefined;
    if (!this.#accepted.has(ownerMatrixUserId) && (await this.stateFor(ownerMatrixUserId)) !== "enabled") {
      return undefined;
    }
    try {
      const response = await this.#send(ownerMatrixUserId, method, apiBase, path, body);
      if (!response.ok) {
        // Status + errcode only — never echo headers or bodies (they could carry a token).
        this.#logger?.warn(
          { ownerMatrixUserId, status: response.status, errcode: await errcodeOf(response) },
          "Matrix request as the owner failed; skipping owner attribution"
        );
        // Only this room, or the owner altogether?
        if (response.status === 401 || response.status === 403) await this.stateFor(ownerMatrixUserId);
        return undefined;
      }
      return await response.json().catch(() => ({}));
    } catch (error) {
      this.#logger?.warn(
        { ownerMatrixUserId, ...describeError(error) },
        "Matrix request as the owner errored; skipping owner attribution"
      );
      return undefined;
    }
  }

  /** The only place that acts as an owner: the as_token can act as anybody, `user_id` decides as whom. */
  #send(
    ownerMatrixUserId: string,
    method: string,
    apiBase: "client" | "media",
    path: string,
    body?: RequestBody,
    options: { readonly signal?: AbortSignal } = {}
  ): Promise<FetchResponseLike> {
    const url = new URL(`${this.#homeserverUrl}/_matrix/${apiBase}/v3${path}`);
    url.searchParams.set("user_id", ownerMatrixUserId);
    const contentType = body?.kind === "bytes" ? body.contentType : "application/json";
    return this.#fetch(url.href, {
      method,
      headers: {
        Authorization: `Bearer ${this.#asToken}`,
        ...(body !== undefined && { "Content-Type": contentType })
      },
      ...(body !== undefined && { body: body.kind === "bytes" ? body.bytes : JSON.stringify(body.value) }),
      ...options
    });
  }

  async #notifyRefused(ownerMatrixUserId: string, status: number): Promise<void> {
    if (this.#notified.has(ownerMatrixUserId)) return;
    this.#notified.add(ownerMatrixUserId);
    try {
      await this.#notifyOwner?.(ownerMatrixUserId, refusedNotice(status));
    } catch (error) {
      this.#logger?.warn(
        { ownerMatrixUserId, errMessage: error instanceof Error ? error.message : String(error) },
        "Could not tell the owner that double puppeting does not work"
      );
    }
  }
}

/** Never the message: it can quote the Authorization header or the response. */
function describeError(error: unknown): { readonly errName: string; readonly errCode: unknown } {
  const { name, cause } = error instanceof Error ? error : new Error();
  return { errName: name, errCode: ((cause ?? {}) as { readonly code?: unknown }).code };
}

/** The same for every attempt, so that the homeserver creates only one event per Threema message. */
function transactionId(threemaMessageId: string): string {
  return `threema-${encodeURIComponent(threemaMessageId)}`;
}

async function errcodeOf(response: FetchResponseLike): Promise<string | undefined> {
  try {
    const body = (await response.json()) as { readonly errcode?: string };
    return typeof body.errcode === "string" ? body.errcode : undefined;
  } catch {
    return undefined;
  }
}

function matrixEventIdOf(result: unknown): { readonly matrixEventId: string } | undefined {
  const eventId = (result as { readonly event_id?: string } | undefined)?.event_id;
  return typeof eventId === "string" ? { matrixEventId: eventId } : undefined;
}

/**
 * Duplicated from `MatrixAppServiceRuntime.ts`'s `mediaMsgtype` (~10 lines, ponytail: not worth a
 * shared module for this) — keeps DoublePuppetService free of any Matrix-intent/ghost dependency.
 */
function mediaMsgtype(type: string, mimeType?: string): string {
  if (mimeType?.startsWith("image/")) return "m.image";
  if (mimeType?.startsWith("video/")) return "m.video";
  if (mimeType?.startsWith("audio/")) return "m.audio";
  switch (type) {
    case "image":
      return "m.image";
    case "video":
      return "m.video";
    case "audio":
      return "m.audio";
    default:
      return "m.file";
  }
}
