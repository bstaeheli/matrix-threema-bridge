import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { inspect } from "node:util";
import { AppServiceTextMessageRouter } from "../src/matrix/AppServiceTextMessageRouter.js";
import { BridgeSessionManager } from "../src/session/BridgeSessionManager.js";
import { UnsentMessages, type UnsentMessagesOptions } from "../src/session/unsentMessages.js";
import { InMemoryBridgeStateStore } from "../src/storage/bridge-state.js";
import { InMemoryBridgeEventStore } from "../src/storage/events.js";
import { InMemoryUserLoginStore } from "../src/storage/InMemoryUserLoginStore.js";
import { InMemoryPortalStore } from "../src/storage/portals.js";
import type {
  MessageToSendAgain,
  ThreemaBridgeClient,
  UnsentMessage,
  UnsentMessageList
} from "../src/threema/ThreemaBridgeClient.js";
import { describeFailure } from "../src/userMessage.js";

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const TOO_OLD = 25 * HOUR; // to be sent again
const alice = { ownerMatrixUserId: "@alice:localhost", loginId: "alice" };
const bob = { ownerMatrixUserId: "@bob:localhost", loginId: "bob" };

async function setup() {
  const events = new InMemoryBridgeEventStore();
  const portalTime = { now: new Date(0) };
  const portals = new InMemoryPortalStore({ now: () => portalTime.now });
  const bridgeState = new InMemoryBridgeStateStore();
  const unsent: UnsentMessage[] = [];
  const notices: { roomId: string; body: string; transactionId: string }[] = [];
  const logged: unknown[][] = [];
  /** What the homeserver has. */
  const matrix = new Map<string, unknown>();
  const edits = new Map<string, unknown[]>();
  for (const login of [alice, bob]) {
    for (const contact of ["ECHOECHO", "SECOND02"]) {
      await portals.createPortal({
        ...login,
        threemaConversationId: `contact-${contact}`,
        matrixRoomId: `!${contact}:${login.loginId}`,
        conversationType: "direct"
      } as Parameters<InMemoryPortalStore["createPortal"]>[0]);
    }
  }
  const log = (...args: unknown[]) => void logged.push(args);
  const options = {
    events,
    portals,
    bridgeState,
    getEvent: async (_roomId: string, eventId: string): Promise<unknown> => matrix.get(eventId),
    getEdits: async (_roomId: string, eventId: string): Promise<unknown> => ({ chunk: edits.get(eventId) ?? [] }),
    getManagementRoom: async () => "!management",
    sendNotice: async (roomId: string, body: string, transactionId: string): Promise<void> =>
      void notices.push({ roomId, body, transactionId }),
    logger: { info: log, warn: log } as unknown as UnsentMessagesOptions["logger"],
    backlogTimeoutMs: 20,
    retryDelayMs: 1,
    matrixTimeoutMs: 1000,
    firstAnswersMs: 1000
  };
  /** Threema: what is sent again is confirmed at once, unless the test changes that. */
  const threema = {
    received: [] as string[],
    heldBack: [] as (readonly string[])[],
    isConfirming: true,
    isOnline: true,
    /** A chat that cannot be read. */
    unreadable: undefined as string | undefined
  };
  const sending = new Set<string>();
  const client = {
    waitForBacklogProcessed: async () => {},
    listUnsentMessages: async (): Promise<UnsentMessageList> => ({
      messages: unsent.filter(
        ({ messageId, conversationTag }) => !sending.has(messageId) && conversationTag !== threema.unreadable
      ),
      complete: threema.unreadable === undefined
    }),
    sendMessagesAgain: async (messages: readonly MessageToSendAgain[], heldBackIds: readonly string[]) => {
      threema.heldBack.push(heldBackIds);
      for (const { messageId, newText } of messages) {
        sending.add(messageId);
        if (!threema.isOnline) continue;
        await reporter.onSendingAgain("alice", messageId);
        threema.received.push(newText === undefined ? messageId : `${messageId} ${newText}`);
        if (threema.isConfirming) remove(messageId);
      }
    },
    deleteMessage: async ({ threemaMessageId }: { threemaMessageId: string }) => {
      threema.received.push(`delete ${threemaMessageId}`);
      remove(threemaMessageId);
    }
  };
  const remove = (id: string) =>
    void unsent.splice(
      unsent.findIndex(({ messageId }) => messageId === id),
      1
    );
  /** A message from Matrix that Threema has in its database, but never confirmed. */
  const leaveUnsent = async (messageId: string, ageMs = TOO_OLD, conversationTag = "contact-ECHOECHO") => {
    unsent.push({ conversationTag, messageId, createdAt: new Date(Date.now() - ageMs) });
    await events.recordEvent({
      ...alice,
      direction: "matrix-to-threema",
      matrixEventId: `$${messageId}`,
      threemaMessageId: messageId
    });
    matrix.set(`$${messageId}`, { sender: alice.ownerMatrixUserId, content: { msgtype: "m.text", body: "old" } });
  };
  const reporter = new UnsentMessages(options);
  let stop: (() => void) | undefined;
  const restart = async (login = alice) => {
    stop?.();
    sending.clear();
    stop = reporter.start(login, client);
    await delay(20);
  };
  const end = () => stop?.();
  return {
    events,
    portals,
    portalTime,
    reporter,
    bridgeState,
    unsent,
    notices,
    logged,
    options,
    matrix,
    edits,
    threema,
    client,
    leaveUnsent,
    restart,
    end
  };
}

const matrixError = (statusCode: number, errcode: string) => Object.assign(new Error(errcode), { statusCode, errcode });
const linksOf = (notices: readonly { body: string }[]) => notices.map(({ body }) => body.match(/\$\d+/g));

const state = (store: InMemoryBridgeStateStore) =>
  store.get(alice.ownerMatrixUserId, alice.loginId, "reported_unsent_messages");

void describe("messages that Threema never confirmed", () => {
  void test("are reported once, in one notice per chat, with time and link", async () => {
    const { unsent, notices, bridgeState, leaveUnsent, restart } = await setup();
    await leaveUnsent("1");
    await leaveUnsent("2");
    await leaveUnsent("3", TOO_OLD, "contact-SECOND02");
    unsent[0] = { ...unsent[0]!, createdAt: new Date(Math.floor(Date.now() / 60_000) * 60_000 - TOO_OLD) };
    const time = unsent[0].createdAt.toISOString();
    await restart();
    await restart();
    assert.equal(notices.length, 2);
    const [first, second] = notices;
    assert.equal(first?.roomId, "!ECHOECHO:alice");
    assert.ok(
      first.body.startsWith(
        "Threema never confirmed these messages, so they may not have arrived. The bridge does not send them again " +
          "by itself, because they are more than 24 hours old:\n" +
          `- ${time.slice(0, 10)} ${time.slice(11, 16)} UTC: https://matrix.to/#/!ECHOECHO:alice/$1\n- `
      ),
      first.body
    );
    assert.ok(first.body.endsWith("/$2\nCheck in the Threema app whether they arrived before you send them again."));
    assert.equal(second?.roomId, "!SECOND02:alice");
    assert.match(second.body, /^Threema never confirmed this message, so it may .* before you send it again\.$/s);
    assert.equal(await state(bridgeState), '["1","2","3"]');
    unsent.splice(0);
    await leaveUnsent("4");
    await restart();
    assert.equal(await state(bridgeState), '["4"]', "nothing is kept about messages that are gone");
  });

  void test("are all named, up to 50 per notice", async () => {
    for (const [count, expected] of [
      [50, [50]],
      [51, [50, 1]]
    ] as const) {
      const { notices, leaveUnsent, restart } = await setup();
      for (let i = 1; i <= count; i += 1) await leaveUnsent(String(i));
      await restart();
      await restart();
      const links = linksOf(notices);
      assert.deepEqual(
        links.map((ids) => ids?.length),
        expected
      );
      assert.equal(new Set(links.flat()).size, count);
      assert.equal(new Set(notices.map(({ transactionId }) => transactionId)).size, expected.length);
    }
  });

  void test("are only counted in the log if they are older than 7 days", async () => {
    const { notices, logged, bridgeState, leaveUnsent, restart } = await setup();
    await leaveUnsent("1", 7 * DAY + 1);
    await leaveUnsent("2", 7 * DAY - HOUR);
    await restart();
    await restart();
    assert.equal(notices.length, 1);
    assert.doesNotMatch(notices[0]!.body, /\$1$/m);
    assert.equal(await state(bridgeState), '["1","2"]');
    const counts = logged.filter(([, text]) => /too old/.test(String(text)));
    assert.deepEqual(counts, [
      [{ loginId: "alice", count: 1 }, "Threema never confirmed some messages that are too old for a notice"]
    ]);
  });

  void test("are left out if the user wrote them on the phone, or if they belong to another login", async () => {
    const { events, unsent, notices, leaveUnsent, restart } = await setup();
    unsent.push({ conversationTag: "contact-ECHOECHO", messageId: "8", createdAt: new Date() });
    unsent.push({ conversationTag: "contact-ECHOECHO", messageId: "9", createdAt: new Date() });
    await events.recordEvent({
      ...bob,
      direction: "threema-to-matrix",
      matrixEventId: "$mirrored",
      threemaMessageId: "9"
    });
    await leaveUnsent("1");
    await restart(bob);
    assert.deepEqual(notices, []);
  });

  void test("are looked up after the backlog, which can contain the confirmation, but not much later", async () => {
    const { unsent, client, notices, leaveUnsent, restart } = await setup();
    await leaveUnsent("1");
    await leaveUnsent("2");
    client.waitForBacklogProcessed = async () => void unsent.shift();
    await restart();
    assert.equal(notices.length, 1);
    assert.doesNotMatch(notices[0]!.body, /\$1$/m);
    await leaveUnsent("3");
    client.waitForBacklogProcessed = () => new Promise(() => {});
    await restart();
    await delay(40);
    assert.equal(notices.length, 2, "Threema is not connected");
  });

  void test("are reported later if the homeserver is away, with the same transaction ID", async () => {
    const { options, notices, bridgeState, leaveUnsent, restart } = await setup();
    const { sendNotice } = options;
    const tried: string[] = [];
    options.sendNotice = async (_roomId, _body, transactionId) => {
      tried.push(transactionId);
      throw Object.assign(new Error("404 page not found"), { statusCode: 404 }); // a proxy
    };
    await leaveUnsent("1");
    await restart();
    assert.ok(tried.length > 1);
    assert.equal(await state(bridgeState), undefined, "not done before the notice is in Matrix");
    options.sendNotice = sendNotice;
    await delay(100);
    assert.equal(notices.length, 1);
    assert.deepEqual(new Set(tried), new Set([notices[0]!.transactionId]));
    assert.equal(await state(bridgeState), '["1"]');
  });

  void test("are named in the management room if the chat refuses the notice or has no room", async () => {
    const { options, notices, bridgeState, leaveUnsent, restart } = await setup();
    const { sendNotice } = options;
    const tried: string[] = [];
    let isManagementRoomUp = false;
    options.sendNotice = async (roomId, body, transactionId) => {
      tried.push(roomId);
      if (roomId === "!ECHOECHO:alice") throw matrixError(403, "M_FORBIDDEN");
      if (roomId === "!management" && !isManagementRoomUp) throw matrixError(403, "M_FORBIDDEN");
      await sendNotice(roomId, body, transactionId);
    };
    await leaveUnsent("1");
    await leaveUnsent("2", TOO_OLD, "contact-SECOND02");
    await leaveUnsent("3", HOUR, "contact-NOROOM00");
    await restart();
    assert.deepEqual(tried.toSorted(), ["!ECHOECHO:alice", "!SECOND02:alice", "!management", "!management"]);
    assert.equal(await state(bridgeState), '["2"]');
    isManagementRoomUp = true;
    await restart();
    await restart();
    assert.deepEqual(
      notices.map(({ roomId }) => roomId),
      ["!SECOND02:alice", "!management", "!management"]
    );
    const bodies = notices.slice(1).map(({ body }) => body);
    assert.ok(bodies.some((body) => body.includes("https://matrix.to/#/!ECHOECHO:alice/$1\n")));
    assert.ok(bodies.some((body) => body.includes("UTC: in the chat with NOROOM00, which has no room any more\n")));
    assert.equal(new Set(notices.map(({ transactionId }) => transactionId)).size, 3);
  });

  void test("have no link if they are in an earlier room of the chat", async () => {
    const { portals, portalTime, options, notices, leaveUnsent, restart } = await setup();
    const { getEvent } = options;
    options.getEvent = async (roomId, id) => {
      if (id === "$1") throw matrixError(404, "M_NOT_FOUND"); // it is not in this room
      return await getEvent(roomId, id);
    };
    await leaveUnsent("1", HOUR);
    const { ownerMatrixUserId, loginId } = alice;
    const threemaConversationId = "contact-ECHOECHO";
    await portals.deletePortal(ownerMatrixUserId, loginId, threemaConversationId);
    portalTime.now = new Date();
    await portals.createPortal({ ...alice, threemaConversationId, matrixRoomId: "!new", conversationType: "direct" });
    await restart();
    assert.equal(notices[0]?.roomId, "!new");
    assert.match(notices[0].body, /UTC: in an earlier room of this chat\nCheck/);
  });

  void test("have the same notice after a restart, if its answer was lost, and are not sent again", async () => {
    const { reporter, options, notices, leaveUnsent, restart } = await setup();
    const { sendNotice } = options;
    const tried: string[][] = [];
    options.sendNotice = async (_roomId, body, transactionId) => {
      tried.push([transactionId, body]);
      throw new Error("no answer");
    };
    await leaveUnsent("1");
    await restart();
    options.sendNotice = sendNotice;
    await leaveUnsent("2");
    await restart();
    reporter.onMessageGivenUp("alice");
    await delay(20);
    assert.deepEqual(linksOf(notices), [["$1"], ["$2"]]);
    assert.deepEqual(new Set(tried.map(String)), new Set([String([notices[0]!.transactionId, notices[0]!.body])]));
  });

  for (const failing of ["Threema", "the database"]) {
    void test(`are reported although ${failing} fails once`, async () => {
      const { client, bridgeState, notices, leaveUnsent, restart } = await setup();
      await leaveUnsent("1");
      const { listUnsentMessages } = client;
      const get = bridgeState.get.bind(bridgeState);
      if (failing === "Threema") {
        client.listUnsentMessages = async () => {
          client.listUnsentMessages = listUnsentMessages;
          throw new Error("failed once");
        };
      } else {
        bridgeState.get = async () => {
          bridgeState.get = get;
          throw new Error("failed once");
        };
      }
      await restart();
      assert.equal(notices.length, 1);
    });
  }

  void test("are named as not sent if they were given up before anything was sent, once each", async () => {
    const { reporter, unsent, notices, leaveUnsent, restart } = await setup();
    await leaveUnsent("1");
    await restart();
    const giveUp = async (id: string, mayHaveArrived: boolean) => {
      await leaveUnsent(id);
      unsent.push({ ...unsent.pop()!, givenUp: { mayHaveArrived } });
    };
    await giveUp("2", false);
    await giveUp("3", true);
    reporter.onMessageGivenUp("alice");
    reporter.onMessageGivenUp("alice");
    reporter.onMessageGivenUp("bob");
    await delay(20);
    await restart();
    const texts = notices.map(({ body }) => body.replace(/\n- .*\//, "\n- ")).slice(1);
    assert.deepEqual(texts.toSorted(), [
      "The bridge could not send this message to Threema, and does not try it again:\n- $2\n" +
        "If you still want to send it, please do it again.",
      "Threema never confirmed this message, so it may not have arrived. The bridge does not send it again:\n- $3\n" +
        "Check in the Threema app whether it arrived before you send it again."
    ]);
  });

  void test("are reported although the bridge saves their event a moment later, but it does not look for ever", async () => {
    const { reporter, events, unsent, client, notices, restart } = await setup();
    await restart();
    let lookups = 0;
    const list = client.listUnsentMessages;
    client.listUnsentMessages = async () => {
      lookups += 1;
      if (lookups === 2) {
        const threemaMessageId = "1";
        await events.recordEvent({
          ...alice,
          direction: "matrix-to-threema",
          matrixEventId: "$1",
          threemaMessageId
        });
      }
      return await list();
    };
    const message = { conversationTag: "contact-ECHOECHO", createdAt: new Date(), givenUp: { mayHaveArrived: false } };
    unsent.push({ ...message, messageId: "1" }, { ...message, messageId: "unknown" });
    reporter.onMessageGivenUp("alice");
    await delay(50);
    assert.deepEqual([notices.length, lookups], [1, 3]);
  });

  void test("are not named twice if the homeserver took a notice without an answer and another one is given up", async () => {
    const { reporter, options, unsent, notices, leaveUnsent, restart, end } = await setup();
    const { sendNotice } = options;
    const taken = new Map<string, string>();
    let isAnswering = false;
    options.sendNotice = async (roomId, body, transactionId) => {
      if (!taken.has(transactionId)) await sendNotice(roomId, body, transactionId);
      taken.set(transactionId, body);
      if (!isAnswering) throw new Error("no answer");
    };
    await leaveUnsent("1");
    await restart();
    await leaveUnsent("2");
    unsent[1] = { ...unsent[1]!, givenUp: { mayHaveArrived: true } };
    reporter.onMessageGivenUp("alice");
    await delay(30);
    isAnswering = true;
    await delay(200);
    assert.deepEqual(
      notices.map(({ body }) => body.match(/\$\d/g)),
      [["$1"], ["$2"]]
    );
    assert.equal(unsent.length, 2);
    end();
  });

  void test("are not named while they are being deleted, nor a second time if the deletion fails", async () => {
    const { reporter, unsent, notices, leaveUnsent, restart, end } = await setup();
    await leaveUnsent("1");
    await restart();
    const [first] = unsent;
    unsent[0] = { ...first!, isBeingDeleted: true };
    await leaveUnsent("2");
    unsent[1] = { ...unsent[1]!, givenUp: { mayHaveArrived: true } };
    await leaveUnsent("3");
    unsent[2] = { ...unsent[2]!, givenUp: { mayHaveArrived: true }, isBeingDeleted: true };
    reporter.onMessageGivenUp("alice");
    await delay(20);
    unsent[0] = first!;
    reporter.onMessageGivenUp("alice");
    await delay(20);
    assert.deepEqual(
      notices.map(({ body }) => body.match(/\$\d/g)),
      [["$1"], ["$2"]]
    );
    end();
  });

  void test("are not reported by a session that has ended, nor twice if the next one starts meanwhile", async () => {
    const { options, client, notices, logged, leaveUnsent, restart, end } = await setup();
    await leaveUnsent("1");
    const { sendNotice } = options;
    const answer = Promise.withResolvers<void>();
    options.sendNotice = async (...args) => {
      await answer.promise;
      await sendNotice(...args);
    };
    await restart();
    await restart();
    assert.deepEqual(notices, []);
    answer.resolve();
    await delay(20);
    assert.equal(notices.length, 1);

    await leaveUnsent("2");
    options.sendNotice = async () => {
      throw new Error("the homeserver is away");
    };
    await restart();
    end();
    await delay(20);
    const count = logged.length;
    client.listUnsentMessages = () => assert.fail("the session has ended");
    options.sendNotice = sendNotice;
    await delay(20);
    assert.deepEqual([notices.length, logged.length], [1, count]);
  });
});

void describe("messages that the last session left unsent", () => {
  const redacted = { sender: alice.ownerMatrixUserId, content: {}, unsigned: { redacted_because: {} } };
  const attempts = (store: InMemoryBridgeStateStore) =>
    store.get(alice.ownerMatrixUserId, alice.loginId, "unsent_attempts");

  void test("are sent again, in one go and in order, without a notice", async () => {
    const { threema, notices, leaveUnsent, restart } = await setup();
    await leaveUnsent("1", 3 * HOUR);
    await leaveUnsent("2", 2 * HOUR, "contact-SECOND02");
    await leaveUnsent("3", HOUR);
    await restart();
    await restart();
    assert.deepEqual([threema.received, threema.heldBack, notices], [["1", "2", "3"], [[], []], []]);
  });

  void test("are sent again up to an age of 24 hours", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-30T12:00:00Z") });
    const { threema, notices, leaveUnsent, restart } = await setup();
    await leaveUnsent("1", DAY + 1);
    await leaveUnsent("2", DAY);
    await leaveUnsent("3", DAY - 1);
    await restart();
    assert.deepEqual([threema.received, linksOf(notices)], [["2", "3"], [["$1"]]]);
  });

  void test("are sent again if the clock was set back, and named if it was set forward", async (t) => {
    const { threema, notices, leaveUnsent, restart } = await setup();
    await leaveUnsent("1", -2 * DAY);
    await restart();
    assert.deepEqual([threema.received, notices], [["1"], []]);
    await leaveUnsent("2", 0);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 2 * DAY });
    await restart();
    assert.deepEqual([threema.received, linksOf(notices)], [["1"], [["$2"]]]);
  });

  void test("are deleted in Threema if they were deleted in Matrix, or left alone if they are too old", async () => {
    const { threema, notices, matrix, bridgeState, leaveUnsent, restart } = await setup();
    await leaveUnsent("1", TOO_OLD);
    await leaveUnsent("2", HOUR);
    await leaveUnsent("3", HOUR);
    matrix.set("$1", redacted);
    matrix.set("$2", redacted);
    await restart();
    await restart();
    assert.deepEqual([threema.received.toSorted(), notices], [["3", "delete 2"], []]);
    assert.equal(await state(bridgeState), '["1"]');
  });

  void test("have the text of the newest edit from their sender that is neither empty nor too long", async () => {
    const { threema, notices, edits, matrix, leaveUnsent, restart } = await setup();
    const edit = (body: string, origin_server_ts: number, sender = alice.ownerMatrixUserId) => ({
      sender,
      origin_server_ts,
      content: { "m.new_content": { body } }
    });
    for (const id of ["1", "2", "3"]) await leaveUnsent(id, HOUR);
    await leaveUnsent("4", TOO_OLD);
    edits.set("$1", [edit("newer", 2), edit("newest", 3), edit("new", 1)]);
    edits.set("$2", [edit("forged", 4, "@mallory:localhost")]);
    edits.set("$3", [edit(" \n", 3), edit("\u{1F600}".repeat(1751), 2), edit("fits", 1)]);
    edits.set("$4", [edit("too late", 1)]);
    await restart();
    assert.deepEqual([threema.received, linksOf(notices)], [["1 newest", "2", "3 fits"], [["$4"]]]);

    // An old homeserver has only the edit in the event.
    await leaveUnsent("5", HOUR);
    const event = matrix.get("$5") as object;
    matrix.set("$5", { ...event, unsigned: { "m.relations": { "m.replace": edit("bundled", 1) } } });
    edits.get = () => {
      throw matrixError(404, "M_UNRECOGNIZED");
    };
    await restart();
    assert.equal(threema.received.at(-1), "5 bundled");
  });

  for (const [name, answer] of [
    ["the 404 of a proxy", { statusCode: 404, body: "404 page not found" }],
    ["a refused token", matrixError(401, "M_UNKNOWN_TOKEN")],
    ["no answer", new Promise(() => {})]
  ] as const) {
    void test(`are held back after ${name}, and the others are sent`, async () => {
      const { threema, notices, options, matrix, logged, leaveUnsent, restart, end } = await setup();
      Object.assign(options, { matrixTimeoutMs: 10, firstAnswersMs: 2 });
      const { getEvent, getEdits } = options;
      for (const id of ["1", "2", "3", "4"]) await leaveUnsent(id, HOUR);
      const fail = async () => {
        throw await answer;
      };
      options.getEvent = async (roomId, id) => (id === "$1" || id === "$2" ? await fail() : await getEvent(roomId, id));
      options.getEdits = async (roomId, id) => (id === "$3" ? await fail() : await getEdits(roomId, id));
      await restart();
      assert.deepEqual([threema.received, threema.heldBack[0], notices], [["4"], ["1", "2", "3"], []]);
      const text = name === "the 404 of a proxy" ? /HTTP 404/ : name === "no answer" ? /no answer/ : /M_UNKNOWN_TOKEN/;
      assert.match(inspect(logged, { depth: 5 }), text);
      matrix.set("$2", redacted);
      Object.assign(options, { getEvent, getEdits });
      await delay(60);
      assert.deepEqual(threema.received.toSorted(), ["1", "3", "4", "delete 2"]);
      assert.deepEqual([threema.heldBack.at(-1), notices], [[], []]);
      end();
    });
  }

  void test("are named once they are too old if the homeserver never answers for them, but not before", async (t) => {
    for (const failing of ["getEvent", "getEdits"] as const) {
      t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
      const { threema, notices, options, bridgeState, leaveUnsent, restart, end } = await setup();
      Object.assign(options, { matrixTimeoutMs: 10, firstAnswersMs: 2, retryDelayMs: 5 });
      const read = options[failing];
      options[failing] = async (roomId, id) => {
        if (id === "$1") throw matrixError(500, "M_UNKNOWN");
        return await read(roomId, id);
      };
      await leaveUnsent("1", 23 * HOUR);
      await leaveUnsent("2", 23 * HOUR);
      await restart();
      assert.deepEqual([threema.received, threema.heldBack.at(-1), notices], [["2"], ["1"], []]);
      t.mock.timers.setTime(Date.now() + 2 * HOUR);
      await delay(40);
      assert.deepEqual([threema.received, threema.heldBack.at(-1), linksOf(notices)], [["2"], [], [["$1"]]]);
      assert.match(notices[0]!.body, /because it is more than 24 hours old/);
      t.mock.timers.setTime(Date.now() + 8 * DAY);
      await restart();
      assert.equal(notices.length, 1);
      assert.equal(await state(bridgeState), '["1"]');
      end();
      t.mock.timers.reset();
    }
  });

  void test("are not named while the homeserver may still answer that they were deleted", async () => {
    const { threema, notices, options, matrix, leaveUnsent, restart } = await setup();
    options.firstAnswersMs = 2;
    const { getEvent } = options;
    options.getEvent = async (...args) => {
      await delay(10);
      return await getEvent(...args);
    };
    await leaveUnsent("1", TOO_OLD);
    matrix.set("$1", redacted);
    await restart();
    await delay(20);
    assert.deepEqual([threema.received, threema.heldBack.at(-1), notices], [[], [], []]);
  });

  void test("are checked again at once if a new message waits", async () => {
    const { reporter, threema, options, leaveUnsent, restart } = await setup();
    options.retryDelayMs = 60_000;
    const { getEvent } = options;
    options.getEvent = () => Promise.reject(new Error("down"));
    await leaveUnsent("1", HOUR);
    await restart();
    options.getEvent = getEvent;
    await delay(20);
    assert.deepEqual(threema.received, []);
    reporter.onCheckNeeded("bob");
    reporter.onCheckNeeded("alice");
    await delay(20);
    assert.deepEqual(threema.received, ["1"]);
  });

  void test("are named if their event does not exist any more", async () => {
    const { threema, notices, options, leaveUnsent, restart } = await setup();
    const { getEvent } = options;
    options.getEvent = async (roomId, id) => {
      if (id === "$1") throw matrixError(404, "M_NOT_FOUND");
      if (id === "$2") throw matrixError(403, "M_FORBIDDEN");
      return await getEvent(roomId, id);
    };
    for (const id of ["1", "2", "3"]) await leaveUnsent(id, HOUR);
    await restart();
    assert.deepEqual([threema.received, linksOf(notices)], [["3"], [["$1", "$2"]]]);
    assert.match(notices[0]!.body, /may not have arrived\. The bridge does not send them again:\n/);
  });

  void test("are named after three attempts, and attempts without a connection do not count", async () => {
    const { threema, notices, bridgeState, leaveUnsent, restart } = await setup();
    await leaveUnsent("1", HOUR);
    threema.isConfirming = false;
    threema.isOnline = false;
    for (let i = 0; i < 4; i += 1) await restart();
    threema.isOnline = true;
    for (let i = 0; i < 3; i += 1) await restart();
    assert.deepEqual([threema.received.length, notices.length], [3, 0]);
    assert.equal(await attempts(bridgeState), '{"1":3}');
    await restart();
    await restart();
    assert.deepEqual([threema.received.length, linksOf(notices)], [3, [["$1"]]]);
  });

  void test("have no saved count any more once they are confirmed", async () => {
    const { bridgeState, leaveUnsent, restart } = await setup();
    await leaveUnsent("1", HOUR);
    await restart();
    assert.equal(await attempts(bridgeState), '{"1":1}');
    await restart();
    assert.equal(await attempts(bridgeState), "{}");
  });

  void test("are not sent again if they were given up, also after a restart, or are being deleted", async () => {
    const { reporter, unsent, threema, notices, leaveUnsent, restart } = await setup();
    await restart();
    for (const id of ["1", "2"]) await leaveUnsent(id, HOUR);
    const [first, second] = unsent;
    unsent[0] = { ...first!, givenUp: { mayHaveArrived: true } };
    unsent[1] = { ...second!, isBeingDeleted: true };
    reporter.onMessageGivenUp("alice");
    await delay(20);
    await restart();
    unsent[0] = first!;
    await restart();
    assert.deepEqual([threema.received, linksOf(notices)], [[], [["$1"]]]);
  });

  void test("are not sent again if they were given up or tried too often, also if their chat could not be read once", async () => {
    const { reporter, unsent, threema, notices, bridgeState, leaveUnsent, restart } = await setup();
    await restart();
    for (const id of ["1", "2"]) await leaveUnsent(id, HOUR);
    const [first] = unsent;
    unsent[0] = { ...first!, givenUp: { mayHaveArrived: true } };
    reporter.onMessageGivenUp("alice");
    await delay(20);
    unsent[0] = first!;
    for (let i = 0; i < 3; i += 1) await reporter.onSendingAgain("alice", "2");
    threema.unreadable = "contact-ECHOECHO";
    await restart();
    threema.unreadable = undefined;
    await restart();
    assert.deepEqual([threema.received, linksOf(notices)], [[], [["$1"], ["$2"]]]);
    assert.equal(await attempts(bridgeState), '{"2":3}');
  });

  void test("are not sent again if they were given up, also if the notice about that is not in Matrix yet", async () => {
    const { reporter, options, unsent, threema, notices, leaveUnsent, restart } = await setup();
    const { sendNotice } = options;
    options.sendNotice = () => Promise.reject(new Error("no answer"));
    await restart();
    await leaveUnsent("1", HOUR);
    const [message] = unsent;
    unsent[0] = { ...message!, givenUp: { mayHaveArrived: true } };
    reporter.onMessageGivenUp("alice");
    await delay(20);
    unsent[0] = message!;
    options.sendNotice = sendNotice;
    await restart();
    assert.deepEqual([threema.received, linksOf(notices)], [[], [["$1"]]]);
  });

  void test("are left alone if they are from the phone or belong to another login", async () => {
    const { events, unsent, threema, notices, leaveUnsent, restart } = await setup();
    const message = { conversationTag: "contact-ECHOECHO", createdAt: new Date() };
    unsent.push({ ...message, messageId: "8" }, { ...message, messageId: "9" });
    await events.recordEvent({
      ...alice,
      direction: "threema-to-matrix",
      matrixEventId: "$mirrored",
      threemaMessageId: "9"
    });
    await restart();
    unsent.splice(0);
    await leaveUnsent("1", HOUR);
    await restart(bob);
    assert.deepEqual([threema.received, threema.heldBack, notices], [[], [[], []], []]);
  });

  void test("are left to the next session if the current one ends before the homeserver has answered", async () => {
    const { threema, options, leaveUnsent, restart, end } = await setup();
    const { getEvent } = options;
    const answer = Promise.withResolvers<void>();
    options.getEvent = async (...args) => {
      await answer.promise;
      return await getEvent(...args);
    };
    await leaveUnsent("1", HOUR);
    await restart();
    end();
    answer.resolve();
    await delay(20);
    assert.deepEqual([threema.received, threema.heldBack], [[], []]);
    await restart();
    assert.deepEqual(threema.received, ["1"]);
  });

  void test("have their attempts counted one after the other", async () => {
    const { reporter, bridgeState, restart } = await setup();
    await restart();
    await Promise.all(["1", "2", "1"].map((id) => reporter.onSendingAgain("alice", id)));
    assert.equal(await attempts(bridgeState), '{"1":2,"2":1}');
  });
});

void test("neither new messages nor a stop wait for the notice about the old ones", async () => {
  const { events, portals, reporter, options, client, leaveUnsent } = await setup();
  await leaveUnsent("1");
  const logins = new InMemoryUserLoginStore({ profileRoot: "/unused" });
  await logins.createUserLogin(alice);
  await logins.updateUserLoginStatus(alice.loginId, "paired");
  let isNoticeSent = false;
  options.sendNotice = () => {
    isNoticeSent = true;
    return new Promise(() => {}); // the homeserver hangs
  };
  const sent: string[] = [];
  const threema = {
    ...client,
    hasIdentity: async () => true,
    loadExistingIdentity: async () => ({ profileDir: "" }),
    sendTextMessage: async ({ text }: { text: string }) => ({ threemaMessageId: `new ${sent.push(text)}` }),
    disconnect: async () => {}
  } as unknown as ThreemaBridgeClient;
  const manager = new BridgeSessionManager({
    logins,
    clientFactory: () => threema,
    onSessionStarting: async (login) => (started) => {
      const stop = reporter.start(login, started);
      return async () => stop();
    }
  });
  await manager.startStoredSessions();
  const router = new AppServiceTextMessageRouter({ portals, events, clients: manager });
  const write = (body: string) =>
    router.routeMatrixEvent({
      eventId: `$${body}`,
      roomId: "!ECHOECHO:alice",
      sender: alice.ownerMatrixUserId,
      content: { msgtype: "m.text", body }
    });
  await write("before the notice");
  await delay(20);
  assert.ok(isNoticeSent);
  await write("during the notice");
  assert.deepEqual(sent, ["before the notice", "during the notice"]);
  await manager.stopAllSessions();
});

// Bundled source text, not a module (see headless-runtime-backlog.test.ts).
const source = readFileSync(
  new URL("../src/threema/runtime/headless-backend-runtime.runtime.ts", import.meta.url),
  "utf8"
);

void describe("unsent messages in the runtime", () => {
  interface UnsentMessages {
    list(): UnsentMessageList;
    isLeftOver(message: unknown): boolean;
    deleteOwnMessage(conversation: unknown, messageId: string): Promise<void>;
    holdEdit(conversation: unknown, messageId: string, newText: string): boolean;
    sendAgain(
      getConversation: (tag: string) => unknown,
      messages: readonly MessageToSendAgain[],
      heldBackIds: readonly string[]
    ): void;
  }

  function setupRuntime(
    messages: readonly { id: bigint; ctx?: number; type?: string; view?: object }[],
    readChat = <T>(read: () => T): T => read(),
    onLost = () => {}
  ) {
    const steps: string[] = [];
    const stores = messages.map(({ id, ctx = 1, type = "text", view }) => {
      const message = {
        ctx,
        type,
        view: { id, createdAt: new Date(1000 - Number(id)), sentAt: undefined, ...view },
        controller: {
          uid: 1000n - id, // the higher the ID, the earlier it was saved
          sent: (sentAt: Date) => {
            steps.push(`sent ${id}`);
            Object.assign(message.view, { sentAt });
          },
          editMessage: {
            direct: ({ newText }: { newText: string }) => void steps.push(`store ${id} ${newText}`),
            fromLocal: async ({ newText }: { newText: string }) => void steps.push(`edit ${id} ${newText}`)
          }
        }
      };
      return { get: () => message };
    });
    const conversation = {
      get: () => ({
        controller: {
          receiver: () => ({ get: () => ({ controller: { notificationTag: "contact-ECHOECHO" } }) }),
          getAllMessages: () => ({ get: () => readChat(() => stores) }),
          getMessage: (id: bigint) => stores.find((store) => store.get().view.id === id),
          markMessageAsDeleted: {
            fromSync: (_: unknown, id: bigint) => void steps.push(`mark ${id}`),
            fromLocal: async (id: bigint) => void steps.push(`upstream ${id}`)
          }
        }
      })
    };
    class Delete {
      public readonly step: string;
      public constructor(
        _services: unknown,
        _receiver: unknown,
        store: { get(): { view: { id: bigint; sentAt?: Date } } }
      ) {
        const { id, sentAt } = store.get().view;
        this.step = `delete ${id}${sentAt === undefined ? "" : " as sent"}`;
      }
    }
    class Send {
      public readonly id: bigint;
      public constructor(_services: unknown, _receiver: unknown, store: { get(): { view: { id: bigint } } }) {
        this.id = store.get().view.id;
      }
    }
    const handle = {
      connectionManager: {
        _services: {
          taskManager: {
            schedule: async (task: Delete) => void steps.push(task.step)
          }
        }
      },
      model: { conversations: { getAll: () => ({ get: () => [conversation] }) } }
    };
    const code = /^ {4}function createUnsentMessages\(.*?^ {4}}$/ms.exec(source)?.[0];
    assert.ok(code);
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const create = new Function(
      "hlog",
      "OutgoingDeleteMessageTask",
      "OutgoingConversationMessageTask",
      `${code}\nreturn createUnsentMessages;`
    )(() => {}, Delete, Send) as (handle: unknown, guard: object, onLost: () => void) => UnsentMessages;
    const lost = new Map<bigint, { written: boolean }>();
    const sending = new Set<bigint>();
    const guard = {
      getLost: (id: bigint) => lost.get(id),
      isSending: (id: bigint) => sending.has(id),
      setHeldBack: (value: boolean) => void steps.push(value ? "hold" : "release"),
      sendAgain: ({ id }: Send) => {
        steps.push(`send ${id}`);
        sending.add(id);
      }
    };
    const unsent = create(handle, guard, onLost);
    const heldAtStart = steps.splice(0);
    const sendAgain = (messages: readonly { messageId: string; newText?: string }[], heldBackIds: string[] = []) =>
      unsent.sendAgain(
        () => conversation,
        messages.map((message) => ({ ...message, conversationTag: "contact-ECHOECHO" })),
        heldBackIds
      );
    return {
      unsent,
      lost,
      sending,
      conversation,
      steps,
      stores,
      heldAtStart,
      sendAgain,
      services: handle.connectionManager._services
    };
  }

  void test("lists own messages from before this start that are not sent, in the order in which they were saved", () => {
    const { unsent, stores, heldAtStart } = setupRuntime([
      { id: 1n },
      { id: 2n, view: { createdAt: new Date(Date.now() + HOUR) } }, // the clock was set back
      { id: 3n, ctx: 0 },
      { id: 4n, type: "deleted" },
      { id: 5n, view: { sentAt: new Date() } }
    ]);
    assert.deepEqual(
      unsent.list().messages.map(({ messageId }) => messageId),
      ["2", "1"]
    );
    assert.deepEqual(
      stores.map((store) => unsent.isLeftOver(store.get())),
      [true, true, false, false, false],
      "only these cannot be edited"
    );
    assert.deepEqual(heldAtStart, ["hold"]);
    assert.deepEqual(setupRuntime([{ id: 3n, ctx: 0 }]).heldAtStart, ["release"]);
  });

  void test("does not list messages of this session, unless they were given up", () => {
    const { unsent, lost, stores } = setupRuntime([{ id: 1n, view: { sentAt: new Date() } }]);
    const message = stores[0]!.get();
    Object.assign(message.view, { sentAt: undefined }); // like one that has just been written
    assert.deepEqual(unsent.list().messages, []);
    lost.set(1n, { written: false });
    assert.deepEqual(
      unsent.list().messages.map(({ givenUp }) => givenUp),
      [{ mayHaveArrived: false }]
    );
  });

  void test("sends again what the bridge names, with the new text and an edit for those who have the old one", () => {
    const { unsent, steps, sendAgain } = setupRuntime([{ id: 3n }, { id: 2n }, { id: 1n }]);
    sendAgain([{ messageId: "3" }, { messageId: "2", newText: "new" }], ["1"]);
    assert.deepEqual(steps.splice(0), ["send 3", "store 2 new", "send 2", "edit 2 new", "hold"]);
    assert.deepEqual(
      unsent.list().messages.map(({ messageId }) => messageId),
      ["1"]
    );
    sendAgain([{ messageId: "1" }, { messageId: "2" }]);
    assert.deepEqual(steps, ["send 1", "release"], "none twice");
  });

  void test("does not send again what was confirmed or deleted meanwhile, and goes on if one fails", async () => {
    const { unsent, conversation, stores, steps, sendAgain } = setupRuntime([
      { id: 4n },
      { id: 3n },
      { id: 2n },
      { id: 1n }
    ]);
    Object.assign(stores[0]!.get().view, { sentAt: new Date() });
    const deletion = unsent.deleteOwnMessage(conversation, "3");
    stores[2]!.get().controller.editMessage.direct = () => {
      throw new Error("failed");
    };
    sendAgain([{ messageId: "4" }, { messageId: "3" }, { messageId: "2", newText: "new" }, { messageId: "1" }]);
    await deletion;
    assert.deepEqual(steps, ["delete 3 as sent", "send 1", "release", "mark 3"]);
  });

  void test("the user is told about a message that cannot be prepared, and it is not sent after that", async () => {
    const { client, reporter, edits, notices, leaveUnsent, restart } = await setup();
    const view = { createdAt: new Date() };
    const { unsent, stores, steps, conversation } = setupRuntime(
      [
        { id: 2n, view },
        { id: 1n, view }
      ],
      undefined,
      () => reporter.onMessageGivenUp("alice")
    );
    client.listUnsentMessages = async () => unsent.list();
    client.sendMessagesAgain = async (...args) => unsent.sendAgain(() => conversation, ...args);
    await leaveUnsent("1");
    await leaveUnsent("2");
    const edit = { sender: alice.ownerMatrixUserId, content: { "m.new_content": { body: "new" } } };
    edits.set("$2", [edit]);
    stores[0]!.get().controller.editMessage.direct = () => {
      throw new Error("failed");
    };
    await restart();
    assert.deepEqual(linksOf(notices), [["$2"]]);
    assert.match(notices[0]!.body, /^Threema never confirmed this message, so it may not have arrived\./);
    await restart();
    assert.equal(notices.length, 1);
    assert.deepEqual(steps, ["send 1", "release", "release"]);
  });

  void test("keeps the edit of a message that is held back, until it is sent again or confirmed", () => {
    const { unsent, conversation, stores, steps, sendAgain } = setupRuntime([{ id: 3n }, { id: 2n }, { id: 1n }]);
    for (const id of ["3", "2", "1"]) assert.ok(unsent.holdEdit(conversation, id, "first"));
    assert.ok(unsent.holdEdit(conversation, "3", "second"));
    sendAgain([{ messageId: "3", newText: "older" }], ["2", "1"]);
    assert.deepEqual(steps.splice(0), ["store 3 second", "send 3", "edit 3 second", "hold"]);
    assert.ok(!unsent.holdEdit(conversation, "3", "third"), "sent as usual");
    Object.assign(stores[1]!.get().view, { sentAt: new Date() });
    sendAgain([]);
    assert.deepEqual(steps, ["edit 2 first", "release"], "1 is too old, for example");
    assert.ok(!unsent.holdEdit(conversation, "1", "second"));
  });

  void test("a message that was delivered or read counts as sent", () => {
    const date = new Date();
    const { unsent, steps } = setupRuntime([
      { id: 1n, view: { deliveredAt: date } },
      { id: 2n, view: { readAt: date } },
      { id: 3n, ctx: 0, view: { readAt: date } }
    ]);
    assert.deepEqual(unsent.list().messages, []);
    assert.deepEqual(steps, ["sent 1", "sent 2"], "so that it can be edited and deleted");
  });

  void test("a delivery that is confirmed only after the list was made counts too", () => {
    const { unsent, steps, stores } = setupRuntime([{ id: 1n }]);
    assert.equal(unsent.list().messages.length, 1);
    const message = stores[0]!.get();
    assert.equal(unsent.isLeftOver(message), true);
    Object.assign(message.view, { deliveredAt: new Date() });
    assert.equal(unsent.isLeftOver(message), false, "it can be edited");
    assert.deepEqual(steps, ["sent 1"]);
  });

  void test("a message that cannot be read does not hide the others of its chat", () => {
    const { unsent, stores } = setupRuntime([{ id: 1n }, { id: 2n }, { id: 3n }]);
    stores[1]!.get = () => {
      throw new Error("unreadable");
    };
    assert.deepEqual(
      unsent.list().messages.map(({ messageId }) => messageId),
      ["3", "1"]
    );
  });

  void test("the list is not complete if something could not be read, now or at the start", () => {
    const message = [{ id: 1n }];
    const fail = () => {
      throw new Error("unreadable");
    };
    const { unsent, stores, conversation } = setupRuntime(message);
    assert.equal(unsent.list().complete, true);
    const [store] = stores;
    const { get } = store!;
    store!.get = fail;
    assert.deepEqual(unsent.list(), { messages: [], complete: false });
    store!.get = get;
    assert.equal(unsent.list().complete, true);
    conversation.get = fail;
    assert.deepEqual(unsent.list(), { messages: [], complete: false });

    let isReadable = false;
    const { unsent: later } = setupRuntime(message, (read) => (isReadable ? read() : fail()));
    isReadable = true;
    assert.deepEqual(later.list(), { messages: [], complete: false }, "it is not known to be from before");
  });

  void test("lists what was given up in this session, and refuses its edits", () => {
    const { unsent, lost, sending, stores } = setupRuntime([{ id: 3n }, { id: 2n }, { id: 1n }]);
    lost.set(3n, { written: false });
    lost.set(2n, { written: true });
    sending.add(1n);
    assert.deepEqual(unsent.list().messages, [
      {
        conversationTag: "contact-ECHOECHO",
        messageId: "3",
        createdAt: new Date(997),
        givenUp: { mayHaveArrived: false }
      },
      {
        conversationTag: "contact-ECHOECHO",
        messageId: "2",
        createdAt: new Date(998),
        givenUp: { mayHaveArrived: true }
      }
    ]);
    assert.deepEqual(
      stores.map((store) => unsent.isLeftOver(store.get())),
      [true, true, false]
    );
  });

  void test("deletes own messages, also unsent ones, without upstream's deletion, which locks the chat", async () => {
    const { unsent, conversation, steps } = setupRuntime([
      { id: 1n },
      { id: 2n, view: { sentAt: new Date() } },
      { id: 3n, type: "deleted" },
      { id: 4n, ctx: 0 }
    ]);
    for (const id of ["1", "2", "3", "4", "5"]) await unsent.deleteOwnMessage(conversation, id);
    assert.deepEqual(steps, ["delete 1 as sent", "mark 1", "delete 2 as sent", "mark 2", "upstream 4", "upstream 5"]);
  });

  void test("deletes only once, if Matrix reports the deletion while Threema is not connected", async () => {
    const { unsent, conversation, steps } = setupRuntime([{ id: 1n }]);
    const deletions = [unsent.deleteOwnMessage(conversation, "1"), unsent.deleteOwnMessage(conversation, "1")];
    assert.deepEqual(
      unsent.list().messages.map(({ messageId, isBeingDeleted }) => [messageId, isBeingDeleted]),
      [["1", true]]
    );
    await Promise.all(deletions);
    assert.deepEqual(steps, ["delete 1 as sent", "mark 1"]);
  });

  void test("after a deletion that failed, the message is listed again and can be deleted", async () => {
    const { unsent, conversation, steps, services } = setupRuntime([{ id: 1n }]);
    const { schedule } = services.taskManager;
    services.taskManager.schedule = async () => {
      throw new Error("given up");
    };
    await assert.rejects(unsent.deleteOwnMessage(conversation, "1"), /^Error: given up$/);
    assert.equal(unsent.list().messages.length, 1);
    services.taskManager.schedule = schedule;
    await unsent.deleteOwnMessage(conversation, "1");
    assert.deepEqual(steps, ["delete 1 as sent", "mark 1"]);
  });
});

void test("the edit of a message that Threema does not have for sure has an answer that fits the notice", () => {
  assert.equal(
    describeFailure("edit", new Error("Message was never confirmed, so it cannot be changed: 1")),
    "Not changed in Threema. Threema never confirmed this message, so it may not have arrived."
  );
  assert.equal(
    describeFailure("reaction", new Error("Message was never sent, so it cannot be changed: 1")),
    "Your reaction was not sent to Threema. The bridge could not send this message to Threema."
  );
});
