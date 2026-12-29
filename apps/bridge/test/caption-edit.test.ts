import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  MatrixAppServiceRoomService,
  type MatrixAppServiceIntent,
  type MatrixEventContent
} from "../src/matrix/MatrixAppServiceRuntime.js";
import { ThreemaIncomingTextRouter } from "../src/matrix/ThreemaIncomingTextRouter.js";
import { InMemoryBridgeEventStore } from "../src/storage/events.js";
import { InMemoryPortalStore } from "../src/storage/portals.js";
import { InMemoryRemoteUserStore } from "../src/storage/remote-users.js";
import type { IncomingThreemaEditEvent } from "../src/threema/ThreemaBridgeClient.js";

// The headless runtime is bundled source text, not an importable module (see its file header).
const source = readFileSync(
  new URL("../src/threema/runtime/headless-backend-runtime.runtime.ts", import.meta.url),
  "utf8"
);

type ReportedEdit = Pick<IncomingThreemaEditEvent, "newText" | "media">;

/** What the runtime reports for a message whose view changes from `before` to `after`. */
function reportedEdits(type: string, before: object, after: object, direction = 0): ReportedEdit[] {
  const match = /^ {6}function handleMessageStateChange\(.*?^ {6}}$/ms.exec(source);
  assert.ok(match);
  const edits: ReportedEdit[] = [];
  const scope: Record<string, unknown> = {
    wantsReactions: false,
    wantsReadReceipts: false,
    wantsOwnReadReceipts: false,
    wantsEdits: true,
    wantsDeletes: true,
    seenEditTimestamps: new Map(),
    reportedDeletedMessageIds: new Set(),
    resolveStateChangeSender: () => "ECHOECHO",
    options: {
      onIncomingEdit: ({ newText, media }: IncomingThreemaEditEvent) => void edits.push({ newText, media })
    }
  };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const handle = new Function(...Object.keys(scope), `${match[0]}\nreturn handleMessageStateChange;`)(
    ...Object.values(scope)
  ) as (tag: string, receiverType: number, model: object, messageId: string, isBaseline: boolean) => void;
  handle("contact-ECHOECHO", 0, { type, view: { direction, ...before } }, "1", true);
  handle("contact-ECHOECHO", 0, { type, view: { direction, lastEditedAt: new Date(), ...after } }, "1", false);
  return edits;
}

void test("runtime: an edited text message is reported without media", () => {
  assert.deepEqual(reportedEdits("text", { text: "old" }, { text: "new" }), [{ newText: "new", media: undefined }]);
});

for (const type of ["image", "file", "video", "audio"]) {
  void test(`runtime: the new caption of an edited ${type} message is reported with its file name`, () => {
    assert.deepEqual(reportedEdits(type, { caption: "old" }, { caption: "new", fileName: "a.bin" }), [
      { newText: "new", media: { fileName: "a.bin" } }
    ]);
  });
}

void test("runtime: a removed caption is reported as an empty text", () => {
  assert.deepEqual(reportedEdits("image", { caption: "old" }, {}), [{ newText: "", media: { fileName: undefined } }]);
});

void test("runtime: a caption edit of an own message is not reported", () => {
  assert.deepEqual(reportedEdits("image", { caption: "old" }, { caption: "new" }, 1), []);
});

const common = {
  ownerMatrixUserId: "@alice:localhost",
  loginId: "alice",
  threemaConversationId: "contact-ECHOECHO",
  senderThreemaIdentity: "ECHOECHO"
};
const image = { msgtype: "m.image", url: "mxc://localhost/image", info: { mimetype: "image/jpeg", size: 3 } };

function setup() {
  const sent: MatrixEventContent[] = [];
  const homeserver = {
    getEventContent: async (eventId: string): Promise<MatrixEventContent> => sent[Number(eventId.slice(1)) - 1]!
  };
  const intent: MatrixAppServiceIntent = {
    sendEvent: async (_roomId, _type, content) => ({ event_id: `$${sent.push(content)}` }),
    createRoom: async () => ({ room_id: "!room:localhost" }),
    uploadContent: async () => ({ content_uri: "mxc://localhost/image" }),
    getEventContent: (_roomId, eventId) => homeserver.getEventContent(eventId)
  };
  const router = new ThreemaIncomingTextRouter({
    portals: new InMemoryPortalStore(),
    remoteUsers: new InMemoryRemoteUserStore({ homeserverDomain: "localhost" }),
    matrixRooms: new MatrixAppServiceRoomService({
      intents: { getIntent: () => intent },
      botMatrixUserId: "@bot:localhost"
    }),
    events: new InMemoryBridgeEventStore()
  });
  return {
    sent,
    homeserver,
    router,
    bridgeImage: (names: { caption?: string; fileName?: string }) =>
      router.routeIncomingMedia({
        ...common,
        threemaMessageId: "1",
        media: { type: "image", mimeType: "image/jpeg", bytes: Buffer.from([1, 2, 3]), ...names }
      }),
    editCaption: (newText: string, fileName?: string) =>
      router.routeIncomingEdit({ ...common, targetThreemaMessageId: "1", newText, media: { fileName } })
  };
}

const fileName = "photo.jpg";

for (const { name, before, caption, expected } of [
  {
    name: "edited",
    before: { caption: "old", fileName },
    caption: "new",
    expected: { body: "new", filename: fileName }
  },
  { name: "added", before: { fileName }, caption: "new", expected: { body: "new", filename: fileName } },
  { name: "removed", before: { caption: "old", fileName }, caption: "", expected: { body: fileName } },
  // Clients show the body as a caption only if there is a file name, so an image without one gets one.
  {
    name: "edited and the image has no file name",
    before: { caption: "old" },
    caption: "new",
    expected: { body: "new", filename: "threema-media.jpeg" }
  },
  {
    name: "removed and the image has no file name",
    before: { caption: "old" },
    caption: "",
    expected: { body: "threema-media.jpeg" }
  }
] as const) {
  void test(`the image stays when its caption is ${name}`, async () => {
    const { sent, bridgeImage, editCaption } = setup();
    await bridgeImage(before);
    await editCaption(caption, "fileName" in before ? before.fileName : undefined);
    const content = { ...image, ...expected };
    assert.deepEqual(sent.slice(1), [
      { ...content, "m.new_content": content, "m.relates_to": { rel_type: "m.replace", event_id: "$1" } }
    ]);
  });
}

void test("repeated caption edits replace the original event in the order they were made", async () => {
  const { sent, homeserver, bridgeImage, editCaption } = setup();
  await bridgeImage({ caption: "old", fileName });
  const read = homeserver.getEventContent;
  let delayMs = 20; // the first edit takes longer than the second one
  homeserver.getEventContent = async (eventId) => {
    const ms = delayMs;
    delayMs = 0;
    await delay(ms);
    return read(eventId);
  };
  await Promise.all([editCaption("first", fileName), editCaption("second", fileName)]);
  assert.deepEqual(
    sent.slice(1).map((content) => [content["body"], content["m.relates_to"]]),
    ["first", "second"].map((body) => [body, { rel_type: "m.replace", event_id: "$1" }])
  );
});

void test("a caption edit is skipped and reported if the original event cannot be read", async () => {
  const { sent, homeserver, bridgeImage, editCaption } = setup();
  await bridgeImage({ caption: "old", fileName });
  homeserver.getEventContent = () => Promise.reject(new Error("M_NOT_FOUND"));
  await assert.rejects(editCaption("new", fileName), /M_NOT_FOUND/);
  homeserver.getEventContent = async () => ({}); // redacted
  await assert.rejects(editCaption("new", fileName), /original/);
  assert.equal(sent.length, 1);
});

void test("the notice for media that is gone stays when its caption is edited", async () => {
  const { sent, router, editCaption } = setup();
  const notice = "[Media unavailable: this image is no longer on the Threema server]";
  await router.routeIncomingText({ ...common, threemaMessageId: "1", text: `${notice}\nold` });
  await editCaption("new", fileName);
  await editCaption("", fileName);
  assert.deepEqual(
    sent.slice(1).map((content) => content["m.new_content"]),
    [`${notice}\nnew`, notice].map((body) => ({ msgtype: "m.text", body }))
  );
});

void test("the edit of a text message does not read the original event", async () => {
  const { sent, homeserver, router } = setup();
  homeserver.getEventContent = () => Promise.reject(new Error("must not be read"));
  await router.routeIncomingText({ ...common, threemaMessageId: "1", text: "old" });
  await router.routeIncomingEdit({ ...common, targetThreemaMessageId: "1", newText: "new" });
  assert.deepEqual(sent[1]?.["m.new_content"], { msgtype: "m.text", body: "new" });
});
