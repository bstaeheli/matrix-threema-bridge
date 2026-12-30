import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { transformSync } from "esbuild";
import { patchConnectionEnd } from "../src/threema/HeadlessBackendRuntimeLoader.js";

// Bundled source text, not a module (see headless-runtime-backlog.test.ts).
const source = readFileSync(
  new URL("../src/threema/runtime/headless-backend-runtime.runtime.ts", import.meta.url),
  "utf8"
);

const [CONNECTING, CONNECTED, DISCONNECTED] = [0, 3, 4];
const TO_CHAT_SERVER = { type: 0 };
const TO_MEDIATOR = { type: 1 };
const CHAT_SERVER_UNREACHABLE = 4001;

class ConnectionClosed extends Error {}
class FileStorageError extends Error {
  public constructor(public readonly type: string) {
    super(type);
  }
}

interface Handle {
  _write(message: object): Promise<void>;
}
interface QueuedTask {
  run(handle: object): Promise<unknown>;
}

class Task {
  public constructor(
    protected readonly id: bigint,
    private readonly steps: (handle: Handle) => Promise<unknown>
  ) {}
  public async run(handle: Handle) {
    return await this.steps(handle);
  }
}
class Message extends Task {
  public readonly view: { id: bigint; sentAt?: Date; deliveredAt?: Date } = { id: this.id };
  public type = "text";
  public readonly controller = { sent: (sentAt: Date) => void (this.view.sentAt = sentAt) };
  public readonly _messageModelStore = { get: () => this };
  public readonly _receiverModel = {
    controller: { conversation: () => ({ get: () => ({ controller: { getMessage: () => this._messageModelStore } }) }) }
  };
}
class Deletion extends Task {
  public readonly _messageModelStore = { get: () => ({ view: { id: this.id } }) };
}
class Edit extends Task {
  public readonly _messageId = this.id;
}
class Reaction extends Task {
  public readonly _reactedMessageId = this.id;
}

/** Upstream's queue: one after the other, and a task that fails ends the connection and stays first. */
function setup(times: object = {}) {
  let queue: { task: QueuedTask; done: PromiseWithResolvers<unknown> }[] = [];
  let wake = () => {};
  let isBetween = false;
  let subscriber: (state: number) => void = () => {};
  const setState = (state: number) => subscriber(state);
  const put = async (task: QueuedTask): Promise<unknown> => {
    const done = Promise.withResolvers<unknown>();
    queue.push({ task, done });
    wake();
    return await done.promise;
  };
  const taskManager = {
    schedule: (task: QueuedTask): Promise<unknown> => {
      if (isBetween) throw new Error("the queue has ended");
      return put(task);
    }
  };
  const code = /^ {4}function guardOutgoingTasks\(.*?^ {4}}$/ms.exec(source)?.[0];
  assert.ok(code);
  const scope = {
    hlog: () => {},
    ConnectionClosed,
    FileStorageError,
    OutgoingConversationMessageTask: Message,
    OutgoingDeleteMessageTask: Deletion,
    OutgoingEditMessageTask: Edit,
    OutgoingMessageReactionTask: Reaction
  };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const guard = new Function(...Object.keys(scope), `${code}\nreturn guardOutgoingTasks;`)(...Object.values(scope)) as (
    manager: object,
    onLost: () => void,
    times: object
  ) => { getLost: (id: bigint) => { written: boolean } | undefined };

  const wire: string[] = [];
  let lostCount = 0;
  const manager = {
    _services: { taskManager },
    state: {
      subscribe: (f: (state: number) => void) => {
        subscriber = f;
        f(DISCONNECTED);
      }
    }
  };
  const { getLost } = guard(manager, () => (lostCount += 1), {
    pausesMs: [15, 15, 15, 15, 15, 15],
    maxWaitMs: 60_000,
    stableMs: 30,
    tickMs: 5,
    ...times
  });

  /** `login`: undefined if the servers accept it at once. */
  function connect(login: Promise<void> = Promise.resolve()) {
    const subscribers = new Set<(info: { code: number }) => void>();
    const abort = {
      aborted: false,
      subscribe: (f: (info: { code: number }) => void) => {
        subscribers.add(f);
        return () => subscribers.delete(f);
      }
    };
    const ended = Promise.withResolvers<never>();
    ended.promise.catch(() => {});
    const end = (code = 1006) => {
      if (abort.aborted) return;
      abort.aborted = true;
      for (const f of subscribers) f({ code });
      ended.reject(new ConnectionClosed("ended"));
      setState(DISCONNECTED);
    };
    const handle = {
      abort,
      controller: { csp: { authenticated: login }, d2m: { authenticated: Promise.resolve() } },
      ended: ended.promise,
      _write: async () => {
        if (abort.aborted) throw new ConnectionClosed("ended");
      }
    };
    setState(CONNECTING);
    void login.then(() => abort.aborted || setState(CONNECTED));
    let error: unknown;
    const mine = [...queue]; // a copy, as in upstream
    queue = mine;
    void (async () => {
      try {
        for (;;) {
          while (mine.length === 0)
            await Promise.race([new Promise<void>((resolve) => (wake = resolve)), ended.promise]);
          const { task, done } = mine[0]!;
          const result = await task.run(handle);
          mine.shift();
          done.resolve(result);
        }
      } catch (err) {
        error = err;
        end();
      }
    })();
    return { end, error: () => error, isOpen: () => !abort.aborted, subscribers };
  }

  const send = (name: string) => async (handle: Handle) => {
    await handle._write(TO_MEDIATOR);
    await handle._write(TO_CHAT_SERVER);
    wire.push(name);
  };
  const message = (id: bigint, steps = send(`message ${id}`)): Message => {
    const task: Message = new Message(id, async (handle) => {
      await steps(handle);
      task.view.sentAt = new Date();
    });
    return task;
  };
  return {
    schedule: (task: QueuedTask) => taskManager.schedule(task),
    connect,
    send,
    message,
    wire,
    getLost,
    lostCount: () => lostCount,
    queued: () => queue.length,
    setBetween: (value: boolean) => void (isBetween = value)
  };
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; !condition(); i++) {
    assert.ok(i < 1000, "timeout");
    await delay(2);
  }
}

const refuse = async () => {
  throw new Error("HTTP 503");
};

void describe("an outgoing message that fails", () => {
  void test("without a connection problem does not hold up the others, also before the login", async () => {
    const { schedule, connect, message, wire, lostCount, getLost, queued } = setup();
    let attempts = 0;
    const file = schedule(
      message(1n, async () => {
        attempts += 1;
        await refuse();
      })
    );
    void schedule(message(2n));
    const login = Promise.withResolvers<void>();
    const connection = connect(login.promise);
    await delay(10);
    assert.equal(attempts, 1);
    login.resolve();
    await until(() => wire.includes("message 2"));
    await assert.rejects(file, /HTTP 503/);
    assert.deepEqual(wire, ["message 2"]);
    assert.equal(attempts, 1 + 7, "one before the login, which does not count, and then all the others");
    assert.deepEqual([lostCount(), getLost(1n), queued()], [1, { written: false }, 0]);
    assert.ok(connection.isOpen());
  });

  void test("is given up at once if its file is missing", async () => {
    const { schedule, connect, message, lostCount } = setup();
    let attempts = 0;
    const file = schedule(
      message(1n, async () => {
        attempts += 1;
        throw new FileStorageError("not-found");
      })
    );
    connect();
    await assert.rejects(file, FileStorageError);
    assert.deepEqual([attempts, lostCount()], [1, 1]);
  });

  void test("for a short time is sent once, and nothing is reported", async () => {
    const { schedule, connect, message, send, wire, lostCount } = setup();
    let attempts = 0;
    const file = schedule(message(1n, async (handle) => await (++attempts < 3 ? refuse() : send("file")(handle))));
    connect();
    await file;
    await delay(30);
    assert.deepEqual([wire, attempts, lostCount()], [["file"], 3, 0]);
  });

  void test("uses up no attempt while there is no connection", async () => {
    const { schedule, connect, message, lostCount } = setup();
    let attempts = 0;
    void schedule(
      message(1n, async () => {
        attempts += 1;
        await refuse();
      })
    ).catch(() => {});
    connect().end();
    await delay(200);
    assert.deepEqual([attempts <= 1, lostCount()], [true, 0]);
  });
});

void describe("a message whose connection ends", () => {
  /** Like a server that ends the connection because of this message. */
  function setupEnding(times?: object) {
    const s = setup(times);
    let current: ReturnType<typeof s.connect> | undefined;
    let connections = 0;
    let running = true;
    const ending = async (handle: Handle & { ended?: Promise<never> }) => {
      await handle._write(TO_CHAT_SERVER);
      s.wire.push("bad");
      current?.end();
      await handle.ended;
    };
    const go = async () => {
      while (running) {
        if (!current?.isOpen()) {
          connections += 1;
          current = s.connect();
        }
        await delay(2);
      }
    };
    void go();
    return { ...s, ending, connections: () => connections, stop: () => void (running = false) };
  }

  void test("leaves the queue after the third time, then each attempt costs one connection", async (t) => {
    const { schedule, message, ending, wire, connections, lostCount, getLost, stop } = setupEnding();
    t.after(stop);
    const bad = schedule(message(1n, ending));
    await schedule(message(2n));
    assert.deepEqual([wire, connections()], [["bad", "bad", "bad", "message 2"], 4]);
    await assert.rejects(bad, /connection ended/);
    assert.equal(wire.filter((name) => name === "bad").length, 3 + 4);
    assert.deepEqual([lostCount(), getLost(1n)], [1, { written: true }]);
  });

  void test("is tried again alone, and only on a connection that has lasted", async (t) => {
    const { schedule, message, ending, wire, connections, stop } = setupEnding({ stableMs: 80 });
    t.after(stop);
    const times: number[] = [];
    const results = [1n, 2n].map((id) =>
      schedule(
        message(id, async (handle) => {
          times.push(Date.now());
          await ending(handle);
        })
      )
    );
    await schedule(message(3n));
    assert.equal(connections(), 7);
    await Promise.allSettled(results);
    assert.equal(times.length, 2 * (3 + 4));
    const pauses = times.slice(6).map((time, i) => time - times[i + 5]!);
    assert.ok(Math.min(...pauses) >= 75, `one per connection, each after 80 ms: ${pauses.join()}`);
    assert.equal(wire.filter((name) => name === "message 3").length, 1);
  });

  void test("does not use up its time while no server is reached", async (t) => {
    const { schedule, message, ending, connect, lostCount, queued, connections, stop } = setupEnding({
      stableMs: 1e6,
      maxWaitMs: 60
    });
    schedule(message(1n, ending)).catch(() => {});
    await until(() => connections() === 4 && queued() === 0);
    stop();
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    connect(new Promise(() => {})).end(); // no internet
    t.mock.timers.tick(120_000);
    const before = lostCount();
    await delay(150);
    assert.deepEqual([before, lostCount()], [0, 0]);
  });

  void test("is given up after the longest time if no connection lasts", async (t) => {
    const { schedule, message, ending, lostCount, stop } = setupEnding({ stableMs: 1e6, maxWaitMs: 60 });
    t.after(stop);
    await assert.rejects(schedule(message(1n, ending)), /connection ended/);
    assert.equal(lostCount(), 1);
  });

  void test("stays first in the queue if that happens once", async () => {
    const { schedule, connect, message, send, wire, lostCount } = setup();
    let connection = connect();
    const sent = schedule(
      message(1n, async (handle) => {
        await send("one")(handle);
        if (wire.length > 1) return;
        connection.end();
        await handle._write(TO_CHAT_SERVER);
      })
    );
    void schedule(message(2n));
    await until(() => !connection.isOpen());
    connection = connect();
    await sent;
    await until(() => wire.length === 3);
    assert.deepEqual([wire, lostCount()], [["one", "one", "message 2"], 0]);
  });

  void test("also counts if the task learns of it first", async () => {
    const { schedule, connect, message, wire } = setup();
    void schedule(
      message(1n, async (handle) => {
        await handle._write(TO_CHAT_SERVER);
        throw new ConnectionClosed("ended"); // upstream then ends the connection
      })
    );
    void schedule(message(2n));
    for (let i = 0; i < 4 && wire.length === 0; i++) {
      const connection = connect();
      await until(() => !connection.isOpen() || wire.length > 0);
    }
    assert.deepEqual(wire, ["message 2"]);
  });

  void test("is not the reason if the chat server ends it before the login", async () => {
    const { schedule, connect, message, wire, queued } = setup();
    void schedule(message(1n));
    void schedule(message(2n));
    for (let i = 0; i < 5; i++) {
      const connection = connect(new Promise(() => {}));
      await delay(2);
      connection.end(CHAT_SERVER_UNREACHABLE);
    }
    assert.equal(queued(), 2);
    connect();
    await until(() => wire.length === 2);
    assert.deepEqual(wire, ["message 1", "message 2"]);
  });

  void test("does not count as sent by the old connection, even if it still ends well there", async () => {
    const { schedule, connect, message, wire, queued } = setup();
    const answer = Promise.withResolvers<void>();
    const sent = schedule(
      message(1n, async () => {
        await answer.promise;
        wire.push("upload");
      })
    );
    const connection = connect();
    await delay(2);
    connection.end();
    answer.resolve();
    await sent;
    await delay(2);
    assert.equal(queued(), 1, "the next connection has it in its copy of the queue");
    void schedule(message(2n));
    connect();
    await until(() => wire.length === 2);
    assert.deepEqual([wire, queued()], [["upload", "message 2"], 0]);
  });

  void test("passes on an error for which upstream has to drop the device, also while the connection ends", async () => {
    for (const isClosing of [false, true]) {
      const { schedule, connect, message, lostCount, queued } = setup();
      const failure = Object.assign(new Error("unrecoverable"), { recoverability: { type: "unrecoverable" } });
      schedule(
        message(1n, async () => {
          await delay(2);
          if (isClosing) connection.end();
          throw failure;
        })
      ).catch(() => {});
      const connection = connect();
      await until(() => connection.error() !== undefined);
      assert.equal(connection.error(), failure);
      assert.deepEqual([queued(), lostCount()], [1, 0]);
    }
  });

  void test("and that fails after something was sent passes its error on and is tried later", async () => {
    const { schedule, connect, message, send, wire } = setup();
    let attempts = 0;
    const sent = schedule(
      message(1n, async (handle) => {
        await handle._write(TO_MEDIATOR);
        if (++attempts === 1) throw new Error("unexpected answer");
        await send("one")(handle);
      })
    );
    void schedule(message(2n));
    const connection = connect();
    await until(() => !connection.isOpen());
    const next = connect();
    await sent;
    assert.deepEqual([wire, attempts], [["message 2", "one"], 2]);
    assert.ok(next.isOpen());
    assert.equal(next.subscribers.size, 0);
  });
});

void describe("what refers to a message that waits", () => {
  void test("stays behind it, in order, also if it was queued before", async () => {
    const { schedule, connect, message, send, wire } = setup();
    let attempts = 0;
    void schedule(message(1n, async (handle) => await (++attempts < 3 ? refuse() : send("file")(handle))));
    void schedule(new Edit(1n, send("edit 1")));
    connect();
    void schedule(message(2n));
    await until(() => wire.includes("message 2"));
    void schedule(new Edit(1n, send("edit 2")));
    await schedule(new Reaction(1n, send("reaction")));
    assert.deepEqual(wire, ["message 2", "file", "edit 1", "edit 2", "reaction"]);
  });

  void test("is refused when the message is given up, and a deletion then needs nothing from Threema", async () => {
    const { schedule, connect, message, send, wire, lostCount } = setup();
    connect();
    const file = schedule(message(1n, refuse));
    const edit = schedule(new Edit(1n, send("edit")));
    await assert.rejects(file, /HTTP 503/);
    await assert.rejects(edit, /^Error: Message was never sent, /);
    await schedule(new Deletion(1n, send("deletion")));
    assert.deepEqual([wire, lostCount()], [[], 1]);
  });

  void test("is refused soon if it is an edit and the phone does not report its message as sent", async () => {
    const { schedule, connect } = setup();
    connect();
    let attempts = 0;
    const edit = new Edit(1n, async () => {
      attempts += 1;
      await refuse();
    });
    await assert.rejects(schedule(edit), /HTTP 503/);
    assert.equal(attempts, 1 + 3);
  });

  void test("goes on without an edit that is given up", async () => {
    const { schedule, connect, send, wire, lostCount } = setup();
    connect();
    const first = schedule(new Edit(1n, refuse));
    await schedule(new Edit(1n, send("edit 2"))).then(() => assert.rejects(first, /HTTP 503/));
    assert.deepEqual([wire, lostCount()], [["edit 2"], 0]);
  });

  for (const isQueuedBefore of [true, false]) {
    void test(`is not sent if the message is deleted ${isQueuedBefore ? "before it fails" : "while it waits"}`, async () => {
      const { schedule, connect, message, send, wire, queued, lostCount } = setup();
      let attempts = 0;
      const file = schedule(
        message(1n, async () => {
          attempts += 1;
          await refuse();
        })
      );
      const edit = schedule(new Edit(1n, send("edit")));
      if (!isQueuedBefore) {
        connect();
        await until(() => attempts === 1 && queued() === 0);
      }
      const deleted = schedule(new Deletion(1n, send("deletion")));
      if (isQueuedBefore) connect();
      await Promise.all([file, edit, deleted]);
      await delay(50);
      assert.deepEqual([wire, attempts, lostCount()], [[], 1, 0]);
    });
  }

  void test("is dropped by a deletion at once, also without a connection", async () => {
    const { schedule, connect, message, send, wire, queued } = setup();
    void schedule(message(1n, refuse));
    const connection = connect();
    await until(() => queued() === 0);
    connection.end();
    await schedule(new Deletion(1n, send("deletion")));
    assert.deepEqual(wire, []);
  });

  void test("is deleted in Threema if a recipient can have it", async () => {
    const { schedule, connect, message, send, wire } = setup();
    void schedule(
      message(1n, async (handle) => {
        await handle._write(TO_CHAT_SERVER);
        throw new Error("only some members");
      })
    );
    const connection = connect();
    await until(() => !connection.isOpen());
    connect();
    await schedule(new Deletion(1n, send("deletion")));
    await delay(50);
    assert.deepEqual(wire, ["deletion"]);
  });
});

void test("a message that Threema has confirmed meanwhile, or that is deleted, is not sent again", async () => {
  const { schedule, connect, message, wire } = setup();
  let attempts = 0;
  const fail = async () => {
    attempts += 1;
    await refuse();
  };
  const [delivered, deleted] = [message(1n, fail), message(2n, fail)];
  const results = [schedule(delivered), schedule(deleted)];
  connect();
  await until(() => attempts === 2);
  delivered.view.deliveredAt = new Date(5);
  deleted.type = "deleted";
  await Promise.all(results);
  assert.deepEqual([wire, attempts, delivered.view.sentAt], [[], 2, new Date(5)]);
});

void test("messages written between two connections are sent in order", async () => {
  const { schedule, connect, message, wire, setBetween } = setup();
  setBetween(true);
  void schedule(message(1n));
  setBetween(false);
  void schedule(message(2n));
  connect();
  void schedule(message(3n));
  await until(() => wire.length === 3);
  assert.deepEqual(wire, ["message 1", "message 2", "message 3"]);
});

void test("other tasks go to the queue unchanged", async () => {
  const { schedule, connect } = setup();
  connect();
  assert.equal(await schedule(new Task(1n, async () => "result") as unknown as QueuedTask), "result");
});

for (const file of ["csp/outgoing-csp-messages.ts", "manager.ts"]) {
  void test(`the end of the connection does not end the worker where upstream does not expect it: ${file}`, () => {
    const upstream = new URL("../../../vendor/threema-desktop/apps/desktop/src/common/", import.meta.url);
    const patched = patchConnectionEnd(readFileSync(new URL(`network/protocol/task/${file}`, upstream), "utf8"));
    const handler = /\.catch\((\(error: unknown\) => error instanceof .*)\);$/m.exec(patched)?.[1];
    assert.ok(handler);
    const { code } = transformSync(`return ${handler};`, { loader: "ts" });
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const onError = new Function("EndedConnection", "assertUnreachable", code)(ConnectionClosed, (error: Error) => {
      throw error;
    }) as (error: Error) => void;
    onError(new ConnectionClosed("ended"));
    assert.throws(() => onError(new Error("other")), /other/);
    assert.throws(() => patchConnectionEnd(patched), /no longer matches/);
  });
}
