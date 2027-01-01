import assert from "node:assert/strict";
import { test } from "node:test";
import type { Logger } from "pino";
import { HomeserverRefusedError, HomeserverUnavailableError, wasRefused } from "../src/matrix/homeserverErrors.js";
import { DoublePuppetService, type FetchLike, type FetchResponseLike } from "../src/matrix/DoublePuppet.js";
import { ThreemaIncomingTextRouter, type MatrixRoomService } from "../src/matrix/ThreemaIncomingTextRouter.js";
import { InMemoryBridgeStateStore } from "../src/storage/bridge-state.js";
import { InMemoryBridgeEventStore } from "../src/storage/events.js";
import { InMemoryPortalStore } from "../src/storage/portals.js";
import { InMemoryReactionStore } from "../src/storage/reactions.js";
import { InMemoryRemoteUserStore } from "../src/storage/remote-users.js";
import type { BackfillMessageMedia } from "../src/threema/ThreemaBridgeClient.js";

const OWNER = "@alice:localhost";
const BOT = "@threemabot:localhost";
const mirrored = (threemaMessageId?: string) => ({
  "io.github.bstaeheli.matrix_threema_bridge.mirrored": {
    source: BOT,
    room_id: "!room:localhost",
    ...(threemaMessageId !== undefined && { threema_message_id: threemaMessageId })
  }
});
/** The send ID is random. */
function withoutSendId(body: unknown): unknown {
  const copy = structuredClone(body) as Record<string, Record<string, unknown>>;
  const marker = copy["io.github.bstaeheli.matrix_threema_bridge.mirrored"]!;
  assert.equal(typeof marker["send_id"], "string");
  delete marker["send_id"];
  return copy;
}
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
  readonly signal?: AbortSignal;
}

type Handler = (request: RecordedRequest) => FetchResponseLike | Promise<FetchResponseLike>;

const isWhoami = ({ url }: Pick<RecordedRequest, "url">) => new URL(url).pathname.endsWith("/account/whoami");
const acceptedWhoami: Handler = ({ url }) => jsonResponse(200, { user_id: new URL(url).searchParams.get("user_id") });

/** Fake fetch that records the requests and answers them with `handler`. */
function createFakeFetch(handler: Handler): {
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
            : { byteLength: init.body.length },
      signal: init?.signal
    };
    requests.push(request);
    return Promise.resolve().then(() => handler(request));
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
  /** Answers everything but the check whether the homeserver accepts the owner. */
  readonly handler: Handler;
  readonly whoami?: Handler;
  readonly enabled?: boolean;
  readonly state?: InMemoryBridgeStateStore;
  readonly logger?: Logger;
  readonly notifyOwner?: (ownerMatrixUserId: string, body: string) => Promise<void>;
  readonly isFirstInvitation?: (ownerMatrixUserId: string, roomId: string) => Promise<boolean>;
}) {
  const state = options.state ?? new InMemoryBridgeStateStore();
  const { fetchImpl, requests } = createFakeFetch((request) =>
    isWhoami(request) ? (options.whoami ?? acceptedWhoami)(request) : options.handler(request)
  );
  const service = new DoublePuppetService({
    enabled: options.enabled ?? true,
    botUserId: BOT,
    asToken: AS_TOKEN,
    homeserverUrl: HOMESERVER,
    state,
    logger: options.logger,
    notifyOwner: options.notifyOwner,
    ...(options.isFirstInvitation !== undefined && { isFirstInvitation: options.isFirstInvitation }),
    fetchImpl
  });
  return { service, requests, state };
}

void test("every request acts as the given owner, with the as_token in the header only", async () => {
  const { logger, warnings } = createRecordingLogger();
  const { service, requests } = createService({
    logger,
    handler: () => jsonResponse(200, { event_id: "$e", content_uri: "mxc://localhost/a" })
  });
  const image = { type: "image", mimeType: "image/png", fileName: "a&user_id=@eve:localhost", bytes: Buffer.from("x") };
  const actions = [
    (owner: string) => service.stateFor(owner),
    (owner: string) => service.sendReadReceiptAsOwner(owner, "!room:localhost", "$event"),
    (owner: string) => service.sendReactionAsOwner(owner, "!room:localhost", "$event?user_id=@eve:localhost", "👍"),
    (owner: string) => service.redactAsOwner(owner, "!room:localhost", "$event?user_id=@eve:localhost"),
    (owner: string) => service.joinRoomAsOwner(owner, "!room:localhost?user_id=@eve:localhost"),
    (owner: string) => service.sendMessageAsOwner(owner, "!room:localhost", { threemaMessageId: "1", text: "hi" }),
    (owner: string) => service.sendMediaAsOwner(owner, "!room:localhost", image as BackfillMessageMedia, "2")
  ];
  for (const action of actions) {
    // At the same time, so that a value shared between requests would be noticed.
    const owners = [OWNER, "@bob+1:localhost"];
    requests.length = 0;
    await Promise.all(owners.map(action));
    const users = requests.map(({ url }) => new URL(url).searchParams.getAll("user_id"));
    assert.ok(users.every((ids) => ids.length === 1));
    for (const owner of owners) assert.equal(users.filter(([id]) => id === owner).length, requests.length / 2);
    for (const { url, authorization } of requests) {
      assert.equal(authorization, `Bearer ${AS_TOKEN}`);
      assert.ok(!url.includes(AS_TOKEN));
    }
  }
  assert.deepEqual(warnings, []);
});

void test("the homeserver is asked once per owner whether it lets the bridge act as them", async () => {
  const { service, requests } = createService({ handler: () => jsonResponse(200, { event_id: "$e" }) });
  await service.sendReactionAsOwner(OWNER, "!room:localhost", "$target", "👍");
  await service.sendReactionAsOwner(OWNER, "!room:localhost", "$target", "❤");
  assert.deepEqual(requests.map(isWhoami), [true, false, false]);
});

for (const [cause, whoami, hint] of [
  ["401", () => jsonResponse(401, { errcode: "M_UNKNOWN_TOKEN" }), /registration.*missing.*as_token differs/s],
  ["403", () => jsonResponse(403, { errcode: "M_FORBIDDEN" }), /user namespace.*does not include your Matrix ID/s],
  // The request would act as the user of the AppService itself.
  ["user_id is ignored", () => jsonResponse(200, { user_id: "@appservice:localhost" }), /user namespace/]
] as const) {
  void test(`a refusal is reported to each owner once, and nothing is sent (${cause})`, async () => {
    const notices: { owner: string; body: string }[] = [];
    const { logger, warnings } = createRecordingLogger();
    let refused = true;
    const { service, requests } = createService({
      logger,
      notifyOwner: (owner, body) => {
        notices.push({ owner, body });
        return Promise.reject(new Error("homeserver away"));
      },
      whoami: (request) => (refused ? whoami() : acceptedWhoami(request)),
      handler: () => jsonResponse(200, { event_id: "$e" })
    });

    // Two actions at the same time, then more of them: a failing notice affects none.
    await Promise.all([
      service.sendReactionAsOwner(OWNER, "!room:localhost", "$target", "👍"),
      service.joinRoomAsOwner(OWNER, "!room:localhost")
    ]);
    await service.sendReadReceiptAsOwner(OWNER, "!room:localhost", "$event");
    assert.equal(await service.stateFor(OWNER), "failed");
    assert.ok(requests.every(isWhoami));
    assert.deepEqual(
      notices.map((n) => n.owner),
      [OWNER]
    );
    assert.match(notices[0]!.body, /will not appear in Matrix/);
    assert.match(notices[0]!.body, hint);

    assert.equal(await service.stateFor("@bob:localhost"), "failed");
    assert.equal(notices.length, 2);
    assert.ok(JSON.stringify(warnings).includes("homeserver away"));
    assert.ok(!JSON.stringify([notices, warnings]).includes(AS_TOKEN));

    // Works without a restart of the bridge once the registration is right.
    refused = false;
    assert.equal(await service.stateFor(OWNER), "enabled");
    assert.deepEqual(await service.sendReactionAsOwner(OWNER, "!room:localhost", "$t", "👍"), { matrixEventId: "$e" });
  });
}

for (const [cause, fail] of [
  ["502", () => jsonResponse(502, {})],
  ["403 of a proxy", () => jsonResponse(403, {})],
  ["429", () => jsonResponse(429, { errcode: "M_LIMIT_EXCEEDED" })],
  ["network error", () => Promise.reject(new TypeError("fetch failed"))]
] as const) {
  void test(`a temporary failure is not reported, and the next action tries again (${cause})`, async () => {
    let up = false;
    const { logger, warnings } = createRecordingLogger();
    const { service } = createService({
      logger,
      notifyOwner: () => assert.fail("no notice expected"),
      whoami: (request) => (up ? acceptedWhoami(request) : fail()),
      handler: () => jsonResponse(200, { event_id: "$e" })
    });
    const react = () => service.sendReactionAsOwner(OWNER, "!room:localhost", "$target", "👍");
    await assert.rejects(react(), HomeserverUnavailableError);
    assert.equal(await service.stateFor(OWNER), "failed");
    assert.ok(warnings.length > 0);
    assert.doesNotMatch(JSON.stringify(warnings), /does not let the bridge act/);
    up = true;
    assert.deepEqual(await react(), { matrixEventId: "$e" });
    assert.equal(await service.stateFor(OWNER), "enabled");
  });
}

void test("a token that is refused later is reported at the first failed action", async () => {
  let refused = false;
  const notices: string[] = [];
  const { service } = createService({
    notifyOwner: (_owner, body) => Promise.resolve(void notices.push(body)),
    whoami: (request) => (refused ? jsonResponse(401, { errcode: "M_UNKNOWN_TOKEN" }) : acceptedWhoami(request)),
    handler: () => (refused ? jsonResponse(401, { errcode: "M_UNKNOWN_TOKEN" }) : jsonResponse(200, { event_id: "$e" }))
  });
  const react = () => service.sendReactionAsOwner(OWNER, "!room:localhost", "$target", "👍");
  assert.deepEqual(await react(), { matrixEventId: "$e" });
  refused = true;
  assert.equal(await react(), undefined);
  assert.equal(notices.length, 1);
});

void test("an action that is forbidden in a room is not reported as a refusal", async () => {
  const { service } = createService({
    notifyOwner: () => assert.fail("no notice expected"),
    handler: () => jsonResponse(403, { errcode: "M_FORBIDDEN" })
  });
  assert.equal(await service.joinRoomAsOwner(OWNER, "!room:localhost"), false);
  assert.equal(await service.stateFor(OWNER), "enabled");
});

void test("a homeserver that never answers the check does not block the caller", async (t) => {
  const timeout = t.mock.method(AbortSignal, "timeout", () => AbortSignal.abort(new DOMException("", "TimeoutError")));
  const { logger, warnings } = createRecordingLogger();
  const { service } = createService({
    logger,
    whoami: ({ signal }) => (signal?.aborted ? Promise.reject(signal.reason as Error) : new Promise(() => {})),
    handler: () => assert.fail("no request expected")
  });
  assert.equal(await service.stateFor(OWNER), "failed");
  assert.deepEqual(timeout.mock.calls[0]?.arguments, [10_000]);
  assert.ok(JSON.stringify(warnings).includes("TimeoutError"));
});

void test("an as_token with a line break does not end up in the log", async () => {
  const { logger, warnings } = createRecordingLogger();
  let checked = false;
  const service = new DoublePuppetService({
    enabled: true,
    botUserId: BOT,
    asToken: "secret-1\nsecret-2",
    homeserverUrl: "http://127.0.0.1:1",
    state: new InMemoryBridgeStateStore(),
    logger,
    // The real fetch, except for the first check: its error message quotes the header.
    fetchImpl: (url, init) => {
      if (checked) return fetch(url, init as RequestInit);
      checked = true;
      return Promise.resolve(jsonResponse(200, { user_id: OWNER }));
    }
  });
  await assert.rejects(service.sendReactionAsOwner(OWNER, "!room:localhost", "$target", "👍"), (error: Error) => {
    warnings.push([error.message, error.stack, error.cause]);
    return true;
  });
  await service.sendReadReceiptAsOwner(OWNER, "!room:localhost", "$event");
  assert.equal(await service.stateFor(OWNER), "failed");
  assert.equal(warnings.length, 3);
  assert.ok(warnings.every((warning) => JSON.stringify(warning).includes("TypeError")));
  assert.doesNotMatch(JSON.stringify(warnings), /secret-/);
});

const TOKEN_KEY = "double_puppet_access_token";

void test("tokens that older versions stored are logged out and deleted", async () => {
  const state = new InMemoryBridgeStateStore();
  await state.set(OWNER, "-", TOKEN_KEY, "alice-token");
  await state.set("@bob:localhost", "-", TOKEN_KEY, "logged-out-before"); // a run that ended before the deletion
  await state.set(OWNER, "alice-login", "offline_backfill_since", "1");
  const { service, requests } = createService({
    state,
    handler: ({ authorization }) =>
      authorization === "Bearer alice-token" ? jsonResponse(200, {}) : jsonResponse(401, { errcode: "M_UNKNOWN_TOKEN" })
  });

  await service.removeStoredTokens();
  assert.deepEqual(
    requests.map(({ method, url, authorization }) => [method, url, authorization]),
    [
      ["POST", `${HOMESERVER}/_matrix/client/v3/logout`, "Bearer alice-token"],
      ["POST", `${HOMESERVER}/_matrix/client/v3/logout`, "Bearer logged-out-before"]
    ]
  );
  assert.deepEqual(await state.list("-", TOKEN_KEY), []);
  assert.equal(await state.get(OWNER, "alice-login", "offline_backfill_since"), "1");

  await service.removeStoredTokens();
  assert.equal(requests.length, 2);
});

for (const [cause, fail] of [
  ["502", () => jsonResponse(502, {})],
  ["401 of a proxy", () => jsonResponse(401, {})],
  ["network error", () => Promise.reject(new TypeError("fetch failed: alice-token"))]
] as const) {
  void test(`a stored token is kept for the next start if it cannot be logged out (${cause})`, async () => {
    const { logger, warnings } = createRecordingLogger();
    const state = new InMemoryBridgeStateStore();
    await state.set(OWNER, "-", TOKEN_KEY, "alice-token");
    await state.set("@bob:localhost", "-", TOKEN_KEY, "bob-token");
    const { service } = createService({
      state,
      logger,
      enabled: false, // the tokens are of no use in any case
      handler: ({ authorization }) => (authorization === "Bearer bob-token" ? jsonResponse(200, {}) : fail())
    });
    await service.removeStoredTokens();
    assert.deepEqual(await state.list("-", TOKEN_KEY), [{ ownerMatrixUserId: OWNER, value: "alice-token" }]);
    assert.equal(warnings.length, 1);
    assert.ok(!JSON.stringify(warnings).includes("alice-token"));
  });
}

void test("removing stored tokens never fails, so that it cannot disturb the start", async () => {
  const { logger, warnings } = createRecordingLogger();
  const state = new InMemoryBridgeStateStore();
  state.list = () => Promise.reject(new Error("database closed"));
  await createService({
    state,
    logger,
    handler: () => assert.fail("no request expected")
  }).service.removeStoredTokens();
  assert.equal(warnings.length, 1);
});

void test("a read receipt sent as the owner is known as mirrored before its echo can arrive", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { service } = createService({
    handler: (request) => {
      assert.equal(service.isMirroredReadReceipt(OWNER, "$event"), request.url.includes("%24event"));
      return jsonResponse(200, {});
    }
  });

  assert.equal(service.isMirroredReadReceipt(OWNER, "$event"), false);
  await service.sendReadReceiptAsOwner(OWNER, "!room:localhost", "$event");
  assert.equal(service.isMirroredReadReceipt(OWNER, "$event"), true);
  assert.equal(service.isMirroredReadReceipt("@other:localhost", "$event"), false);

  // Many messages that are read at once do not push out the first ones, but old entries go.
  for (let i = 0; i < 2000; i++) await service.sendReadReceiptAsOwner(OWNER, "!room:localhost", `$later-${i}`);
  assert.equal(service.isMirroredReadReceipt(OWNER, "$event"), true);
  t.mock.timers.tick(3_600_001);
  await service.sendReadReceiptAsOwner(OWNER, "!room:localhost", "$last");
  assert.equal(service.isMirroredReadReceipt(OWNER, "$event"), false);
  assert.equal(service.isMirroredReadReceipt(OWNER, "$later-1999"), false);
  assert.equal(service.isMirroredReadReceipt(OWNER, "$last"), true);
});

void test("disabled service performs zero fetches", async () => {
  const { service, requests } = createService({
    enabled: false,
    notifyOwner: () => assert.fail("no notice expected"),
    handler: () => jsonResponse(200, {})
  });

  assert.equal(service.isEnabled(), false);
  assert.equal(await service.stateFor(OWNER), "disabled");
  assert.equal(await service.sendReactionAsOwner(OWNER, "!room:localhost", "$target", "👍"), undefined);
  assert.equal(await service.joinRoomAsOwner(OWNER, "!room:localhost"), false);
  await service.sendReadReceiptAsOwner(OWNER, "!room:localhost", "$event");
  await service.redactAsOwner(OWNER, "!room:localhost", "$event");

  assert.equal(requests.length, 0);
});

void test("a failed action is logged with its error code, without the token", async () => {
  const { logger, warnings } = createRecordingLogger();
  const { service } = createService({
    logger,
    handler: () => jsonResponse(403, { errcode: "M_FORBIDDEN", error: `forbidden for ${AS_TOKEN}` })
  });
  assert.equal(await service.sendReactionAsOwner(OWNER, "!room:localhost", "$target", "👍"), undefined);
  assert.equal(warnings.length, 1);
  assert.ok(JSON.stringify(warnings).includes("M_FORBIDDEN"));
  assert.ok(!JSON.stringify(warnings).includes(AS_TOKEN));
});

void test("only failures that are worth it are thrown for another try, with the pause the homeserver asks for", async () => {
  let answer: () => FetchResponseLike | Promise<FetchResponseLike>;
  const { service } = createService({ handler: () => answer() });
  const text = () => service.sendMessageAsOwner(OWNER, "!room:localhost", { threemaMessageId: "1", text: "hi" });
  const retryAfter = async () => {
    const error = await text().then(
      () => assert.fail("no error"),
      (err: unknown) => err
    );
    assert.ok(error instanceof HomeserverUnavailableError);
    return error.retryAfterMs;
  };
  answer = () => jsonResponse(429, { errcode: "M_LIMIT_EXCEEDED", retry_after_ms: 1234 });
  assert.equal(await retryAfter(), 1234);
  answer = () => ({
    ...jsonResponse(429, { errcode: "M_LIMIT_EXCEEDED" }),
    headers: new Headers({ "retry-after": "7" })
  });
  assert.equal(await retryAfter(), 7000);
  for (const [status, body] of [
    [500, { errcode: "M_UNKNOWN" }],
    [502, {}],
    [404, {}]
  ] as const) {
    answer = () => jsonResponse(status, body);
    assert.equal(await retryAfter(), undefined);
  }
  answer = () => Promise.reject(new TypeError("fetch failed"));
  assert.equal(await retryAfter(), undefined);

  // Refused: the message itself is the problem, which is repeated a few times and then reported to the owner.
  for (const [status, body] of [
    [400, { errcode: "M_BAD_JSON" }],
    [413, {}]
  ] as const) {
    answer = () => jsonResponse(status, body);
    await assert.rejects(text(), (err) => err instanceof HomeserverRefusedError && wasRefused(err));
    assert.equal(await service.sendReactionAsOwner(OWNER, "!room:localhost", "$t", "👍"), undefined);
  }
  answer = () => jsonResponse(403, { errcode: "M_FORBIDDEN" });
  assert.equal(await text(), undefined);
});

void test("a send that is never answered ends, so that it does not block the next ones", async (t) => {
  const timeout = t.mock.method(AbortSignal, "timeout", () => AbortSignal.abort(new DOMException("", "TimeoutError")));
  const { service } = createService({
    handler: ({ signal }) => (signal?.aborted ? Promise.reject(signal.reason as Error) : new Promise(() => {}))
  });
  const image = { type: "image", mimeType: "image/png", bytes: Buffer.from("x") } as const;
  await assert.rejects(service.sendReactionAsOwner(OWNER, "!room:localhost", "$t", "👍"), /TimeoutError/);
  await assert.rejects(service.sendMediaAsOwner(OWNER, "!room:localhost", image, "1"), /TimeoutError/);
  assert.deepEqual(
    timeout.mock.calls.map((call) => call.arguments[0]),
    [10_000, 60_000, 300_000]
  );
});

// --- The owner is not in the room yet (#125) ---

/** A room the owner is only invited to: everything but the join is forbidden until they joined. */
function invitedRoom(options: { readonly join?: Handler; readonly stayForbidden?: boolean } = {}) {
  let joined = false;
  const forbidden = () => jsonResponse(403, { errcode: "M_FORBIDDEN" });
  const handler: Handler = async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname.includes("/join/")) {
      const response = await (options.join ?? (() => jsonResponse(200, {})))(request);
      joined ||= response.ok;
      return response;
    }
    if (pathname.endsWith("/upload")) return jsonResponse(200, { content_uri: "mxc://localhost/a" });
    return joined && options.stayForbidden !== true ? jsonResponse(200, { event_id: "$e" }) : forbidden();
  };
  return handler;
}
const actionsOf = (requests: readonly RecordedRequest[]) =>
  requests.filter((request) => !isWhoami(request)).map(({ url }) => decodeURIComponent(new URL(url).pathname));

const inRoom: readonly [string, (service: DoublePuppetService) => Promise<unknown>][] = [
  ["message", (s) => s.sendMessageAsOwner(OWNER, "!room:localhost", { threemaMessageId: "1", text: "hi" })],
  [
    "file",
    (s) =>
      s.sendMediaAsOwner(
        OWNER,
        "!room:localhost",
        { type: "image", mimeType: "image/png", bytes: Buffer.from("x") },
        "1"
      )
  ],
  ["reaction", (s) => s.sendReactionAsOwner(OWNER, "!room:localhost", "$target", "👍")],
  ["redaction", (s) => s.redactAsOwner(OWNER, "!room:localhost", "$target")],
  ["read receipt", (s) => s.sendReadReceiptAsOwner(OWNER, "!room:localhost", "$target")]
];

for (const [what, send] of inRoom) {
  void test(`an owner who never joined the room joins it for a ${what}, which is then sent again`, async () => {
    const asked: string[][] = [];
    const { service, requests } = createService({
      handler: invitedRoom(),
      isFirstInvitation: (...args) => (asked.push(args), Promise.resolve(true))
    });
    await send(service);
    assert.deepEqual(asked, [[OWNER, "!room:localhost"]]);
    const [first, join, second] = requests.filter((r) => !isWhoami(r) && !r.url.includes("/upload"));
    assert.equal(new URL(join!.url).pathname, "/_matrix/client/v3/join/!room%3Alocalhost");
    assert.equal(new URL(join!.url).searchParams.get("user_id"), OWNER);
    assert.equal(second!.url, first!.url, "the same transaction ID");
    assert.deepEqual(second!.body, first!.body);
    assert.equal(actionsOf(requests).filter((path) => path.endsWith("/upload")).length, what === "file" ? 1 : 0);
  });

  void test(`an owner who is not to join stays out, and the ${what} is not sent`, async () => {
    const { service, requests } = createService({
      handler: invitedRoom(),
      isFirstInvitation: () => Promise.resolve(false)
    });
    await send(service);
    const actions = actionsOf(requests).filter((path) => !path.endsWith("/upload"));
    assert.equal(actions.length, 1);
    assert.ok(!actions[0]!.includes("/join/"));
  });
}

for (const [cause, join] of [
  ["a 502", () => jsonResponse(502, {})],
  ["a timeout", () => Promise.reject(new DOMException("", "TimeoutError"))]
] as const) {
  void test(`a join that ends with ${cause} is worth another try`, async () => {
    let working = false;
    const { service } = createService({
      handler: invitedRoom({ join: () => (working ? jsonResponse(200, {}) : join()) }),
      isFirstInvitation: () => Promise.resolve(true)
    });
    const send = () => service.sendMessageAsOwner(OWNER, "!room:localhost", { threemaMessageId: "1", text: "hi" });
    await assert.rejects(send(), HomeserverUnavailableError);
    working = true;
    assert.deepEqual(await send(), { matrixEventId: "$e" });
  });
}

void test("a message is worth another try if the membership of the owner cannot be read", async () => {
  const { service, requests } = createService({
    handler: invitedRoom(),
    isFirstInvitation: () => Promise.reject(new Error(`no answer for ${AS_TOKEN}`))
  });
  await assert.rejects(
    service.sendMessageAsOwner(OWNER, "!room:localhost", { threemaMessageId: "1", text: "hi" }),
    (err) => err instanceof HomeserverUnavailableError && !err.message.includes(AS_TOKEN)
  );
  assert.equal(actionsOf(requests).length, 1);
});

void test("a refused join, or a second refusal after the join, ends the attempt", async () => {
  for (const [room, expected] of [
    [{ join: () => jsonResponse(403, { errcode: "M_FORBIDDEN" }) }, 2],
    [{ stayForbidden: true }, 3]
  ] as const) {
    const { service, requests } = createService({
      handler: invitedRoom(room),
      isFirstInvitation: () => Promise.resolve(true)
    });
    const message = { threemaMessageId: "1", text: "hi" };
    assert.equal(await service.sendMessageAsOwner(OWNER, "!room:localhost", message), undefined);
    assert.equal(actionsOf(requests).length, expected);
  }
});

void test("an owner who is in the room causes no request for their membership", async () => {
  const { service, requests } = createService({
    handler: () => jsonResponse(200, { event_id: "$e" }),
    isFirstInvitation: () => assert.fail("not needed")
  });
  await service.sendMessageAsOwner(OWNER, "!room:localhost", { threemaMessageId: "1", text: "hi" });
  assert.equal(actionsOf(requests).length, 1);
});

// --- Own-message mirroring (double puppeting, WP8/#60) ---

void test("sendMessageAsOwner sends m.text as the owner and returns the event id", async () => {
  const { service, requests } = createService({
    handler: () => {
      return jsonResponse(200, { event_id: "$own-msg-1" });
    }
  });

  const sent = await service.sendMessageAsOwner(OWNER, "!room:localhost", {
    threemaMessageId: "1",
    text: "hi from my phone"
  });

  assert.deepEqual(sent, { matrixEventId: "$own-msg-1" });
  const sendCall = requests.find((r) => !isWhoami(r));
  assert.match(
    sendCall!.url,
    /\/_matrix\/client\/v3\/rooms\/!room%3Alocalhost\/send\/m\.room\.message\/threema-1\?user_id=%40alice%3Alocalhost$/
  );
  assert.equal(sendCall!.method, "PUT");
  assert.equal(sendCall!.authorization, `Bearer ${AS_TOKEN}`);
  assert.deepEqual(withoutSendId(sendCall!.body), { msgtype: "m.text", body: "hi from my phone", ...mirrored("1") });
});

void test("sendMessageAsOwner with a quote threads an m.in_reply_to relation", async () => {
  const { service, requests } = createService({
    handler: () => {
      return jsonResponse(200, { event_id: "$own-reply-1" });
    }
  });

  const sent = await service.sendMessageAsOwner(OWNER, "!room:localhost", {
    threemaMessageId: "2",
    text: "replying",
    inReplyToEventId: "$orig-1"
  });

  assert.deepEqual(sent, { matrixEventId: "$own-reply-1" });
  const sendCall = requests.find((r) => !isWhoami(r));
  assert.deepEqual(withoutSendId(sendCall!.body), {
    msgtype: "m.text",
    body: "replying",
    "m.relates_to": { "m.in_reply_to": { event_id: "$orig-1" } },
    ...mirrored("2")
  });
});

void test("sendMessageAsOwner returns undefined when disabled, without any fetch", async () => {
  const { service, requests } = createService({ enabled: false, handler: () => jsonResponse(200, {}) });

  assert.equal(
    await service.sendMessageAsOwner(OWNER, "!room:localhost", { threemaMessageId: "1", text: "hi" }),
    undefined
  );
  assert.equal(requests.length, 0);
});

void test("sendMediaAsOwner uploads then sends an m.image message as the owner", async () => {
  const { service, requests } = createService({
    handler: (request) => {
      if (request.url.includes("/_matrix/media/v3/upload")) {
        return jsonResponse(200, { content_uri: "mxc://localhost/abc123" });
      }
      return jsonResponse(200, { event_id: "$own-media-1" });
    }
  });

  const sent = await service.sendMediaAsOwner(
    OWNER,
    "!room:localhost",
    {
      type: "image",
      mimeType: "image/jpeg",
      fileName: "photo.jpg",
      bytes: Buffer.from("fake-jpeg-bytes")
    },
    "3"
  );

  assert.deepEqual(sent, { matrixEventId: "$own-media-1" });
  const uploadCall = requests.find((r) => r.url.includes("/upload"));
  assert.equal(uploadCall!.method, "POST");
  assert.equal(uploadCall!.contentType, "image/jpeg");
  assert.equal(uploadCall!.authorization, `Bearer ${AS_TOKEN}`);
  assert.match(uploadCall!.url, /filename=photo\.jpg/);
  assert.deepEqual(uploadCall!.body, { byteLength: Buffer.from("fake-jpeg-bytes").length });

  // No caption given, so "filename" is omitted (Matrix spec 1.10: body already IS the filename).
  const sendCall = requests.find((r) => r.url.includes("/send/m.room.message/"));
  assert.deepEqual(withoutSendId(sendCall!.body), {
    msgtype: "m.image",
    body: "photo.jpg",
    url: "mxc://localhost/abc123",
    info: { mimetype: "image/jpeg", size: Buffer.from("fake-jpeg-bytes").length },
    ...mirrored("3")
  });
});

void test("sendMediaAsOwner uses the caption as body when a caption is present", async () => {
  const { service, requests } = createService({
    handler: (request) => {
      if (request.url.includes("/upload")) return jsonResponse(200, { content_uri: "mxc://localhost/xyz" });
      return jsonResponse(200, { event_id: "$own-media-2" });
    }
  });

  await service.sendMediaAsOwner(
    OWNER,
    "!room:localhost",
    {
      type: "file",
      mimeType: "application/pdf",
      fileName: "doc.pdf",
      caption: "check this out",
      bytes: Buffer.from("pdf-bytes")
    },
    "3"
  );

  const sendCall = requests.find((r) => r.url.includes("/send/m.room.message/"));
  const body = sendCall!.body as { body: string; msgtype: string; filename: string };
  assert.equal(body.body, "check this out");
  assert.equal(body.msgtype, "m.file");
  assert.equal(body.filename, "doc.pdf");
});

void test("sendMediaAsOwner fails when the upload fails, without attempting the send", async () => {
  const { service } = createService({
    handler: (request) => {
      if (request.url.includes("/upload")) return jsonResponse(500, { errcode: "M_UNKNOWN" });
      throw new Error("send must not be attempted after a failed upload");
    }
  });

  const image = { type: "image", mimeType: "image/png", bytes: Buffer.from("bytes") } as const;
  await assert.rejects(service.sendMediaAsOwner(OWNER, "!room:localhost", image, "3"), HomeserverUnavailableError);
});

void test("a file is uploaded once, however often its message is repeated", async () => {
  let sends = 0;
  const { service, requests } = createService({
    handler: ({ url }) => {
      if (url.includes("/upload")) return jsonResponse(200, { content_uri: "mxc://localhost/a" });
      return ++sends < 3 ? jsonResponse(500, {}) : jsonResponse(200, { event_id: "$e" });
    }
  });
  const image = { type: "image", mimeType: "image/png", bytes: Buffer.from("bytes") } as const;
  const send = () => service.sendMediaAsOwner(OWNER, "!room:localhost", image, "3");
  await assert.rejects(send(), HomeserverUnavailableError);
  await assert.rejects(send(), HomeserverUnavailableError);
  assert.deepEqual(await send(), { matrixEventId: "$e" });
  assert.equal(requests.filter(({ url }) => url.includes("/upload")).length, 1);
  assert.equal((requests.at(-1)!.body as { url: string }).url, "mxc://localhost/a");
});

void test("sendMediaAsOwner returns undefined when disabled, without any fetch", async () => {
  const { service, requests } = createService({ enabled: false, handler: () => jsonResponse(200, {}) });

  assert.equal(
    await service.sendMediaAsOwner(
      OWNER,
      "!room:localhost",
      {
        type: "image",
        mimeType: "image/png",
        bytes: Buffer.from("bytes")
      },
      "3"
    ),
    undefined
  );
  assert.equal(requests.length, 0);
});

void test("what a login reports is sent as the owner of this login, and only into their own room", async () => {
  const { service, requests } = createService({ handler: () => jsonResponse(200, { event_id: "$e" }) });
  const portals = new InMemoryPortalStore();
  const events = new InMemoryBridgeEventStore();
  const router = new ThreemaIncomingTextRouter({
    portals,
    events,
    reactions: new InMemoryReactionStore(),
    remoteUsers: new InMemoryRemoteUserStore({ homeserverDomain: "localhost" }),
    matrixRooms: {} as MatrixRoomService,
    doublePuppet: service
  });
  const owners = ["alice", "bob"].map((name) => ({
    ownerMatrixUserId: `@${name}:localhost`,
    loginId: `${name}-login`
  }));
  // Both are in the same Threema group, so all Threema IDs are the same for both.
  const threemaConversationId = "group-CREATOR1-1";
  for (const owner of owners) {
    const matrixRoomId = `!room-of-${owner.loginId}:localhost`;
    await portals.createPortal({ ...owner, matrixRoomId, threemaConversationId, conversationType: "group" });
  }
  await Promise.all(
    owners.map(async (owner) => {
      const common = { ...owner, threemaConversationId };
      const reaction = { targetThreemaMessageId: "1", senderThreemaIdentity: "SELF0001", emoji: "👍" };
      await router.routeOwnMessage({ ...common, threemaMessageId: "1", body: "hello", createdAt: new Date() });
      await router.routeOwnReaction({ ...common, ...reaction, action: "apply" });
      await router.routeOwnReaction({ ...common, ...reaction, action: "withdraw" });
      await router.routeOwnReadReceipt({ ...common, threemaMessageId: "1" });
    })
  );
  const actions = requests.filter((request) => !isWhoami(request)).map(({ url }) => new URL(url));
  assert.equal(actions.length, 8);
  for (const { pathname, searchParams } of actions) {
    const name = /room-of-(\w+)-login/.exec(pathname)?.[1];
    assert.deepEqual(searchParams.getAll("user_id"), [`@${name}:localhost`]);
  }
});
