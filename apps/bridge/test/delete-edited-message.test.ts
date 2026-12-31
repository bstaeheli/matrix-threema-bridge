import assert from "node:assert/strict";
import { test } from "node:test";
import { createDeferredIntentProvider, type BridgeInstance } from "../src/matrix/createDeferredIntentProvider.js";
import { MatrixAppServiceRoomService } from "../src/matrix/MatrixAppServiceRuntime.js";
import { ThreemaIncomingTextRouter } from "../src/matrix/ThreemaIncomingTextRouter.js";
import { InMemoryBridgeEventStore } from "../src/storage/events.js";
import { InMemoryPortalStore } from "../src/storage/portals.js";
import { InMemoryRemoteUserStore } from "../src/storage/remote-users.js";

const ROOM = "!room:localhost";
const GHOST = "@threema_echoecho:localhost";
const common = {
  ownerMatrixUserId: "@alice:localhost",
  loginId: "alice",
  threemaConversationId: "contact-ECHOECHO",
  senderThreemaIdentity: "ECHOECHO"
};

interface Event {
  readonly event_id: string;
  readonly sender: string;
  content: Record<string, unknown>;
}

/** A homeserver with one room. Like Synapse, it returns no edits of a redacted event, and only pages of them. */
async function setup() {
  const timeline: Event[] = [];
  const redacted: string[] = [];
  /** How many more times redacting an event fails. */
  const failing = new Map<string, number>();
  /** Everything asked of the homeserver for the deletion, in order. */
  const calls: string[] = [];
  const hs = { readFailures: 0, readError: new Error("M_UNKNOWN"), sendMs: 0, requests: 0 };
  const targetOf = (event: Event) => (event.content["m.relates_to"] as { event_id?: string } | undefined)?.event_id;
  const send = (sender: string, content: Record<string, unknown>) => {
    const event_id = `$${timeline.length}/+:x`;
    timeline.push({ event_id, sender, content });
    return { event_id };
  };
  const client = {
    doRequest: async (method: string, path: string, qs: Record<string, string> | null, content: unknown) => {
      if (method === "PUT") return send(GHOST, content as Record<string, unknown>);
      hs.requests++;
      const [, room, target] = /^\/_matrix\/client\/v1\/rooms\/([^/]+)\/relations\/([^/]+)\/m\.replace$/.exec(path)!;
      assert.equal(decodeURIComponent(room!), ROOM);
      calls.push("read");
      if (hs.readFailures-- > 0) throw hs.readError;
      const eventId = decodeURIComponent(target!);
      const edits = redacted.includes(eventId)
        ? []
        : timeline.filter((e) => targetOf(e) === eventId && !redacted.includes(e.event_id));
      const from = Number(qs?.["from"] ?? 0);
      return { chunk: edits.slice(from, from + 2), ...(edits.length > from + 2 && { next_batch: String(from + 2) }) };
    },
    getEvent: async (_room: string, eventId: string) => timeline.find((e) => e.event_id === eventId),
    redactEvent: async (_room: string, eventId: string) => {
      calls.push(eventId);
      const failures = failing.get(eventId) ?? 0;
      failing.set(eventId, failures - 1);
      if (failures > 0) throw new Error("M_UNKNOWN");
      redacted.push(eventId);
    }
  };
  const intent = {
    ensureRegistered: async () => {},
    join: async () => {},
    sendStateEvent: async () => {},
    sendEvent: async (_room: string, _type: string, content: Record<string, unknown>) => {
      await new Promise((resolve) => setTimeout(resolve, hs.sendMs));
      return send(GHOST, content);
    },
    botSdkIntent: { underlyingClient: client }
  };
  const intents = createDeferredIntentProvider(() => ({ getIntent: () => intent }) as unknown as BridgeInstance);
  const portals = new InMemoryPortalStore();
  await portals.createPortal({ ...common, matrixRoomId: ROOM, conversationType: "direct" });
  const warnings: unknown[][] = [];
  const router = new ThreemaIncomingTextRouter({
    portals,
    remoteUsers: new InMemoryRemoteUserStore({ homeserverDomain: "localhost" }),
    matrixRooms: new MatrixAppServiceRoomService({ intents, botMatrixUserId: "@bot:localhost" }),
    events: new InMemoryBridgeEventStore(),
    redactionRetryDelayMs: 1,
    logger: { warn: (...args: unknown[]) => void warnings.push(args) }
  });
  const edit = (newText: string, media?: { fileName: string }) =>
    router.routeIncomingEdit({ ...common, targetThreemaMessageId: "1", newText, ...(media && { media }) });
  const remove = (mayLeaveEdits = false) =>
    router.routeIncomingDelete({ ...common, targetThreemaMessageId: "1", mayLeaveEdits });
  return { timeline, redacted, failing, calls, hs, send, warnings, router, edit, remove };
}

type Setup = Awaited<ReturnType<typeof setup>>;
const sendText = (t: Setup) => t.router.routeIncomingText({ ...common, threemaMessageId: "1", text: "secret" });
const ids = (t: Setup) => t.timeline.map((e) => e.event_id);

void test("deleting an edited message redacts all edits, then the original, whatever the number of pages", async () => {
  const t = await setup();
  await sendText(t);
  for (let i = 0; i < 5; i++) await t.edit(`secret ${i}`);
  await t.remove();
  assert.deepEqual([...t.redacted].sort(), ids(t).sort());
  assert.equal(t.redacted.at(-1), ids(t)[0], "the original comes last");
  assert.deepEqual(t.warnings, []);
});

void test("deleting an edited caption redacts the edit with the link to the file", async () => {
  const t = await setup();
  await sendText(t);
  t.timeline.at(-1)!.content = { msgtype: "m.image", body: "old", filename: "a.png", url: "mxc://x/y" };
  await t.edit("new", { fileName: "a.png" });
  assert.equal(t.timeline.at(-1)!.content["url"], "mxc://x/y");
  await t.remove();
  assert.deepEqual(t.redacted, [ids(t)[1], ids(t)[0]]);
});

void test("an edit that is still being sent when the deletion arrives is redacted too", async () => {
  const t = await setup();
  await sendText(t);
  t.hs.sendMs = 20;
  await Promise.all([t.edit("edited"), t.remove()]);
  assert.equal(t.timeline.length, 2);
  assert.deepEqual([...t.redacted].sort(), ids(t).sort());
});

void test("a failed redaction does not stop the others; the original waits for a repeat, unless edits may stay", async () => {
  const t = await setup();
  await sendText(t);
  await t.edit("secret 1");
  await t.edit("secret 2");
  t.failing.set(ids(t)[1]!, 4);
  await assert.rejects(t.remove());
  assert.deepEqual([t.redacted, t.warnings], [[ids(t)[2]], []]);
  await t.remove(true);
  assert.deepEqual(t.redacted, [ids(t)[2], ids(t)[0]]);
  assert.equal(t.warnings.length, 1);
  assert.doesNotMatch(JSON.stringify(t.warnings), /secret/);
});

void test("a short error is repeated once, before the original is redacted", async () => {
  const t = await setup();
  await sendText(t);
  await t.edit("secret 1");
  await t.edit("secret 2");
  const [original, first, second] = ids(t) as [string, string, string];
  t.hs.readFailures = 1;
  t.failing.set(first, 1).set(original, 1);
  await t.remove();
  assert.deepEqual(t.calls, ["read", "read", first, second, first, original, original]);
  assert.deepEqual([...t.redacted].sort(), ids(t).sort());
  assert.deepEqual(t.warnings, []);
});

void test("if the edits cannot be read, the original waits for a repeat, unless edits may stay", async () => {
  const t = await setup();
  await sendText(t);
  await t.edit("secret 1");
  t.hs.readFailures = 4;
  await assert.rejects(t.remove());
  assert.deepEqual([t.redacted, t.warnings], [[], []]);
  await t.remove(true);
  assert.deepEqual(t.redacted, [ids(t)[0]]);
  assert.equal(t.warnings.length, 1);
});

void test("if the homeserver refuses to list the edits, the original is redacted at once", async () => {
  const t = await setup();
  await sendText(t);
  t.hs.readFailures = 2;
  t.hs.readError = Object.assign(new Error("M_FORBIDDEN"), { errcode: "M_FORBIDDEN", statusCode: 403 });
  await t.remove();
  assert.deepEqual(t.redacted, [ids(t)[0]]);
  assert.equal(t.warnings.length, 1);
});

void test("a deletion fails if the original cannot be redacted", async () => {
  const t = await setup();
  await sendText(t);
  t.failing.set(ids(t)[0]!, 4);
  for (const mayLeaveEdits of [false, true]) await assert.rejects(t.remove(mayLeaveEdits), /M_UNKNOWN/);
});

void test("a message without edits is redacted as before, and nobody else's events are touched", async () => {
  const t = await setup();
  await sendText(t);
  t.send("@alice:localhost", { "m.relates_to": { rel_type: "m.replace", event_id: ids(t)[0] } });
  await t.remove();
  assert.deepEqual(t.redacted, [ids(t)[0]]);
  assert.deepEqual(t.warnings, []);
});
