import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ManagementCommandHandler } from "../src/management/ManagementCommandHandler.js";
import { AppServiceTextMessageRouter } from "../src/matrix/AppServiceTextMessageRouter.js";
import { ManagementRoomManager, type ManagementRoomService } from "../src/matrix/ManagementRoomManager.js";
import { InMemoryBridgeStateStore } from "../src/storage/bridge-state.js";
import { MatrixAppServiceRuntime, type MatrixAppServiceMessageEvent } from "../src/matrix/MatrixAppServiceRuntime.js";
import { InMemoryBridgeEventStore } from "../src/storage/events.js";
import { InMemoryPortalStore } from "../src/storage/portals.js";
import { InMemoryUserLoginStore } from "../src/storage/InMemoryUserLoginStore.js";
import type { ThreemaBridgeClient } from "../src/threema/ThreemaBridgeClient.js";

const BOT = "@threemabot:localhost";
const ALICE = "@alice:localhost";
const BOB = "@bob:localhost";
const ROOM = "!alice-1:localhost";
const OTHER_ROOM = "!alice-2:localhost";
const BOB_ROOM = "!bob-1:localhost";
const BOT_CHAT = "!alice-bot:localhost";

/** The later a call, the faster it is, so everything that runs at the same time comes out in the wrong order. */
function slowAtFirst(): () => Promise<void> {
  let ms = 24;
  return async () => await delay((ms = Math.max(ms - 4, 0)));
}

async function setup({ mediaTimeoutMs }: { mediaTimeoutMs?: number } = {}) {
  const portals = new InMemoryPortalStore();
  const logins = new InMemoryUserLoginStore({ profileRoot: "/tmp/profiles" });
  for (const [ownerMatrixUserId, matrixRoomId, contact] of [
    [ALICE, ROOM, "ECHOECHO"],
    [ALICE, OTHER_ROOM, "OTHER001"],
    [BOB, BOB_ROOM, "ECHOECHO"]
  ] as const) {
    await portals.createPortal({
      ownerMatrixUserId,
      loginId: ownerMatrixUserId,
      matrixRoomId,
      threemaConversationId: `contact-${contact}`,
      conversationType: "direct"
    });
  }
  const lookup = slowAtFirst();
  const findPortal = portals.getPortalByMatrixRoomId.bind(portals);
  portals.getPortalByMatrixRoomId = async (roomId) => {
    await lookup();
    return await findPortal(roomId);
  };

  /** What reached Threema: the kind, and the text, file name or target. */
  const sent: string[] = [];
  let sentCount = 0;
  /** Edits and deletions wait for the connection to Threema. */
  const threema = { connected: Promise.resolve(), refusal: undefined as Error | undefined };
  const send = async (entry: string) => {
    await delay(3);
    sent.push(entry);
    return { threemaMessageId: String(++sentCount) };
  };
  const apply = async (entry: string) => {
    if (threema.refusal !== undefined) throw threema.refusal;
    sent.push(entry);
    await threema.connected;
  };
  let endPairing: (() => void) | undefined;
  const client = {
    sendTextMessage: async ({ text, quotedMessageId }: { text: string; quotedMessageId?: string }) =>
      await send(quotedMessageId === undefined ? text : `${text} > ${quotedMessageId}`),
    sendMediaMessage: async ({ media }: { media: { fileName?: string } }) => await send(media.fileName!),
    sendReaction: async (o: { emoji: string; action: string; targetMessageId: string }) =>
      void (await send(`${o.action} ${o.emoji} ${o.targetMessageId}`)),
    editMessage: async (o: { threemaMessageId: string; newText: string }) =>
      await apply(`edit ${o.threemaMessageId}: ${o.newText}`),
    deleteMessage: async (o: { threemaMessageId: string }) => await apply(`delete ${o.threemaMessageId}`),
    startPairing: async () => {
      await new Promise<void>((resolve) => (endPairing = resolve));
      return { profileDir: "", states: [] };
    }
  } as unknown as ThreemaBridgeClient;

  const notices: { roomId: string; body: string }[] = [];
  const messenger = {
    sendNotice: async (roomId: string, body: string) => void notices.push({ roomId, body }),
    sendImage: async () => {}
  };
  /** File name to the time its download takes. */
  const downloadMs = new Map<string, number>();
  const events = new Map<string, MatrixAppServiceMessageEvent>();
  const mappings = new InMemoryBridgeEventStore();
  const runtime = new MatrixAppServiceRuntime({
    bridgeState: new InMemoryBridgeStateStore(),
    botUserId: BOT,
    isGhostUser: (id) => id.startsWith("@threema_"),
    failureMessenger: messenger,
    getEvent: async (_roomId, eventId) => {
      const event = events.get(eventId);
      if (event === undefined) throw new Error("M_NOT_FOUND");
      return event;
    },
    managementCommands: new ManagementCommandHandler({
      commandPrefix: "!threema",
      messenger,
      clientForUser: async () => client,
      stopPairingForUser: async () => {
        endPairing?.();
        return endPairing !== undefined;
      }
    }),
    managementRooms: new ManagementRoomManager({
      logins,
      rooms: { getJoinedMembers: async () => [BOT, ALICE] } as unknown as ManagementRoomService,
      messenger,
      resolveDefaultLoginId: async () => ALICE,
      roomName: "Threema Bridge",
      welcomeText: "Welcome."
    }),
    outgoingText: new AppServiceTextMessageRouter({
      portals,
      events: mappings,
      clients: { getClient: async () => client },
      downloadMatrixContent: async (url) => {
        await delay(downloadMs.get(url) ?? 0, undefined, { ref: false });
        if (url === "mxc://broken") throw new Error("M_NOT_FOUND");
        return { data: Buffer.from("%PDF-1.7"), contentType: "application/pdf" };
      },
      mediaTimeoutMs
    })
  });

  let eventCount = 0;
  /** Does not wait: the homeserver does not either. */
  const deliver = (
    type: string,
    content: MatrixAppServiceMessageEvent["content"],
    { roomId = ROOM, sender = ALICE, redacts }: { roomId?: string; sender?: string; redacts?: string } = {}
  ) => {
    const event = { eventId: `$${++eventCount}`, roomId, sender, type, content, redacts };
    events.set(event.eventId, event);
    const done = runtime.handleMatrixEvent(event).catch(() => {});
    return { eventId: event.eventId, done };
  };
  type Where = Parameters<typeof deliver>[2];
  const text = (body: string, where?: Where, relatesTo?: MatrixAppServiceMessageEvent["content"]["relatesTo"]) =>
    deliver("m.room.message", { msgtype: "m.text", body, relatesTo }, where);
  const file = (name: string, ms: number, where?: Where) => {
    downloadMs.set(`mxc://${name}`, ms);
    return deliver("m.room.message", { msgtype: "m.file", body: name, url: `mxc://${name}` }, where);
  };
  const edit = (target: string, body: string) =>
    deliver("m.room.message", {
      msgtype: "m.text",
      body: `* ${body}`,
      newContentBody: body,
      relatesTo: { rel_type: "m.replace", event_id: target }
    });
  const react = (target: string, key: string) =>
    deliver("m.reaction", { relatesTo: { rel_type: "m.annotation", event_id: target, key } });
  const redact = (target: string) => deliver("m.room.redaction", {}, { redacts: target });
  return {
    runtime,
    logins,
    sent,
    notices,
    messenger,
    threema,
    events,
    mappings,
    deliver,
    text,
    file,
    edit,
    react,
    redact
  };
}

type Delivered = { readonly done: Promise<unknown> };
const all = async (...delivered: Delivered[]) => void (await Promise.all(delivered.map(({ done }) => done)));

void test("texts sent at the same time keep their order", async () => {
  const { sent, text } = await setup();
  const texts = Array.from({ length: 10 }, (_, i) => `text ${i}`);
  await all(...texts.map((body) => text(body)));
  assert.deepEqual(sent, texts);
});

void test("texts wait for the file sent before them", async () => {
  const { sent, file, text } = await setup();
  await all(file("picture", 60), text("1"), text("2"));
  assert.deepEqual(sent, ["picture", "1", "2"]);
});

void test("an edit, a reaction, a reply and a deletion do not overtake their message", async () => {
  for (const kind of ["text", "file"]) {
    const { sent, notices, file, text, edit, react, redact } = await setup();
    const original = kind === "text" ? text("original") : file("original", 60);
    const { eventId } = original;
    const reaction = react(eventId, "👍");
    await all(
      original,
      edit(eventId, "first"),
      edit(eventId, "second"),
      reaction,
      text("reply", undefined, { inReplyToEventId: eventId }),
      redact(reaction.eventId),
      redact(eventId)
    );
    assert.deepEqual(
      sent,
      ["original", "apply 👍 1", "edit 1: first", "edit 1: second", "reply > 1", "withdraw 👍 1", "delete 1"],
      kind
    );
    assert.deepEqual(notices, []);
  }
});

void test("a file only delays its own room, not the owner's other rooms or other users", async () => {
  const { sent, file, text } = await setup({ mediaTimeoutMs: 300 });
  const hanging = [file("hanging", 60_000), text("after it")];
  const startedAt = Date.now();
  await all(text("other room", { roomId: OTHER_ROOM }), text("bob", { roomId: BOB_ROOM, sender: BOB }));
  assert.ok(Date.now() - startedAt < 200);
  assert.deepEqual([...sent].sort(), ["bob", "other room"]);
  await all(...hanging);
  assert.equal(sent.at(-1), "after it");
});

void test("a file that hangs or fails is not sent, with a notice, and the next messages go on", async () => {
  for (const [name, reason] of [
    ["hanging", /^Not sent to Threema\. The file could not be loaded within/],
    ["broken", /^Not sent to Threema\. The file could not be loaded from your homeserver/]
  ] as const) {
    const { sent, notices, file, text, edit, react, redact } = await setup({ mediaTimeoutMs: 50 });
    const failed = file(name, name === "hanging" ? 150 : 0);
    const { eventId } = failed;
    await all(
      failed,
      text("next"),
      text("reply", undefined, { inReplyToEventId: eventId }),
      react(eventId, "👍"),
      edit(eventId, "caption"),
      redact(eventId)
    );
    await delay(150); // its download ends too late
    assert.deepEqual(sent, ["next", "reply"]);
    assert.equal(notices.length, 3);
    assert.match(notices[0]!.body, reason);
    assert.match(notices[1]!.body, /^Not changed in Threema\. .*never sent/);
    assert.match(notices[2]!.body, /^Not deleted in Threema\. .*never sent.*single edit/);
    assert.ok(notices.every(({ roomId }) => roomId === ROOM));
  }
});

void test("a failed deletion is only reported for the user's own messages", async () => {
  const { sent, notices, events, deliver, redact } = await setup();
  const old = (type: string, sender: string) => {
    const eventId = `$old-${type}-${sender}`;
    events.set(eventId, { eventId, roomId: ROOM, sender, type, content: {} });
    return eventId;
  };
  await all(
    redact(old("m.reaction", ALICE)),
    redact(old("m.room.message", BOT)),
    redact(old("m.room.message", "@threema_ECHOECHO:localhost"))
  );
  assert.deepEqual(notices, []);
  await all(redact(old("m.room.message", ALICE)));
  assert.equal(notices.length, 1);
  // After a downtime, the homeserver delivers a deleted message without its content, and then the deletion.
  const deleted = deliver("m.room.message", {});
  await all(deleted, redact(deleted.eventId));
  assert.equal(notices.length, 1, "the contact never got it");
  assert.deepEqual(sent, []);
});

void test("a deletion reaches Threema although the message was delivered without its content", async () => {
  const { runtime, sent, notices, mappings, deliver, text, redact } = await setup();
  // Written on the phone and mirrored, but deleted before the homeserver delivered it back.
  const mirrored = deliver("m.room.message", {});
  await mappings.recordEvent({
    ownerMatrixUserId: ALICE,
    loginId: ALICE,
    direction: "threema-to-matrix",
    matrixEventId: mirrored.eventId,
    threemaMessageId: "777"
  });
  await all(mirrored, redact(mirrored.eventId));
  assert.deepEqual(sent, ["delete 777"]);

  // Sent to Threema, then deleted before the homeserver delivered it a second time.
  const { eventId, done } = text("original");
  await done;
  await runtime.handleMatrixEvent({ eventId, roomId: ROOM, sender: ALICE, type: "m.room.message", content: {} });
  await all(redact(eventId));
  assert.deepEqual(sent, ["delete 777", "original", "delete 1"]);
  assert.deepEqual(notices, []);
});

void test("no notice for a message that was written, edited and deleted during a downtime", async () => {
  const { sent, notices, deliver, edit, redact } = await setup();
  const deleted = deliver("m.room.message", {});
  await all(deleted, edit(deleted.eventId, "edited"), redact(deleted.eventId));
  assert.deepEqual([sent, notices], [[], []]);
});

void test("an edit whose new text starts with the command prefix waits for its message and is no command", async () => {
  const { sent, notices, deliver, text } = await setup();
  const original = text("original");
  const body = "!threema help"; // without the usual "* "
  const edit = (event_id?: string) =>
    deliver("m.room.message", { msgtype: "m.text", body, relatesTo: { rel_type: "m.replace", event_id } });
  await all(original, edit(original.eventId));
  assert.deepEqual(sent, ["original", `edit 1: ${body}`]);
  await all(edit()); // malformed
  assert.deepEqual(sent, ["original", `edit 1: ${body}`, body]);
  assert.deepEqual(notices, []);
});

void test("without a connection to Threema, an edit or deletion does not hold up the next messages", async () => {
  const { sent, threema, text, edit, redact } = await setup();
  const original = text("original");
  await all(original);
  let connect!: () => void;
  threema.connected = new Promise((resolve) => (connect = resolve));
  const waiting = [edit(original.eventId, "edited"), redact(original.eventId)];
  await all(text("next"));
  assert.deepEqual(sent, ["original", "edit 1: edited", "delete 1", "next"]);
  connect();
  await all(...waiting);
});

void test("an edit that Threema refuses is reported", async () => {
  const { notices, threema, text, edit } = await setup();
  const original = text("original");
  await all(original);
  threema.refusal = new Error("In Threema, you can edit only your own messages.");
  await all(edit(original.eventId, "edited"));
  assert.deepEqual(
    notices.map(({ body }) => body),
    ["Not changed in Threema. In Threema, you can edit only your own messages."]
  );
});

void test("an edit of a contact's message or of a deleted one is refused in plain words", async () => {
  const source = readFileSync(
    new URL("../src/threema/runtime/headless-backend-runtime.runtime.ts", import.meta.url),
    "utf8"
  );
  const start = source.indexOf("async function editMessage(");
  const end = source.indexOf("async function deleteMessage(");
  assert.ok(start !== -1 && end > start, "editMessage not found in the runtime source");
  const edited: string[] = [];
  // As upstream: only own messages have `fromLocal`, and deleted ones cannot be edited at all.
  const controllers = [
    { editMessage: { fromLocal: async ({ newText }: { newText: string }) => void edited.push(newText) } },
    { editMessage: { fromRemote: async () => {} } },
    {}
  ];
  const conversation = {
    get: () => ({
      controller: { getMessage: (id: bigint) => ({ get: () => ({ controller: controllers[Number(id)] }) }) }
    })
  };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const editMessage = new Function(
    "getConversationByTag",
    "unsent",
    `${source.slice(start, end)}; return editMessage;`
  )(() => conversation, undefined) as (conversationTag: string, messageId: string, newText: string) => Promise<void>;

  await editMessage("contact-ECHOECHO", "0", "own");
  for (const id of ["1", "2"]) {
    await assert.rejects(editMessage("contact-ECHOECHO", id, "x"), {
      message: "In Threema, you can edit only your own messages, and only if they are not deleted."
    });
  }
  assert.deepEqual(edited, ["own"]);
});

void test("commands do not wait: not for a file, and stop-pairing not for the pairing", async () => {
  const { notices, file, text } = await setup({ mediaTimeoutMs: 300 });
  const hanging = file("hanging", 60_000);
  await all(text("!threema help"));
  assert.equal(notices.length, 1);

  for (const prefix of ["", "!threema "]) {
    const pairing = text(`${prefix}pair`, { roomId: BOT_CHAT });
    await delay(60);
    await all(text(`${prefix}stop-pairing`, { roomId: BOT_CHAT }), pairing);
  }
  await all(hanging);
});

void test("a stop waits for the notice about a message that failed, but not for long", async () => {
  const { runtime, notices, messenger, file } = await setup();
  const { sendNotice } = messenger;
  messenger.sendNotice = async (...args) => {
    await delay(30);
    await sendNotice(...args);
  };
  file("broken", 0);
  await runtime.finishEvents(1_000);
  assert.equal(notices.length, 1);
  messenger.sendNotice = () => new Promise(() => {});
  file("broken", 0);
  const startedAt = Date.now();
  await runtime.finishEvents(50);
  assert.ok(Date.now() - startedAt < 500);
});

void test("a stop waits for the notice about an edit that is refused just after it let the next event start", async () => {
  const { runtime, notices, threema, text, edit } = await setup();
  const { eventId, done } = text("1");
  await done;
  Object.defineProperty(threema, "connected", {
    get: async () => {
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      throw new Error("refused");
    }
  });
  edit(eventId, "2");
  await runtime.finishEvents(1_000);
  assert.equal(notices.length, 1);
});

void test("a stop waits for the messages that are waiting, but not for long", async () => {
  const { runtime, sent, file, text } = await setup({ mediaTimeoutMs: 300 });
  text("1");
  text("2");
  await runtime.finishEvents(1_000);
  assert.deepEqual(sent, ["1", "2"]);
  file("hanging", 60_000);
  text("3");
  const startedAt = Date.now();
  await runtime.finishEvents(50);
  assert.ok(Date.now() - startedAt < 500);
});

for (const kind of ["edit", "deletion"] as const) {
  void test(`a stop waits for the notice about an ${kind} that fails meanwhile, but not for long`, async () => {
    const { runtime, sent, notices, threema, text, edit, redact } = await setup();
    const original = text("1");
    await all(original);
    const change = () => (kind === "edit" ? edit(original.eventId, "2") : redact(original.eventId));
    const connection = Promise.withResolvers<void>();
    threema.connected = connection.promise;
    change();
    const next = text("next");
    setTimeout(() => connection.reject(new Error("the worker has ended")), 100);
    await runtime.finishEvents(1_000);
    assert.equal(notices.length, 1);
    assert.ok(sent.includes("next"), "the next event does not wait");
    await all(next);

    threema.connected = new Promise(() => {});
    change();
    const startedAt = Date.now();
    await runtime.finishEvents(50);
    assert.ok(Date.now() - startedAt < 500);
  });
}

void test("a stop waits for the answer to a message in a room without a chat", async () => {
  const { runtime, notices, logins, text } = await setup();
  const listLogins = logins.listUserLogins.bind(logins);
  logins.listUserLogins = async (user) => {
    await delay(30); // the database
    return await listLogins(user);
  };
  text("hello", { roomId: BOT_CHAT });
  await runtime.finishEvents(1_000);
  assert.equal(notices.length, 1);
});
