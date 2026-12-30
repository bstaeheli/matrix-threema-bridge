import assert from "node:assert/strict";
import { test } from "node:test";
import { ManagementCommandHandler } from "../src/management/ManagementCommandHandler.js";
import { AppServiceTextMessageRouter } from "../src/matrix/AppServiceTextMessageRouter.js";
import { HomeserverUnavailableError } from "../src/matrix/homeserverErrors.js";
import { DoublePuppetService, type FetchLike } from "../src/matrix/DoublePuppet.js";
import { toRuntimeEvent } from "../src/matrix/MatrixAppServiceBridgeServer.js";
import { MatrixAppServiceRuntime } from "../src/matrix/MatrixAppServiceRuntime.js";
import { ThreemaIncomingTextRouter, type MatrixRoomService } from "../src/matrix/ThreemaIncomingTextRouter.js";
import { InMemoryBridgeStateStore } from "../src/storage/bridge-state.js";
import { InMemoryBridgeEventStore } from "../src/storage/events.js";
import { InMemoryPortalStore } from "../src/storage/portals.js";
import { InMemoryReactionStore } from "../src/storage/reactions.js";
import { InMemoryRemoteUserStore } from "../src/storage/remote-users.js";
import type { ThreemaBridgeClient } from "../src/threema/ThreemaBridgeClient.js";

const OWNER = "@alice:x";
const LOGIN = "alice-login";
const OWN_IDENTITY = "ALICE001";
const ROOM = "!group:x";
const OTHER_ROOM = "!other:x";
const CONVERSATION = "group-CREATOR1-1";
const own = {
  ownerMatrixUserId: OWNER,
  loginId: LOGIN,
  threemaConversationId: CONVERSATION,
  createdAt: new Date()
};

type Content = Record<string, unknown>;
interface MatrixEvent {
  readonly event_id: string;
  readonly room_id: string;
  readonly sender: string;
  readonly type: string;
  readonly content: Content;
  readonly redacts?: string;
  readonly origin_server_ts?: number;
}

/**
 * The bridge from Threema to Matrix and back, around a homeserver that delivers an event to the bridge
 * before it answers the request that sent it. With `answers: false`, that answer never reaches the bridge,
 * as after a crash.
 */
async function setup(options: { readonly answers?: boolean; readonly botUserId?: string } = {}) {
  /** `up: false` loses requests; `delivers: false` holds back events; `readable: false` breaks reading one. */
  const homeserver = { answers: options.answers ?? true, up: true, delivers: true, readable: true };
  const portals = new InMemoryPortalStore();
  for (const [matrixRoomId, threemaConversationId] of [
    [ROOM, CONVERSATION],
    [OTHER_ROOM, "group-CREATOR1-2"]
  ] as const) {
    await portals.createPortal({
      ownerMatrixUserId: OWNER,
      loginId: LOGIN,
      matrixRoomId,
      threemaConversationId,
      conversationType: "group"
    });
  }
  const events = new InMemoryBridgeEventStore();
  const reactions = new InMemoryReactionStore();
  /** Everything that reaches Threema. */
  const threema: unknown[] = [];
  const sent = (call: unknown) => Promise.resolve({ threemaMessageId: `sent-${threema.push(call)}` });
  const client = {
    sendTextMessage: sent,
    sendMediaMessage: sent,
    sendReaction: sent,
    editMessage: sent,
    deleteMessage: sent
  } as unknown as ThreemaBridgeClient;
  const commands: string[] = [];
  const infos: unknown[] = [];
  const bridge = (botUserId: string) =>
    new MatrixAppServiceRuntime({
      bridgeState: new InMemoryBridgeStateStore(),
      botUserId,
      isGhostUser: () => false,
      managementCommands: new ManagementCommandHandler({
        commandPrefix: "!threema",
        clientForUser: () => Promise.resolve(client),
        messenger: {
          sendNotice: (_room, body) => Promise.resolve(void commands.push(body)),
          sendImage: () => Promise.resolve()
        }
      }),
      outgoingText: new AppServiceTextMessageRouter({
        portals,
        events,
        reactions,
        clients: { getClient: () => Promise.resolve(client) },
        downloadMatrixContent: () => Promise.resolve({ data: Buffer.from("%PDF-1.7"), contentType: "application/pdf" }),
        logger: { warn: () => {}, info: (...args: unknown[]) => void infos.push(args) },
        getMirroredMarker: (...args) => doublePuppet.getMirroredMarker(...args),
        ownThreemaIdentity: (loginId) => Promise.resolve(loginId === LOGIN ? OWN_IDENTITY : undefined)
      })
    });
  const runtime = bridge("@threemabot:x");
  const timeline: MatrixEvent[] = [];
  const byTransaction = new Map<string, MatrixEvent>();
  const deliver = async (event: MatrixEvent) => await runtime.handleMatrixEvent(toRuntimeEvent(event)!);
  /** What the owner's Matrix client sends. */
  const fromClient = async (type: string, content: Content, room = ROOM) => {
    const event = { event_id: `$client-${timeline.length}`, room_id: room, sender: OWNER, type, content };
    timeline.push(event);
    return await deliver(event);
  };
  const fetchImpl: FetchLike = async (url, init) => {
    const answer = (body: unknown) => ({ ok: true, status: 200, json: () => Promise.resolve(body) });
    const sender = new URL(url).searchParams.get("user_id")!;
    if (!homeserver.up) throw new Error("connect ECONNREFUSED");
    if (url.includes("/account/whoami")) return answer({ user_id: sender });
    if (init?.method === "GET") {
      if (!homeserver.readable) return { ok: false, status: 502, json: () => Promise.resolve({}) };
      return answer(timeline.find((e) => url.includes(`/event/${encodeURIComponent(e.event_id)}?`)));
    }
    if (url.includes("/upload")) return answer({ content_uri: "mxc://x/file" });
    const [, room, action, typeOrTarget] = /\/rooms\/([^/]+)\/(send|redact)\/([^/]+)\//
      .exec(url)!
      .map(decodeURIComponent);
    let event = byTransaction.get(url);
    if (event === undefined) {
      if (typeOrTarget === "m.reaction" && timeline.some((e) => e.type === "m.reaction")) {
        const refusal = { errcode: "M_DUPLICATE_ANNOTATION" };
        return { ok: false, status: 400, json: () => Promise.resolve(refusal) };
      }
      event = {
        event_id: `$puppet-${timeline.length}`,
        room_id: room!,
        sender,
        type: action === "send" ? typeOrTarget! : "m.room.redaction",
        content: JSON.parse(init!.body as string) as Content,
        ...(action === "redact" && { redacts: typeOrTarget! })
      };
      byTransaction.set(url, event);
      timeline.push(event);
      if (homeserver.delivers) await deliver(event);
    }
    if (!homeserver.answers) throw new Error("socket hang up");
    return answer({ event_id: event.event_id });
  };
  const doublePuppet = new DoublePuppetService({
    enabled: true,
    botUserId: options.botUserId ?? "@threemabot:x",
    asToken: "as",
    homeserverUrl: "http://x",
    state: new InMemoryBridgeStateStore(),
    fetchImpl
  });
  const warnings: [context: unknown, message: string][] = [];
  const incoming = new ThreemaIncomingTextRouter({
    logger: {
      info: () => {},
      warn: (context: unknown, message?: string) => void warnings.push([context, message ?? ""])
    },
    portals,
    events,
    reactions,
    remoteUsers: new InMemoryRemoteUserStore({ homeserverDomain: "x" }),
    matrixRooms: {} as MatrixRoomService,
    doublePuppet
  });
  const phoneText = async (threemaMessageId: string, body: string, quotedThreemaMessageId?: string) => {
    await incoming.routeOwnMessage({ ...own, threemaMessageId, body, quotedThreemaMessageId });
    return timeline.at(-1)!;
  };
  /** Synapse keeps the transaction IDs of an appservice in memory only. */
  const restartHomeserver = () => byTransaction.clear();
  return {
    homeserver,
    restartHomeserver,
    incoming,
    warnings,
    infos,
    events,
    reactions,
    threema,
    commands,
    timeline,
    deliver,
    fromClient,
    phoneText
  };
}

const pdf = { type: "file", mimeType: "application/pdf", fileName: "a.pdf", bytes: Buffer.from("%PDF-1.7") } as const;

for (const answers of [true, false]) {
  const when = answers ? "before the send returns" : "and the answer to the send is lost";

  void test(`own messages from the phone are not sent to Threema again if the event arrives ${when}`, async () => {
    const t = await setup({ answers });
    for (const send of [
      () => t.phoneText("1", "hello"),
      () => t.phoneText("2", "a reply", "1"),
      () => t.incoming.routeOwnMessage({ ...own, threemaMessageId: "3", media: pdf }),
      () => t.incoming.routeOwnMessage({ ...own, threemaMessageId: "4", media: { ...pdf, caption: "caption" } })
    ]) {
      if (!answers) await assert.rejects(send(), HomeserverUnavailableError);
      await send(); // the repeat
    }

    assert.equal(t.timeline.length, 4);
    assert.deepEqual(t.threema, []);
    assert.deepEqual(
      (await t.events.listEvents()).map((e) => [e.direction, e.matrixEventId, e.threemaMessageId]),
      t.timeline.map((e, i) => ["threema-to-matrix", e.event_id, String(i + 1)])
    );

    // Neither a redelivery by the homeserver nor a second report from Threema changes that.
    for (const event of t.timeline) await t.deliver(event);
    await t.phoneText("1", "hello");
    assert.equal(t.timeline.length, 4);
    assert.deepEqual(t.threema, []);
    assert.equal((await t.events.listEvents()).length, 4);
  });
}

void test("a message that Threema reports twice at the same time becomes one event", async () => {
  const t = await setup();
  await Promise.all([t.phoneText("1", "hello"), t.phoneText("1", "hello")]);
  assert.equal(t.timeline.length, 1);
  assert.deepEqual(t.threema, []);
});

void test("own reactions from the phone are not sent to Threema again, and can be withdrawn", async () => {
  const t = await setup();
  await t.phoneText("1", "hello");
  const reaction = { ...own, targetThreemaMessageId: "1", senderThreemaIdentity: OWN_IDENTITY, emoji: "👍" };
  await t.incoming.routeOwnReaction({ ...reaction, action: "apply" });
  const event = t.timeline.at(-1)!;
  assert.equal(event.type, "m.reaction");
  assert.equal((await t.reactions.findByMatrixReactionEventId(OWNER, LOGIN, event.event_id))?.emoji, "👍");

  await t.incoming.routeOwnReaction({ ...reaction, action: "withdraw" });
  const redaction = t.timeline.at(-1)!;
  assert.equal(redaction.redacts, event.event_id);
  // Even if the reaction had been made in Matrix, its mirrored redaction is nothing new for Threema.
  await t.reactions.recordReaction({
    ownerMatrixUserId: OWNER,
    loginId: LOGIN,
    targetThreemaMessageId: "1",
    senderIdentity: "@matrix-self",
    emoji: "👍",
    direction: "matrix-to-threema",
    matrixReactionEventId: event.event_id
  });
  await t.deliver(redaction);
  assert.deepEqual(t.threema, []);
});

void test("a reaction that was recorded before a crash gets its event when the homeserver delivers it", async () => {
  const t = await setup();
  await t.phoneText("1", "hello");
  const reaction = { ...own, targetThreemaMessageId: "1", senderThreemaIdentity: OWN_IDENTITY, emoji: "👍" };
  await t.incoming.routeOwnReaction({ ...reaction, action: "apply" });
  const event = t.timeline.at(-1)!;
  // The state of the database after a crash between the request and its answer.
  const key = {
    ownerMatrixUserId: OWNER,
    loginId: LOGIN,
    targetThreemaMessageId: "1",
    senderIdentity: OWN_IDENTITY,
    emoji: "👍"
  };
  await t.reactions.deleteByContent(key);
  await t.reactions.recordReaction({ ...key, direction: "threema-to-matrix" });

  await t.deliver(event);
  assert.equal((await t.reactions.findByContent(key))?.matrixReactionEventId, event.event_id);

  // An old event does not replace a newer one.
  await t.reactions.setMatrixReactionEventId(key, "$newer");
  await t.deliver(event);
  assert.equal((await t.reactions.findByContent(key))?.matrixReactionEventId, "$newer");
  assert.deepEqual(t.threema, []);
});

void test("a mapping that is stored for a returning event is logged once, without its text", async () => {
  const t = await setup();
  await t.deliver(await t.phoneText("1", "private"));
  assert.deepEqual(t.infos, [
    [
      { loginId: LOGIN, tag: CONVERSATION, threemaMessageId: "1" },
      "Own Threema message came back from Matrix before it was stored; stored it now"
    ]
  ]);
});

void test("a mapping stored after an outage has the time of the event, so the backfill still covers the outage", async () => {
  const sender = await setup();
  const mirrored = await sender.phoneText("1", "sent right before a crash");
  const sentAt = Date.now() - 3_600_000;

  const restarted = await setup();
  await restarted.deliver({ ...mirrored, origin_server_ts: sentAt });
  assert.equal((await restarted.events.getLatestEventTimestamp(OWNER, LOGIN))?.getTime(), sentAt);

  // A homeserver whose clock is ahead must not move the start of the backfill into the future.
  const ahead = await setup();
  await ahead.deliver({ ...mirrored, origin_server_ts: Date.now() + 3_600_000 });
  assert.ok((await ahead.events.getLatestEventTimestamp(OWNER, LOGIN))!.getTime() <= Date.now());
});

void test("an own message that cannot be mirrored is logged, without its text", async () => {
  const t = await setup();
  await t.incoming.routeOwnMessage({
    ...own,
    threemaConversationId: "group-UNKNOWN1-1",
    threemaMessageId: "1",
    body: "private"
  });
  assert.equal(t.timeline.length, 0);
  assert.deepEqual(t.warnings, [
    [
      { loginId: LOGIN, tag: "group-UNKNOWN1-1", threemaMessageId: "1" },
      "Own Threema message not mirrored: the group has no Matrix room yet"
    ]
  ]);

  const lost = await setup({ answers: false });
  await assert.rejects(lost.phoneText("1", "private"), (error: Error) => !`${error.message}`.includes("private"));
});

void test("a mirrored message that looks like a command is not run as one", async () => {
  const t = await setup();
  const event = await t.phoneText("1", "!threema help");
  await t.deliver(event);
  assert.deepEqual(t.commands, []);
  assert.deepEqual(t.threema, []);
});

void test("what the owner makes of a mirrored message in a Matrix client still reaches Threema", async () => {
  const t = await setup();
  const { event_id, content } = await t.phoneText("1", "hello");
  // Clients copy unknown keys: Element Web when it forwards a message, others may also do it for the rest.
  await t.fromClient("m.room.message", content);
  await t.fromClient("m.room.message", content, OTHER_ROOM);
  await t.fromClient("m.room.message", { ...content, "m.relates_to": { "m.in_reply_to": { event_id } } });
  await t.fromClient("m.room.message", {
    ...content,
    "m.new_content": { ...content, body: "edited" },
    "m.relates_to": { rel_type: "m.replace", event_id }
  });
  await t.fromClient("m.reaction", { "m.relates_to": { rel_type: "m.annotation", event_id, key: "👍" } });

  assert.deepEqual(t.threema, [
    { conversationId: CONVERSATION, text: "hello" },
    { conversationId: "group-CREATOR1-2", text: "hello" },
    { conversationId: CONVERSATION, text: "hello", quotedMessageId: "1" },
    { conversationId: CONVERSATION, threemaMessageId: "1", newText: "edited" },
    { conversationId: CONVERSATION, targetMessageId: "1", emoji: "👍", action: "apply" }
  ]);
  // A redelivered copy is still a duplicate.
  await t.deliver(t.timeline[1]!);
  assert.equal(t.threema.length, 5);
});

void test("a message that was marked by another bridge is a real one", async () => {
  const t = await setup({ botUserId: "@otherbot:x" });
  await t.phoneText("1", "hello");
  assert.equal(t.threema.length, 1);
});

void test("a marked event of somebody else in the room does not become a mapping", async () => {
  const t = await setup();
  const { content } = await t.phoneText("1", "hello");
  const key = Object.keys(content).find((k) => k.endsWith(".mirrored"))!;
  const marker = { ...(content[key] as Content), threema_message_id: "2" };
  const ofBob = { event_id: "$bob", room_id: ROOM, sender: "@bob:x", type: "m.room.message" };
  const result = await t.deliver({ ...ofBob, content: { ...content, [key]: marker } });
  assert.deepEqual(result, { kind: "ignored", reason: "not-the-owner" });
  assert.equal((await t.events.listEvents()).length, 1);
});

void test("a copy of another user's mirrored message is a real one", async () => {
  const t = await setup();
  const { content } = await t.phoneText("1", "hello");
  const key = Object.keys(content).find((k) => k.endsWith(".mirrored"))!;
  const marker = { ...(content[key] as Content), room_id: "!of-bob:x", threema_message_id: "99" };
  await t.fromClient("m.room.message", { ...content, [key]: marker });
  assert.equal(t.threema.length, 1);
});

/** The answer to a send is lost, and the homeserver restarts before it delivers the event: there are two then. */
async function setupSentTwice() {
  const t = await setup({ answers: false });
  t.homeserver.delivers = false;
  await assert.rejects(t.phoneText("1", "hello"), HomeserverUnavailableError);
  t.restartHomeserver();
  t.homeserver.answers = true;
  const second = await t.phoneText("1", "hello");
  assert.equal(t.timeline.length, 2);
  return { ...t, first: t.timeline[0]!, second };
}

void test("a message that the bridge sent twice as the homeserver restarted does not reach the contact again", async () => {
  const t = await setupSentTwice();
  for (const event of [t.first, t.second, t.first]) await t.deliver(event);
  assert.deepEqual(t.threema, []);
  assert.equal((await t.events.listEvents()).length, 1);

  // Also if both arrive before the bridge has the answer to the second one.
  const early = await setup({ answers: false });
  early.homeserver.delivers = false;
  for (let i = 0; i < 2; i++) {
    await assert.rejects(early.phoneText("1", "hello"), HomeserverUnavailableError);
    early.restartHomeserver();
  }
  await Promise.all(early.timeline.map(early.deliver));
  assert.deepEqual(early.threema, []);
  assert.equal((await early.events.listEvents()).length, 1);
});

void test("a copy of a message is still sent to the contact, also if it cannot be compared", async () => {
  const t = await setup();
  const { content } = await t.phoneText("1", "hello");
  await t.fromClient("m.room.message", content);
  assert.equal(t.threema.length, 1);
  t.homeserver.readable = false;
  await t.fromClient("m.room.message", content);
  assert.equal(t.threema.length, 2);
});

for (const [when, state] of [
  ["never arrived", { up: false }],
  ["arrived without an answer", { answers: false }],
  ["arrived without an answer, and is delivered late", { answers: false, delivers: false }]
] as const) {
  void test(`a reaction that ${when} is one reaction after the repeat, and can be withdrawn`, async () => {
    const t = await setup();
    await t.phoneText("1", "hello");
    const reaction = { ...own, targetThreemaMessageId: "1", senderThreemaIdentity: OWN_IDENTITY, emoji: "👍" };
    Object.assign(t.homeserver, state);
    await assert.rejects(t.incoming.routeOwnReaction({ ...reaction, action: "apply" }), HomeserverUnavailableError);
    Object.assign(t.homeserver, { up: true, answers: true, delivers: true });
    await t.incoming.routeOwnReaction({ ...reaction, action: "apply" });
    assert.deepEqual(
      t.timeline.map((e) => e.type),
      ["m.room.message", "m.reaction"]
    );
    await t.deliver(t.timeline[1]!);
    await t.incoming.routeOwnReaction({ ...reaction, action: "withdraw" });
    assert.equal(t.timeline.at(-1)!.redacts, t.timeline[1]!.event_id);
    assert.deepEqual(t.threema, []);
  });
}

void test("a copy of a message that was deleted since is still sent to the contact", async () => {
  const t = await setup();
  const { content } = await t.phoneText("1", "hello");
  t.timeline[0] = { ...t.timeline[0]!, content: {} };
  await t.fromClient("m.room.message", content);
  assert.equal(t.threema.length, 1);
});
