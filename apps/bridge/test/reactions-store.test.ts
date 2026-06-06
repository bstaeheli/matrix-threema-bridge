import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryReactionStore, type ReactionKey, type ReactionStore } from "../src/storage/reactions.js";
import { SqlReactionStore } from "../src/storage/SqlReactionStore.js";
import { SqliteBridgeDatabase } from "../src/storage/SqliteBridgeDatabase.js";

interface StoreFixture {
  readonly store: ReactionStore;
  readonly close: () => Promise<void> | void;
}

async function withSqlStore(): Promise<StoreFixture> {
  const database = await SqliteBridgeDatabase.open(":memory:");
  await database.migrate();
  return {
    store: new SqlReactionStore({ executor: database, dialect: "sqlite" }),
    close: () => database.close()
  };
}

function withInMemoryStore(): StoreFixture {
  return { store: new InMemoryReactionStore(), close: () => undefined };
}

const implementations: Array<{ readonly name: string; readonly make: () => Promise<StoreFixture> | StoreFixture }> = [
  { name: "SqlReactionStore", make: withSqlStore },
  { name: "InMemoryReactionStore", make: withInMemoryStore }
];

const KEY: ReactionKey = {
  ownerMatrixUserId: "@alice:localhost",
  loginId: "alice-login",
  targetThreemaMessageId: "tmid-1",
  senderIdentity: "ECHOECHO",
  emoji: "👍"
};

for (const impl of implementations) {
  void test(`${impl.name}: recordReaction is insert-or-ignore on the content key`, async () => {
    const { store, close } = await impl.make();
    try {
      const first = await store.recordReaction({ ...KEY, direction: "threema-to-matrix" });
      assert.deepEqual(first, { inserted: true });

      const second = await store.recordReaction({ ...KEY, direction: "threema-to-matrix" });
      assert.deepEqual(second, { inserted: false }, "same content key is deduped");

      // A different emoji by the same sender on the same message is a distinct reaction.
      const other = await store.recordReaction({ ...KEY, emoji: "❤️", direction: "threema-to-matrix" });
      assert.deepEqual(other, { inserted: true });
    } finally {
      await close();
    }
  });

  void test(`${impl.name}: setMatrixReactionEventId + lookups`, async () => {
    const { store, close } = await impl.make();
    try {
      await store.recordReaction({ ...KEY, direction: "threema-to-matrix" });
      await store.setMatrixReactionEventId(KEY, "$reaction-1");

      const byContent = await store.findByContent(KEY);
      assert.equal(byContent?.matrixReactionEventId, "$reaction-1");
      assert.equal(byContent?.direction, "threema-to-matrix");

      const byEvent = await store.findByMatrixReactionEventId("@alice:localhost", "alice-login", "$reaction-1");
      assert.equal(byEvent?.targetThreemaMessageId, "tmid-1");
      assert.equal(byEvent?.emoji, "👍");

      // Scoping: a different owner does not resolve the event id.
      assert.equal(await store.findByMatrixReactionEventId("@bob:localhost", "alice-login", "$reaction-1"), undefined);
    } finally {
      await close();
    }
  });

  void test(`${impl.name}: deleteByContent removes the row`, async () => {
    const { store, close } = await impl.make();
    try {
      await store.recordReaction({ ...KEY, direction: "threema-to-matrix" });
      await store.deleteByContent(KEY);
      assert.equal(await store.findByContent(KEY), undefined);

      // After deletion the same content can be recorded again (re-apply after withdrawal).
      const reAdded = await store.recordReaction({ ...KEY, direction: "threema-to-matrix" });
      assert.deepEqual(reAdded, { inserted: true });
    } finally {
      await close();
    }
  });
}
