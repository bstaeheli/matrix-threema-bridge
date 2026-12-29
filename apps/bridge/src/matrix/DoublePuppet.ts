import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { BridgeStateStore } from "../storage/bridge-state.js";
import type { BackfillMessageMedia } from "../threema/ThreemaBridgeClient.js";

/** Matches the vendor's APPSERVICE_LOGIN_TYPE (threema-desktop encryption.ts). */
const APPSERVICE_LOGIN_TYPE = "m.login.application_service";

/** bridge_state key holding an owner's minted double-puppet access token. */
const TOKEN_STATE_KEY = "double_puppet_access_token";
/**
 * bridge_state login_id sentinel: the token is per-Matrix-user, not per-login (loginId is a
 * pure hash of the owner today anyway), so loginId is deliberately absent from this API.
 */
const TOKEN_LOGIN_ID = "-";

const LOGIN_TIMEOUT_MS = 10_000;
/** After a temporary login failure, no new attempt for this time. */
const LOGIN_RETRY_MS = 60_000;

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

export type DoublePuppetState = "disabled" | "enabled" | "login-failed";

const LOGIN_REFUSED_NOTICE =
  "⚠️ Double puppeting does not work: the homeserver refuses to log the bridge in as you. Messages, " +
  "reactions and read receipts from your own phone will not appear in Matrix. Everything else works.\n" +
  "Likely cause: the double-puppet AppService registration is missing on the homeserver, or its as_token " +
  "differs from the one in the bridge configuration. Please tell the administrator of the bridge. The " +
  "login is tried again at the next start of the bridge.";

/** An echo normally arrives within moments, but a request can wait, and a homeserver can be busy. */
const REMEMBER_READ_RECEIPTS_MS = 60 * 60 * 1000;

/**
 * Appservice double puppeting (#26): mints a real per-owner Matrix access token via
 * `POST /login` with `m.login.application_service` (authorized by a dedicated double-puppet
 * appservice's as_token) and issues owner-attributed client API calls with it. Everything is
 * best-effort: any failure degrades to single-puppet behavior (callers no-op on undefined).
 *
 * Token lifecycle: mint on demand at the first owner-attributed action → persist in
 * `bridge_state` → on 401 delete + re-mint once + retry once → if the mint is refused, tell the
 * owner once and stay degraded in-process (retried on next start); after any other mint failure,
 * retry on the first action after LOGIN_RETRY_MS. Tokens are never logged; error logs of the mint
 * carry HTTP status, Matrix errcode and error name only.
 */
export class DoublePuppetService {
  readonly #enabled: boolean;
  readonly #botUserId: string;
  readonly #asToken: string | undefined;
  readonly #homeserverUrl: string;
  readonly #state: BridgeStateStore;
  readonly #logger: Logger | undefined;
  readonly #fetch: FetchLike;
  /** Earliest time of the next login per owner after a failure: single-puppet fallback until then. */
  readonly #nextLoginAt = new Map<string, number>();
  /** Running logins per owner, shared by concurrent actions. */
  readonly #logins = new Map<string, Promise<string | undefined>>();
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

  /** The real state for this owner. Logs in if that has not happened yet. */
  public async stateFor(ownerMatrixUserId: string): Promise<DoublePuppetState> {
    if (!this.#enabled) return "disabled";
    return (await this.#ownerToken(ownerMatrixUserId)) === undefined ? "login-failed" : "enabled";
  }

  /**
   * Boot-time check (mirrors the vendor's supportsLoginFlow): warn when the homeserver does not
   * advertise `m.login.application_service` — the usual cause is a missing/mis-registered
   * matrix-appservice-double-puppet registration.
   */
  public async checkLoginFlow(): Promise<void> {
    if (!this.#enabled) return;
    try {
      const response = await this.#fetch(`${this.#homeserverUrl}/_matrix/client/v3/login`);
      const body = (await response.json()) as { readonly flows?: readonly { readonly type?: string }[] };
      if (body.flows?.some((flow) => flow.type === APPSERVICE_LOGIN_TYPE) !== true) {
        this.#logger?.warn(
          "Homeserver does not advertise the m.login.application_service login flow — double puppeting " +
            "will degrade to single-puppet. Is the double-puppet appservice registration installed?"
        );
      }
    } catch (error) {
      this.#logger?.warn(
        { errMessage: error instanceof Error ? error.message : String(error) },
        "Could not verify the double-puppet login flow at boot"
      );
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
   * only ever calls the plain client API with the owner's token). Returns the sent event id, or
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
   * Owner-token request against `/_matrix/{client,media}/v3`. Resolves the owner's token (stored or
   * freshly minted); on 401 drops the stored token, re-mints once and retries once. Returns the
   * response JSON, or undefined on any failure (single-puppet fallback).
   */
  async #request(
    ownerMatrixUserId: string,
    method: string,
    apiBase: "client" | "media",
    path: string,
    body: RequestBody
  ): Promise<unknown> {
    if (!this.#enabled) return undefined;
    let token = await this.#ownerToken(ownerMatrixUserId);
    if (token === undefined) return undefined;
    try {
      let response = await this.#send(method, apiBase, path, token, body);
      if (response.status === 401) {
        // Stored token invalidated (M_UNKNOWN_TOKEN) — drop, re-mint once, retry once.
        await this.#state.delete(ownerMatrixUserId, TOKEN_LOGIN_ID, TOKEN_STATE_KEY);
        token = await this.#mintAndPersist(ownerMatrixUserId);
        if (token === undefined) return undefined;
        response = await this.#send(method, apiBase, path, token, body);
      }
      if (!response.ok) {
        // Status + errcode only — never echo headers or bodies (they could carry a token).
        this.#logger?.warn(
          { ownerMatrixUserId, status: response.status, errcode: await errcodeOf(response) },
          "Owner-token Matrix request failed; skipping owner attribution"
        );
        return undefined;
      }
      return await response.json().catch(() => ({}));
    } catch (error) {
      this.#logger?.warn(
        { ownerMatrixUserId, errMessage: error instanceof Error ? error.message : String(error) },
        "Owner-token Matrix request errored; skipping owner attribution"
      );
      return undefined;
    }
  }

  #send(
    method: string,
    apiBase: "client" | "media",
    path: string,
    token: string,
    body: RequestBody
  ): Promise<FetchResponseLike> {
    const url = `${this.#homeserverUrl}/_matrix/${apiBase}/v3${path}`;
    if (body.kind === "bytes") {
      return this.#fetch(url, {
        method,
        headers: { "Content-Type": body.contentType, Authorization: `Bearer ${token}` },
        body: body.bytes
      });
    }
    return this.#fetch(url, {
      method,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body.value)
    });
  }

  async #ownerToken(ownerMatrixUserId: string): Promise<string | undefined> {
    const stored = await this.#state.get(ownerMatrixUserId, TOKEN_LOGIN_ID, TOKEN_STATE_KEY);
    return stored ?? (await this.#mintAndPersist(ownerMatrixUserId));
  }

  #mintAndPersist(ownerMatrixUserId: string): Promise<string | undefined> {
    let login = this.#logins.get(ownerMatrixUserId);
    if (login === undefined) {
      login = this.#login(ownerMatrixUserId).finally(() => this.#logins.delete(ownerMatrixUserId));
      this.#logins.set(ownerMatrixUserId, login);
    }
    return login;
  }

  async #login(ownerMatrixUserId: string): Promise<string | undefined> {
    if (Date.now() < (this.#nextLoginAt.get(ownerMatrixUserId) ?? 0)) return undefined;
    const result = await this.#mintToken(ownerMatrixUserId);
    if (result === "refused") {
      this.#nextLoginAt.set(ownerMatrixUserId, Infinity);
      this.#logger?.warn(
        { ownerMatrixUserId },
        "Double-puppet token mint failed — falling back to single-puppet for this owner (retried on next start)"
      );
      void this.#notifyLoginRefused(ownerMatrixUserId);
      return undefined;
    }
    if (result === undefined) {
      this.#nextLoginAt.set(ownerMatrixUserId, Date.now() + LOGIN_RETRY_MS);
      return undefined;
    }
    await this.#state.set(ownerMatrixUserId, TOKEN_LOGIN_ID, TOKEN_STATE_KEY, result.token);
    return result.token;
  }

  async #notifyLoginRefused(ownerMatrixUserId: string): Promise<void> {
    try {
      await this.#notifyOwner?.(ownerMatrixUserId, LOGIN_REFUSED_NOTICE);
    } catch (error) {
      this.#logger?.warn(
        { ownerMatrixUserId, errMessage: error instanceof Error ? error.message : String(error) },
        "Could not tell the owner that the double-puppet login was refused"
      );
    }
  }

  /**
   * `POST /login` with the double-puppet appservice's as_token. "refused" if the homeserver does not
   * accept the as_token for this owner; undefined for every other failure, which can be temporary.
   */
  async #mintToken(ownerMatrixUserId: string): Promise<{ readonly token: string } | "refused" | undefined> {
    if (this.#asToken === undefined) return undefined;
    try {
      const response = await this.#fetch(`${this.#homeserverUrl}/_matrix/client/v3/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.#asToken}` },
        body: JSON.stringify({
          type: APPSERVICE_LOGIN_TYPE,
          identifier: { type: "m.id.user", user: ownerMatrixUserId }
        }),
        signal: AbortSignal.timeout(LOGIN_TIMEOUT_MS)
      });
      if (!response.ok) {
        const errcode = await errcodeOf(response);
        this.#logger?.warn(
          { ownerMatrixUserId, status: response.status, errcode },
          "Double-puppet login request rejected"
        );
        const refused =
          (response.status === 401 || response.status === 403) &&
          (errcode === "M_FORBIDDEN" || errcode === "M_UNKNOWN_TOKEN");
        return refused ? "refused" : undefined;
      }
      const body = (await response.json()) as { readonly access_token?: string };
      return typeof body.access_token === "string" ? { token: body.access_token } : undefined;
    } catch (error) {
      // Never the message: it can quote the Authorization header or the response.
      const { name, cause } = error instanceof Error ? error : new Error();
      const { code } = (cause ?? {}) as { readonly code?: unknown };
      this.#logger?.warn({ ownerMatrixUserId, errName: name, errCode: code }, "Double-puppet login request errored");
      return undefined;
    }
  }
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
