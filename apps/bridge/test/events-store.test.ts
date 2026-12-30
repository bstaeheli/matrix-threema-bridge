import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryBridgeEventStore, type BridgeEventStore, type RecordBridgeEventInput } from "../src/storage/events.js";
import { SqlBridgeEventStore } from "../src/storage/SqlBridgeEventStore.js";
import { SqliteBridgeDatabase } from "../src/storage/SqliteBridgeDatabase.js";

interface StoreFixture {
  readonly store: BridgeEventStore;
  readonly close: () => Promise<void> | void;
}

async function withSqlStore(): Promise<StoreFixture> {
  const database = await SqliteBridgeDatabase.open(":memory:");
  await database.migrate();
  return {
    store: new SqlBridgeEventStore({ executor: database, dialect: "sqlite" }),
    close: () => database.close()
  };
}

function withInMemoryStore(): StoreFixture {
  return { store: new InMemoryBridgeEventStore(), close: () => undefined };
}

const implementations: Array<{ readonly name: string; readonly make: () => Promise<StoreFixture> | StoreFixture }> = [
  { name: "SqlBridgeEventStore", make: withSqlStore },
  { name: "InMemoryBridgeEventStore", make: withInMemoryStore }
];

for (const impl of implementations) {
  void test(`${impl.name}: hasEventForThreemaMessage is scoped by owner/login/direction`, async () => {
    const { store, close } = await impl.make();
    try {
      await store.recordEvent({
        ownerMatrixUserId: "@alice:localhost",
        loginId: "alice-login",
        direction: "threema-to-matrix",
        threemaMessageId: "tmid-1"
      });

      assert.equal(await store.hasEventForThreemaMessage("@alice:localhost", "alice-login", "tmid-1"), true);
      // Different owner does NOT match.
      assert.equal(await store.hasEventForThreemaMessage("@bob:localhost", "alice-login", "tmid-1"), false);
      // Different login does NOT match.
      assert.equal(await store.hasEventForThreemaMessage("@alice:localhost", "bob-login", "tmid-1"), false);
    } finally {
      await close();
    }
  });

  void test(`${impl.name}: an event can be recorded with its own time`, async () => {
    const { store, close } = await impl.make();
    try {
      const timestamp = new Date("2026-01-01T00:00:00.000Z");
      const login = { ownerMatrixUserId: "@alice:localhost", loginId: "alice-login" };
      await store.recordEvent({ ...login, direction: "threema-to-matrix", threemaMessageId: "1", timestamp });
      assert.deepEqual(await store.getLatestEventTimestamp(login.ownerMatrixUserId, login.loginId), timestamp);
    } finally {
      await close();
    }
  });

  void test(`${impl.name}: hasEventForMatrixMessage is scoped to matrix-to-threema`, async () => {
    const { store, close } = await impl.make();
    try {
      await store.recordEvent({
        ownerMatrixUserId: "@alice:localhost",
        loginId: "alice-login",
        direction: "matrix-to-threema",
        matrixEventId: "$evt-1"
      });

      assert.equal(await store.hasEventForMatrixMessage("@alice:localhost", "alice-login", "$evt-1"), true);
      assert.equal(await store.hasEventForMatrixMessage("@bob:localhost", "alice-login", "$evt-1"), false);
      assert.equal(await store.hasEventForMatrixMessage("@alice:localhost", "bob-login", "$evt-1"), false);
    } finally {
      await close();
    }
  });

  void test(`${impl.name}: recordEvent returns inserted:false on a duplicate claim`, async () => {
    const { store, close } = await impl.make();
    try {
      const first = await store.recordEvent({
        ownerMatrixUserId: "@alice:localhost",
        loginId: "alice-login",
        direction: "matrix-to-threema",
        matrixEventId: "$evt-1"
      });
      assert.deepEqual(first, { inserted: true });

      const second = await store.recordEvent({
        ownerMatrixUserId: "@alice:localhost",
        loginId: "alice-login",
        direction: "matrix-to-threema",
        matrixEventId: "$evt-1"
      });
      assert.deepEqual(second, { inserted: false });

      assert.equal((await store.listEvents()).length, 1, "duplicate not persisted twice");
    } finally {
      await close();
    }
  });

  void test(`${impl.name}: listUnfinishedSends finds the claims of a time without a Threema ID, newest first`, async () => {
    const { store, close } = await impl.make();
    try {
      const alice = { ownerMatrixUserId: "@alice:localhost", loginId: "alice-login" };
      const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second));
      const claims: [string, number, Partial<RecordBridgeEventInput>?][] = [
        ["$early", 9],
        ["$first", 10],
        ["$last", 20],
        ["$sent", 15, { threemaMessageId: "1" }],
        ["$mirrored", 15, { direction: "threema-to-matrix" }],
        ["$of bob", 15, { ownerMatrixUserId: "@bob:localhost" }],
        ["$other login", 15, { loginId: "other" }],
        ["$late", 21]
      ];
      for (const [matrixEventId, second, more] of claims) {
        const event = { ...alice, direction: "matrix-to-threema" as const, matrixEventId, timestamp: at(second) };
        await store.recordEvent({ ...event, ...more });
      }
      const list = () => store.listUnfinishedSends(alice.ownerMatrixUserId, alice.loginId, at(10), at(20));
      assert.deepEqual(await list(), ["$last", "$first"]);
      await store.attachThreemaMessageId(alice.ownerMatrixUserId, alice.loginId, "$last", "2");
      assert.deepEqual(await list(), ["$first"]);
    } finally {
      await close();
    }
  });

  void test(`${impl.name}: attachThreemaMessageId fills the outbound claim`, async () => {
    const { store, close } = await impl.make();
    try {
      await store.recordEvent({
        ownerMatrixUserId: "@alice:localhost",
        loginId: "alice-login",
        direction: "matrix-to-threema",
        matrixEventId: "$evt-1"
      });
      await store.attachThreemaMessageId("@alice:localhost", "alice-login", "$evt-1", "tmid-99");

      const events = await store.listEvents("@alice:localhost");
      assert.equal(events.length, 1);
      assert.equal(events[0]?.matrixEventId, "$evt-1");
      assert.equal(events[0]?.threemaMessageId, "tmid-99");
    } finally {
      await close();
    }
  });

  void test(`${impl.name}: releaseEvent deletes the matching claim`, async () => {
    const { store, close } = await impl.make();
    try {
      await store.recordEvent({
        ownerMatrixUserId: "@alice:localhost",
        loginId: "alice-login",
        direction: "matrix-to-threema",
        matrixEventId: "$evt-1"
      });
      assert.equal(await store.hasEventForMatrixMessage("@alice:localhost", "alice-login", "$evt-1"), true);

      await store.releaseEvent("@alice:localhost", "alice-login", { matrixEventId: "$evt-1" });
      assert.equal(await store.hasEventForMatrixMessage("@alice:localhost", "alice-login", "$evt-1"), false);
      assert.equal((await store.listEvents()).length, 0);
    } finally {
      await close();
    }
  });

  void test(`${impl.name}: an event that was mirrored from Threema cannot be claimed for sending`, async () => {
    const { store, close } = await impl.make();
    try {
      const login = { ownerMatrixUserId: "@alice:localhost", loginId: "alice-login" };
      const mirrored = {
        ...login,
        direction: "threema-to-matrix",
        matrixEventId: "$evt-1",
        threemaMessageId: "1"
      } as const;
      const claim = { ...login, direction: "matrix-to-threema", matrixEventId: "$evt-1" } as const;
      assert.deepEqual(await store.recordEvent(mirrored), { inserted: true });
      assert.deepEqual(await store.recordEvent(claim), { inserted: false });
      assert.deepEqual(await store.recordEvent({ ...claim, matrixEventId: "$evt-2" }), { inserted: true });
      assert.deepEqual(await store.recordEvent({ ...claim, loginId: "other-login" }), { inserted: true });

      // The other way round, the mapping is stored next to the claim, and it survives its release.
      assert.deepEqual(await store.recordEvent({ ...mirrored, matrixEventId: "$evt-2", threemaMessageId: "2" }), {
        inserted: true
      });
      await store.releaseEvent("@alice:localhost", "alice-login", { matrixEventId: "$evt-2" });
      assert.equal(await store.hasEventForMatrixMessage("@alice:localhost", "alice-login", "$evt-2"), false);
      assert.equal(await store.getMatrixEventIdForThreemaMessage("@alice:localhost", "alice-login", "2"), "$evt-2");
    } finally {
      await close();
    }
  });

  void test(`${impl.name}: releaseEvent by threemaMessageId deletes the matching claim`, async () => {
    const { store, close } = await impl.make();
    try {
      await store.recordEvent({
        ownerMatrixUserId: "@alice:localhost",
        loginId: "alice-login",
        direction: "threema-to-matrix",
        threemaMessageId: "tmid-1"
      });
      await store.releaseEvent("@alice:localhost", "alice-login", { threemaMessageId: "tmid-1" });
      assert.equal(await store.hasEventForThreemaMessage("@alice:localhost", "alice-login", "tmid-1"), false);
    } finally {
      await close();
    }
  });

  void test(`${impl.name}: counterpart lookups resolve a bridged message both directions`, async () => {
    const { store, close } = await impl.make();
    try {
      // A bridged outbound message: one row carries both ids after attach.
      await store.recordEvent({
        ownerMatrixUserId: "@alice:localhost",
        loginId: "alice-login",
        direction: "matrix-to-threema",
        matrixEventId: "$evt-1"
      });
      await store.attachThreemaMessageId("@alice:localhost", "alice-login", "$evt-1", "tmid-1");

      assert.equal(
        await store.getThreemaMessageIdForMatrixEvent("@alice:localhost", "alice-login", "$evt-1"),
        "tmid-1"
      );
      assert.equal(
        await store.getMatrixEventIdForThreemaMessage("@alice:localhost", "alice-login", "tmid-1"),
        "$evt-1"
      );
      // Scoping + unknown ids return undefined.
      assert.equal(await store.getThreemaMessageIdForMatrixEvent("@bob:localhost", "alice-login", "$evt-1"), undefined);
      assert.equal(
        await store.getMatrixEventIdForThreemaMessage("@alice:localhost", "alice-login", "unknown"),
        undefined
      );
    } finally {
      await close();
    }
  });

  void test(`${impl.name}: listEvents filters by owner`, async () => {
    const { store, close } = await impl.make();
    try {
      await store.recordEvent({
        ownerMatrixUserId: "@alice:localhost",
        loginId: "alice-login",
        direction: "threema-to-matrix",
        threemaMessageId: "tmid-a"
      });
      await store.recordEvent({
        ownerMatrixUserId: "@bob:localhost",
        loginId: "bob-login",
        direction: "threema-to-matrix",
        threemaMessageId: "tmid-b"
      });

      assert.equal((await store.listEvents()).length, 2, "no filter returns all");
      const aliceOnly = await store.listEvents("@alice:localhost");
      assert.equal(aliceOnly.length, 1);
      assert.equal(aliceOnly[0]?.threemaMessageId, "tmid-a");
    } finally {
      await close();
    }
  });
}
