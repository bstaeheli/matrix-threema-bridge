import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

// Bundled source text, not a module (see headless-runtime-backlog.test.ts).
const source = readFileSync(
  new URL("../src/threema/runtime/headless-backend-runtime.runtime.ts", import.meta.url),
  "utf8"
);

const [CONNECTING, CONNECTED, DISCONNECTED] = [0, 3, 4];
export const TO_CHAT_SERVER = { type: 0 };
export const TO_MEDIATOR = { type: 1 };
export const CHAT_SERVER_UNREACHABLE = 4001;

export class ConnectionClosed extends Error {}
export class FileStorageError extends Error {
  public constructor(public readonly type: string) {
    super(type);
  }
}

export interface Handle {
  _write(message: object): Promise<void>;
}
interface QueuedTask {
  run(handle: object): Promise<unknown>;
}

export class Task {
  public constructor(
    protected readonly id: bigint,
    private readonly steps: (handle: Handle) => Promise<unknown>
  ) {}
  public async run(handle: Handle) {
    return await this.steps(handle);
  }
}
export class Message extends Task {
  public readonly view: { id: bigint; sentAt?: Date; deliveredAt?: Date } = { id: this.id };
  public type = "text";
  public readonly controller = { sent: (sentAt: Date) => void (this.view.sentAt = sentAt) };
  public readonly _messageModelStore = { get: () => this };
  public readonly _receiverModel = {
    controller: { conversation: () => ({ get: () => ({ controller: { getMessage: () => this._messageModelStore } }) }) }
  };
}
export class Deletion extends Task {
  public readonly _messageModelStore = { get: () => ({ view: { id: this.id } }) };
}
export class Edit extends Task {
  public readonly _messageId = this.id;
}
export class Reaction extends Task {
  public readonly _reactedMessageId = this.id;
}

/** Upstream's queue: one after the other, and a task that fails ends the connection and stays first. */
export function setup(times: object = {}) {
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
    hooks: object,
    times: object
  ) => {
    getLost: (id: bigint) => { written: boolean } | undefined;
    isSending: (id: bigint) => boolean;
    setHeldBack: (value: boolean) => void;
    sendAgain: (task: Message) => void;
    freeze: () => void;
  };

  const wire: string[] = [];
  let lostCount = 0;
  let checksNeeded = 0;
  const attempts: bigint[] = [];
  const backlog = Promise.withResolvers<void>();
  const manager = {
    _services: { taskManager },
    state: {
      subscribe: (f: (state: number) => void) => {
        subscriber = f;
        f(DISCONNECTED);
      }
    }
  };
  const hooks = {
    onLost: () => (lostCount += 1),
    onCheckNeeded: () => void (checksNeeded += 1),
    onSendingAgain: async (id: bigint): Promise<void> => void attempts.push(id)
  };
  const outgoing = guard(
    manager,
    { ...hooks, backlogProcessed: backlog.promise, onSendingAgain: (id: bigint) => hooks.onSendingAgain(id) },
    {
      pausesMs: [15, 15, 15, 15, 15, 15],
      maxWaitMs: 60_000,
      stableMs: 30,
      tickMs: 5,
      gateMs: 40,
      backlogMs: 200,
      saveMs: 50,
      ...times
    }
  );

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
    ...outgoing,
    hooks,
    attempts,
    checksNeeded: () => checksNeeded,
    endBacklog: () => backlog.resolve(),
    lostCount: () => lostCount,
    queued: () => queue.length,
    setBetween: (value: boolean) => void (isBetween = value)
  };
}

export async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; !condition(); i++) {
    assert.ok(i < 1000, "timeout");
    await delay(2);
  }
}
