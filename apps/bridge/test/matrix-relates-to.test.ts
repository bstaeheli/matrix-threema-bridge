import assert from "node:assert/strict";
import { test } from "node:test";
import type { WeakEvent } from "matrix-appservice-bridge";
import { toRelatesTo, toRuntimeEvent } from "../src/matrix/MatrixAppServiceBridgeServer.js";

void test("toRelatesTo extracts the nested m.in_reply_to.event_id of a rich reply", () => {
  const relatesTo = toRelatesTo({ "m.in_reply_to": { event_id: "$original" } });
  assert.equal(relatesTo?.inReplyToEventId, "$original");
});

void test("toRelatesTo leaves a reaction annotation unchanged (no inReplyToEventId)", () => {
  const relatesTo = toRelatesTo({ rel_type: "m.annotation", event_id: "$target", key: "👍" });
  assert.equal(relatesTo?.rel_type, "m.annotation");
  assert.equal(relatesTo?.event_id, "$target");
  assert.equal(relatesTo?.key, "👍");
  assert.equal(relatesTo?.inReplyToEventId, undefined);
});

void test("toRelatesTo returns undefined for non-object input", () => {
  assert.equal(toRelatesTo(undefined), undefined);
  assert.equal(toRelatesTo(null), undefined);
});

void test("toRuntimeEvent surfaces m.new_content.body and the m.replace relation of an edit", () => {
  const runtimeEvent = toRuntimeEvent({
    event_id: "$edit",
    room_id: "!room:localhost",
    sender: "@alice:localhost",
    type: "m.room.message",
    origin_server_ts: 0,
    content: {
      msgtype: "m.text",
      body: "* new text",
      "m.new_content": { msgtype: "m.text", body: "new text" },
      "m.relates_to": { rel_type: "m.replace", event_id: "$orig" }
    }
  } as unknown as WeakEvent);

  assert.equal(runtimeEvent?.content.newContentBody, "new text");
  assert.equal(runtimeEvent?.content.relatesTo?.rel_type, "m.replace");
  assert.equal(runtimeEvent?.content.relatesTo?.event_id, "$orig");
});

void test("toRuntimeEvent leaves newContentBody undefined for a normal message", () => {
  const runtimeEvent = toRuntimeEvent({
    event_id: "$msg",
    room_id: "!room:localhost",
    sender: "@alice:localhost",
    type: "m.room.message",
    origin_server_ts: 0,
    content: { msgtype: "m.text", body: "hello" }
  } as unknown as WeakEvent);

  assert.equal(runtimeEvent?.content.newContentBody, undefined);
});
