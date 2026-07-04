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
  }
) => Promise<FetchResponseLike>;

/** Request body variant for `#request`/`#send`: JSON client-API calls vs. raw-bytes media uploads. */
type RequestBody =
  | { readonly kind: "json"; readonly value: Record<string, unknown> }
  | { readonly kind: "bytes"; readonly bytes: Buffer; readonly contentType: string };

export interface DoublePuppetServiceOptions {
  readonly enabled: boolean;
  /** The double-puppet appservice's as_token (NOT the bridge's own AS token). Required when enabled. */
  readonly asToken?: string;
  /** Homeserver client API base URL, e.g. http://localhost:8008. */
  readonly homeserverUrl: string;
  readonly state: BridgeStateStore;
  readonly logger?: Logger;
  /** Injectable for tests; defaults to global fetch. */
  readonly fetchImpl?: FetchLike;
}

/**
 * Appservice double puppeting (#26): mints a real per-owner Matrix access token via
 * `POST /login` with `m.login.application_service` (authorized by a dedicated double-puppet
 * appservice's as_token) and issues owner-attributed client API calls with it. Everything is
 * best-effort: any failure degrades to single-puppet behavior (callers no-op on undefined).
 *
 * Token lifecycle: mint on demand at the first owner-attributed action → persist in
 * `bridge_state` → on 401 delete + re-mint once + retry once → on mint failure warn once per
 * owner and stay degraded in-process (retried on next start). Tokens are never logged; error
 * logs carry HTTP status + Matrix errcode only.
 */
export class DoublePuppetService {
  readonly #enabled: boolean;
  readonly #asToken: string | undefined;
  readonly #homeserverUrl: string;
  readonly #state: BridgeStateStore;
  readonly #logger: Logger | undefined;
  readonly #fetch: FetchLike;
  /** Owners whose token mint failed — warned once, single-puppet fallback until next start. */
  readonly #degraded = new Set<string>();

  public constructor(options: DoublePuppetServiceOptions) {
    this.#enabled = options.enabled;
    this.#asToken = options.asToken;
    this.#homeserverUrl = options.homeserverUrl.replace(/\/+$/, "");
    this.#state = options.state;
    this.#logger = options.logger;
    this.#fetch = options.fetchImpl ?? (fetch as unknown as FetchLike);
  }

  public isEnabled(): boolean {
    return this.#enabled;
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
    await this.#request(
      ownerMatrixUserId,
      "POST",
      "client",
      `/rooms/${encodeURIComponent(roomId)}/receipt/m.read/${encodeURIComponent(eventId)}`,
      { kind: "json", value: {} }
    );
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
      { kind: "json", value: { "m.relates_to": { rel_type: "m.annotation", event_id: targetEventId, key: emoji } } }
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
      { kind: "json", value: {} }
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
    options: { readonly text: string; readonly inReplyToEventId?: string }
  ): Promise<{ readonly matrixEventId: string } | undefined> {
    const content: Record<string, unknown> = { msgtype: "m.text", body: options.text };
    if (options.inReplyToEventId !== undefined) {
      content["m.relates_to"] = { "m.in_reply_to": { event_id: options.inReplyToEventId } };
    }
    const result = await this.#request(
      ownerMatrixUserId,
      "PUT",
      "client",
      `/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${randomUUID()}`,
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
    media: BackfillMessageMedia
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
      info: { mimetype: media.mimeType, size: media.bytes.length }
    };
    if (media.caption !== undefined && media.fileName !== undefined) {
      content["filename"] = media.fileName;
    }
    const result = await this.#request(
      ownerMatrixUserId,
      "PUT",
      "client",
      `/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${randomUUID()}`,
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
    if (this.#degraded.has(ownerMatrixUserId)) return undefined;
    const stored = await this.#state.get(ownerMatrixUserId, TOKEN_LOGIN_ID, TOKEN_STATE_KEY);
    if (stored !== undefined) return stored;
    return await this.#mintAndPersist(ownerMatrixUserId);
  }

  async #mintAndPersist(ownerMatrixUserId: string): Promise<string | undefined> {
    const token = await this.#mintToken(ownerMatrixUserId);
    if (token === undefined) {
      if (!this.#degraded.has(ownerMatrixUserId)) {
        this.#degraded.add(ownerMatrixUserId);
        this.#logger?.warn(
          { ownerMatrixUserId },
          "Double-puppet token mint failed — falling back to single-puppet for this owner (retried on next start)"
        );
      }
      return undefined;
    }
    this.#degraded.delete(ownerMatrixUserId);
    await this.#state.set(ownerMatrixUserId, TOKEN_LOGIN_ID, TOKEN_STATE_KEY, token);
    return token;
  }

  /** `POST /login` with the double-puppet appservice's as_token. Returns the minted access token. */
  async #mintToken(ownerMatrixUserId: string): Promise<string | undefined> {
    if (this.#asToken === undefined) return undefined;
    try {
      const response = await this.#fetch(`${this.#homeserverUrl}/_matrix/client/v3/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.#asToken}` },
        body: JSON.stringify({
          type: APPSERVICE_LOGIN_TYPE,
          identifier: { type: "m.id.user", user: ownerMatrixUserId }
        })
      });
      if (!response.ok) {
        this.#logger?.warn(
          { ownerMatrixUserId, status: response.status, errcode: await errcodeOf(response) },
          "Double-puppet login request rejected"
        );
        return undefined;
      }
      const body = (await response.json()) as { readonly access_token?: string };
      return typeof body.access_token === "string" ? body.access_token : undefined;
    } catch (error) {
      this.#logger?.warn(
        { ownerMatrixUserId, errMessage: error instanceof Error ? error.message : String(error) },
        "Double-puppet login request errored"
      );
      return undefined;
    }
  }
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
