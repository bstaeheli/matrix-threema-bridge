import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AppServiceTextMessageRouter } from "../src/matrix/AppServiceTextMessageRouter.js";
import { BridgeSessionManager } from "../src/session/BridgeSessionManager.js";
import { UnsentMessageReporter, type UnsentMessageReporterOptions } from "../src/session/unsentMessages.js";
import { InMemoryBridgeStateStore } from "../src/storage/bridge-state.js";
import { InMemoryBridgeEventStore } from "../src/storage/events.js";
import { InMemoryUserLoginStore } from "../src/storage/InMemoryUserLoginStore.js";
import { InMemoryPortalStore } from "../src/storage/portals.js";
import type { ThreemaBridgeClient, UnsentMessage } from "../src/threema/ThreemaBridgeClient.js";
import { describeFailure } from "../src/userMessage.js";

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const alice = { ownerMatrixUserId: "@alice:localhost", loginId: "alice" };
const bob = { ownerMatrixUserId: "@bob:localhost", loginId: "bob" };

async function setup() {
  const events = new InMemoryBridgeEventStore();
  const portals = new InMemoryPortalStore();
  const bridgeState = new InMemoryBridgeStateStore();
  const unsent: UnsentMessage[] = [];
  const notices: { roomId: string; body: string; transactionId: string }[] = [];
  const logged: unknown[][] = [];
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
    sendNotice: async (roomId: string, body: string, transactionId: string): Promise<void> =>
      void notices.push({ roomId, body, transactionId }),
    logger: { info: log, warn: log } as unknown as UnsentMessageReporterOptions["logger"],
    backlogTimeoutMs: 20,
    retryDelayMs: 1
  };
  const client = {
    waitForBacklogProcessed: async () => {},
    listUnsentMessages: async (): Promise<readonly UnsentMessage[]> => [...unsent]
  };
  /** A message from Matrix that Threema has in its database, but never confirmed. */
  const leaveUnsent = async (messageId: string, ageMs = HOUR, conversationTag = "contact-ECHOECHO") => {
    unsent.push({ conversationTag, messageId, createdAt: new Date(Date.now() - ageMs) });
    await events.recordEvent({
      ...alice,
      direction: "matrix-to-threema",
      matrixEventId: `$${messageId}`,
      threemaMessageId: messageId
    });
  };
  const reporter = new UnsentMessageReporter(options);
  let stop: (() => void) | undefined;
  const restart = async (login = alice) => {
    stop?.();
    stop = reporter.start(login, client);
    await delay(20);
  };
  const end = () => stop?.();
  return {
    events,
    portals,
    reporter,
    bridgeState,
    unsent,
    notices,
    logged,
    options,
    client,
    leaveUnsent,
    restart,
    end
  };
}

const state = (store: InMemoryBridgeStateStore) =>
  store.get(alice.ownerMatrixUserId, alice.loginId, "reported_unsent_messages");

void describe("messages that Threema never confirmed", () => {
  void test("are reported once, in one notice per chat, with time and link", async () => {
    const { unsent, notices, bridgeState, leaveUnsent, restart } = await setup();
    await leaveUnsent("1");
    await leaveUnsent("2");
    await leaveUnsent("3", HOUR, "contact-SECOND02");
    unsent[0] = { ...unsent[0]!, createdAt: new Date(Math.floor(Date.now() / 60_000) * 60_000 - HOUR) };
    const time = unsent[0].createdAt.toISOString();
    await restart();
    await restart();
    assert.equal(notices.length, 2);
    const [first, second] = notices;
    assert.equal(first?.roomId, "!ECHOECHO:alice");
    assert.ok(
      first.body.startsWith(
        "Threema never confirmed these messages, so they may not have arrived:\n" +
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

  void test("are named up to ten per notice", async () => {
    const { notices, leaveUnsent, restart } = await setup();
    for (let i = 1; i <= 12; i += 1) await leaveUnsent(String(i));
    await restart();
    assert.equal(notices.length, 1);
    const lines = notices[0]!.body.split("\n").filter((line) => line.startsWith("- "));
    assert.equal(lines.length, 11);
    assert.equal(lines[10], "- and 2 more");
    await restart();
    assert.equal(notices.length, 1);
  });

  void test("are only counted in the log if they are older than 7 days", async () => {
    const { notices, logged, bridgeState, leaveUnsent, restart } = await setup();
    await leaveUnsent("1", 8 * DAY);
    await leaveUnsent("2", 6 * DAY);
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

  void test("are not lost if one chat refuses the notice", async () => {
    const { options, notices, bridgeState, leaveUnsent, restart } = await setup();
    const { sendNotice } = options;
    let refused = 0;
    options.sendNotice = async (roomId, body, transactionId) => {
      if (roomId === "!SECOND02:alice") return await sendNotice(roomId, body, transactionId);
      refused += 1;
      throw Object.assign(new Error("not in the room"), { statusCode: 403, errcode: "M_FORBIDDEN" });
    };
    await leaveUnsent("1");
    await leaveUnsent("2", HOUR, "contact-SECOND02");
    await restart();
    assert.deepEqual([refused, notices.length], [1, 1], "not repeated in this session");
    assert.equal(await state(bridgeState), '["2"]');
    options.sendNotice = sendNotice;
    await restart();
    assert.deepEqual(
      notices.map(({ roomId }) => roomId),
      ["!SECOND02:alice", "!ECHOECHO:alice"]
    );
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
      "Threema never confirmed this message, so it may not have arrived:\n- $3\n" +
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
    await leaveUnsent("3");
    unsent[2] = { ...unsent[2]!, isBeingDeleted: true };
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
    list(): { conversationTag: string; messageId: string }[];
    isLeftOver(message: unknown): boolean;
    deleteOwnMessage(conversation: unknown, messageId: string): Promise<void>;
  }

  function setupRuntime(messages: readonly { id: bigint; ctx?: number; type?: string; view?: object }[]) {
    const steps: string[] = [];
    const stores = messages.map(({ id, ctx = 1, type = "text", view }) => {
      const message = {
        ctx,
        type,
        view: { id, createdAt: new Date(1000 - Number(id)), sentAt: undefined, ...view },
        controller: {
          sent: (sentAt: Date) => {
            steps.push(`sent ${id}`);
            Object.assign(message.view, { sentAt });
          }
        }
      };
      return { get: () => message };
    });
    const conversation = {
      get: () => ({
        controller: {
          receiver: () => ({ get: () => ({ controller: { notificationTag: "contact-ECHOECHO" } }) }),
          getAllMessages: () => ({ get: () => stores }),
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
    const create = new Function("hlog", "OutgoingDeleteMessageTask", `${code}\nreturn createUnsentMessages;`)(
      () => {},
      Delete
    ) as (handle: unknown, guard: { getLost: (id: bigint) => { written: boolean } | undefined }) => UnsentMessages;
    const lost = new Map<bigint, { written: boolean }>();
    const unsent = create(handle, { getLost: (id) => lost.get(id) });
    return { unsent, lost, conversation, steps, stores, services: handle.connectionManager._services };
  }

  void test("lists own messages from before this start that are not sent, oldest first", () => {
    const { unsent, stores } = setupRuntime([
      { id: 1n },
      { id: 2n },
      { id: 3n, ctx: 0 },
      { id: 4n, type: "deleted" },
      { id: 5n, view: { sentAt: new Date() } },
      { id: 6n, view: { createdAt: new Date(Date.now() + HOUR) } }
    ]);
    assert.deepEqual(unsent.list(), [
      { conversationTag: "contact-ECHOECHO", messageId: "2", createdAt: new Date(998) },
      { conversationTag: "contact-ECHOECHO", messageId: "1", createdAt: new Date(999) }
    ]);
    assert.deepEqual(
      stores.map((store) => unsent.isLeftOver(store.get())),
      [true, true, false, false, false, false],
      "only these cannot be edited"
    );
  });

  void test("a message that was delivered or read counts as sent", () => {
    const date = new Date();
    const { unsent, steps } = setupRuntime([
      { id: 1n, view: { deliveredAt: date } },
      { id: 2n, view: { readAt: date } },
      { id: 3n, ctx: 0, view: { readAt: date } }
    ]);
    assert.deepEqual(unsent.list(), []);
    assert.deepEqual(steps, ["sent 1", "sent 2"], "so that it can be edited and deleted");
  });

  void test("a delivery that is confirmed only after the list was made counts too", () => {
    const { unsent, steps, stores } = setupRuntime([{ id: 1n }]);
    assert.equal(unsent.list().length, 1);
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
      unsent.list().map(({ messageId }) => messageId),
      ["3", "1"]
    );
  });

  void test("lists what was given up in this session, and refuses its edits", () => {
    const createdAt = new Date(Date.now() + HOUR);
    const { unsent, lost, stores } = setupRuntime([
      { id: 1n, view: { createdAt } },
      { id: 2n, view: { createdAt } },
      { id: 3n, view: { createdAt } }
    ]);
    lost.set(1n, { written: false });
    lost.set(2n, { written: true });
    const message = { conversationTag: "contact-ECHOECHO", createdAt };
    assert.deepEqual(unsent.list(), [
      { ...message, messageId: "1", givenUp: { mayHaveArrived: false } },
      { ...message, messageId: "2", givenUp: { mayHaveArrived: true } }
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
      unsent.list().map(({ messageId, isBeingDeleted }) => [messageId, isBeingDeleted]),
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
    assert.equal(unsent.list().length, 1);
    services.taskManager.schedule = schedule;
    await unsent.deleteOwnMessage(conversation, "1");
    assert.deepEqual(steps, ["delete 1 as sent", "mark 1"]);
  });
});

void test("the edit of a message that was never sent has a clear answer", () => {
  const error = new Error("Message was never sent, so it cannot be edited: contact-ECHOECHO/1");
  assert.equal(
    describeFailure("edit", error),
    "Not changed in Threema. Threema never confirmed this message, so it may not have arrived."
  );
});
