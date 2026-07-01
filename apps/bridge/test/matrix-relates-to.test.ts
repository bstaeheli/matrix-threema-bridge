import assert from "node:assert/strict";
import { test } from "node:test";
import { toRelatesTo } from "../src/matrix/MatrixAppServiceBridgeServer.js";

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
