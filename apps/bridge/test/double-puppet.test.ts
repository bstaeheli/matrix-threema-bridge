import assert from "node:assert/strict";
import { test } from "node:test";
import type { Logger } from "pino";
import { DoublePuppetService, type FetchLike, type FetchResponseLike } from "../src/matrix/DoublePuppet.js";
import { InMemoryBridgeStateStore } from "../src/storage/bridge-state.js";

const OWNER = "@alice:localhost";
const HOMESERVER = "http://localhost:8008";
const AS_TOKEN = "dp-as-token-secret";

function jsonResponse(status: number, body: unknown): FetchResponseLike {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body)
  };
}

interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly authorization: string | undefined;
  readonly contentType: string | undefined;
  /** Parsed JSON for `application/json` bodies; raw byte length for media-upload (Buffer) bodies. */
  readonly body: unknown;
}

/** Fake fetch that answers /login mints and owner requests from a scripted queue per URL kind. */
function createFakeFetch(handler: (request: RecordedRequest) => FetchResponseLike): {
  fetchImpl: FetchLike;
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  const fetchImpl: FetchLike = (url, init) => {
    const request: RecordedRequest = {
      url,
      method: init?.method ?? "GET",
      authorization: init?.headers?.["Authorization"],
      contentType: init?.headers?.["Content-Type"],
      body:
        init?.body === undefined
          ? undefined
          : typeof init.body === "string"
            ? JSON.parse(init.body)
            : { byteLength: init.body.length }
    };
    requests.push(request);
    return Promise.resolve(handler(request));
  };
  return { fetchImpl, requests };
}

function createRecordingLogger(): { logger: Logger; warnings: unknown[][] } {
  const warnings: unknown[][] = [];
  const logger = {
    warn: (...args: unknown[]) => {
      warnings.push(args);
    },
    info: () => {},
    error: () => {},
    debug: () => {}
  } as unknown as Logger;
  return { logger, warnings };
}

function createService(options: {
  readonly handler: (request: RecordedRequest) => FetchResponseLike;
  readonly enabled?: boolean;
  readonly state?: InMemoryBridgeStateStore;
  readonly logger?: Logger;
}) {
  const state = options.state ?? new InMemoryBridgeStateStore();
  const { fetchImpl, requests } = createFakeFetch(options.handler);
  const service = new DoublePuppetService({
    enabled: options.enabled ?? true,
    asToken: AS_TOKEN,
    homeserverUrl: HOMESERVER,
    state,
    logger: options.logger,
    fetchImpl
  });
  return { service, requests, state };
}

const loginUrl = `${HOMESERVER}/_matrix/client/v3/login`;

void test("mints a token once, persists it, and reuses it for subsequent owner requests", async () => {
  const { service, requests, state } = createService({
    handler: (request) => {
      if (request.url === loginUrl) return jsonResponse(200, { access_token: "owner-token-1" });
      return jsonResponse(200, { event_id: "$reaction1" });
    }
  });

  const first = await service.sendReactionAsOwner(OWNER, "!room:localhost", "$target", "👍");
  const second = await service.sendReactionAsOwner(OWNER, "!room:localhost", "$target", "❤");

  assert.deepEqual(first, { matrixEventId: "$reaction1" });
  assert.deepEqual(second, { matrixEventId: "$reaction1" });
  const loginCalls = requests.filter((r) => r.url === loginUrl);
  assert.equal(loginCalls.length, 1);
  assert.equal(loginCalls[0]?.authorization, `Bearer ${AS_TOKEN}`);
  assert.deepEqual(loginCalls[0]?.body, {
    type: "m.login.application_service",
    identifier: { type: "m.id.user", user: OWNER }
  });
  const ownerCalls = requests.filter((r) => r.url !== loginUrl);
  assert.equal(ownerCalls.length, 2);
  for (const call of ownerCalls) {
    assert.equal(call.authorization, "Bearer owner-token-1");
  }
  assert.equal(await state.get(OWNER, "-", "double_puppet_access_token"), "owner-token-1");
});

void test("drops a stale token on 401, re-mints once, and retries the request", async () => {
  const state = new InMemoryBridgeStateStore();
  await state.set(OWNER, "-", "double_puppet_access_token", "stale-token");

  const { service, requests } = createService({
    state,
    handler: (request) => {
      if (request.url === loginUrl) return jsonResponse(200, { access_token: "fresh-token" });
      if (request.authorization === "Bearer stale-token") {
        return jsonResponse(401, { errcode: "M_UNKNOWN_TOKEN" });
      }
      return jsonResponse(200, { event_id: "$retried" });
    }
  });

  const sent = await service.sendReactionAsOwner(OWNER, "!room:localhost", "$target", "👍");

  assert.deepEqual(sent, { matrixEventId: "$retried" });
  assert.equal(requests.filter((r) => r.url === loginUrl).length, 1);
  assert.equal(await state.get(OWNER, "-", "double_puppet_access_token"), "fresh-token");
});

void test("mint failure degrades to single-puppet without throwing and warns once per owner", async () => {
  const { logger, warnings } = createRecordingLogger();
  const { service, requests } = createService({
    logger,
    handler: (request) => {
      if (request.url === loginUrl) return jsonResponse(500, { errcode: "M_UNKNOWN" });
      throw new Error("owner request must not be attempted without a token");
    }
  });

  assert.equal(await service.sendReactionAsOwner(OWNER, "!room:localhost", "$target", "👍"), undefined);
  assert.equal(await service.joinRoomAsOwner(OWNER, "!room:localhost"), false);
  await service.sendReadReceiptAsOwner(OWNER, "!room:localhost", "$event");

  // Degraded in-process: only the first action attempted a mint.
  assert.equal(requests.filter((r) => r.url === loginUrl).length, 1);
  const degradedWarnings = warnings.filter((args) => JSON.stringify(args).includes("falling back to single-puppet"));
  assert.equal(degradedWarnings.length, 1);
});

void test("disabled service performs zero fetches", async () => {
  const { service, requests } = createService({
    enabled: false,
    handler: () => jsonResponse(200, {})
  });

  assert.equal(service.isEnabled(), false);
  assert.equal(await service.sendReactionAsOwner(OWNER, "!room:localhost", "$target", "👍"), undefined);
  assert.equal(await service.joinRoomAsOwner(OWNER, "!room:localhost"), false);
  await service.sendReadReceiptAsOwner(OWNER, "!room:localhost", "$event");
  await service.redactAsOwner(OWNER, "!room:localhost", "$event");
  await service.checkLoginFlow();

  assert.equal(requests.length, 0);
});

void test("tokens never appear in log output", async () => {
  const { logger, warnings } = createRecordingLogger();
  const { service } = createService({
    logger,
    handler: (request) => {
      if (request.url === loginUrl) return jsonResponse(200, { access_token: "minted-token-secret" });
      return jsonResponse(403, { errcode: "M_FORBIDDEN", error: "forbidden" });
    }
  });

  assert.equal(await service.sendReactionAsOwner(OWNER, "!room:localhost", "$target", "👍"), undefined);

  assert.ok(warnings.length >= 1, "the failed owner request should be logged");
  const serialized = JSON.stringify(warnings);
  assert.ok(!serialized.includes("minted-token-secret"), "minted token must not be logged");
  assert.ok(!serialized.includes(AS_TOKEN), "double-puppet as_token must not be logged");
  assert.ok(serialized.includes("M_FORBIDDEN"), "errcode should be logged for diagnostics");
});

void test("checkLoginFlow warns when the appservice login flow is missing", async () => {
  const { logger, warnings } = createRecordingLogger();
  const { service } = createService({
    logger,
    handler: () => jsonResponse(200, { flows: [{ type: "m.login.password" }] })
  });

  await service.checkLoginFlow();

  assert.equal(warnings.length, 1);
  assert.match(JSON.stringify(warnings), /m\.login\.application_service/);
});

// --- Own-message mirroring (double puppeting, WP8/#60) ---

void test("sendMessageAsOwner sends m.text as the owner and returns the event id", async () => {
  const { service, requests } = createService({
    handler: (request) => {
      if (request.url === loginUrl) return jsonResponse(200, { access_token: "owner-token-1" });
      return jsonResponse(200, { event_id: "$own-msg-1" });
    }
  });

  const sent = await service.sendMessageAsOwner(OWNER, "!room:localhost", { text: "hi from my phone" });

  assert.deepEqual(sent, { matrixEventId: "$own-msg-1" });
  const sendCall = requests.find((r) => r.url !== loginUrl);
  assert.match(sendCall!.url, /\/_matrix\/client\/v3\/rooms\/!room%3Alocalhost\/send\/m\.room\.message\//);
  assert.equal(sendCall!.method, "PUT");
  assert.equal(sendCall!.authorization, "Bearer owner-token-1");
  assert.deepEqual(sendCall!.body, { msgtype: "m.text", body: "hi from my phone" });
});

void test("sendMessageAsOwner with a quote threads an m.in_reply_to relation", async () => {
  const { service, requests } = createService({
    handler: (request) => {
      if (request.url === loginUrl) return jsonResponse(200, { access_token: "owner-token-1" });
      return jsonResponse(200, { event_id: "$own-reply-1" });
    }
  });

  const sent = await service.sendMessageAsOwner(OWNER, "!room:localhost", {
    text: "replying",
    inReplyToEventId: "$orig-1"
  });

  assert.deepEqual(sent, { matrixEventId: "$own-reply-1" });
  const sendCall = requests.find((r) => r.url !== loginUrl);
  assert.deepEqual(sendCall!.body, {
    msgtype: "m.text",
    body: "replying",
    "m.relates_to": { "m.in_reply_to": { event_id: "$orig-1" } }
  });
});

void test("sendMessageAsOwner returns undefined when disabled, without any fetch", async () => {
  const { service, requests } = createService({ enabled: false, handler: () => jsonResponse(200, {}) });

  assert.equal(await service.sendMessageAsOwner(OWNER, "!room:localhost", { text: "hi" }), undefined);
  assert.equal(requests.length, 0);
});

void test("sendMediaAsOwner uploads then sends an m.image message as the owner", async () => {
  const { service, requests } = createService({
    handler: (request) => {
      if (request.url === loginUrl) return jsonResponse(200, { access_token: "owner-token-1" });
      if (request.url.includes("/_matrix/media/v3/upload")) {
        return jsonResponse(200, { content_uri: "mxc://localhost/abc123" });
      }
      return jsonResponse(200, { event_id: "$own-media-1" });
    }
  });

  const sent = await service.sendMediaAsOwner(OWNER, "!room:localhost", {
    type: "image",
    mimeType: "image/jpeg",
    fileName: "photo.jpg",
    bytes: Buffer.from("fake-jpeg-bytes")
  });

  assert.deepEqual(sent, { matrixEventId: "$own-media-1" });
  const uploadCall = requests.find((r) => r.url.includes("/upload"));
  assert.equal(uploadCall!.method, "POST");
  assert.equal(uploadCall!.contentType, "image/jpeg");
  assert.equal(uploadCall!.authorization, "Bearer owner-token-1");
  assert.match(uploadCall!.url, /filename=photo\.jpg/);
  assert.deepEqual(uploadCall!.body, { byteLength: Buffer.from("fake-jpeg-bytes").length });

  // No caption given, so "filename" is omitted (Matrix spec 1.10: body already IS the filename).
  const sendCall = requests.find((r) => r.url.includes("/send/m.room.message/"));
  assert.deepEqual(sendCall!.body, {
    msgtype: "m.image",
    body: "photo.jpg",
    url: "mxc://localhost/abc123",
    info: { mimetype: "image/jpeg", size: Buffer.from("fake-jpeg-bytes").length }
  });
});

void test("sendMediaAsOwner uses the caption as body when a caption is present", async () => {
  const { service, requests } = createService({
    handler: (request) => {
      if (request.url === loginUrl) return jsonResponse(200, { access_token: "owner-token-1" });
      if (request.url.includes("/upload")) return jsonResponse(200, { content_uri: "mxc://localhost/xyz" });
      return jsonResponse(200, { event_id: "$own-media-2" });
    }
  });

  await service.sendMediaAsOwner(OWNER, "!room:localhost", {
    type: "file",
    mimeType: "application/pdf",
    fileName: "doc.pdf",
    caption: "check this out",
    bytes: Buffer.from("pdf-bytes")
  });

  const sendCall = requests.find((r) => r.url.includes("/send/m.room.message/"));
  const body = sendCall!.body as { body: string; msgtype: string; filename: string };
  assert.equal(body.body, "check this out");
  assert.equal(body.msgtype, "m.file");
  assert.equal(body.filename, "doc.pdf");
});

void test("sendMediaAsOwner returns undefined when the upload fails, without attempting the send", async () => {
  const { service } = createService({
    handler: (request) => {
      if (request.url === loginUrl) return jsonResponse(200, { access_token: "owner-token-1" });
      if (request.url.includes("/upload")) return jsonResponse(500, { errcode: "M_UNKNOWN" });
      throw new Error("send must not be attempted after a failed upload");
    }
  });

  const sent = await service.sendMediaAsOwner(OWNER, "!room:localhost", {
    type: "image",
    mimeType: "image/png",
    bytes: Buffer.from("bytes")
  });

  assert.equal(sent, undefined);
});

void test("sendMediaAsOwner returns undefined when disabled, without any fetch", async () => {
  const { service, requests } = createService({ enabled: false, handler: () => jsonResponse(200, {}) });

  assert.equal(
    await service.sendMediaAsOwner(OWNER, "!room:localhost", {
      type: "image",
      mimeType: "image/png",
      bytes: Buffer.from("bytes")
    }),
    undefined
  );
  assert.equal(requests.length, 0);
});
