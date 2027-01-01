import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ManagementCommandHandler } from "../src/management/ManagementCommandHandler.js";
import { BridgeSessionManager } from "../src/session/BridgeSessionManager.js";
import { SessionRefusedError } from "../src/session/sessionRefusal.js";
import { InMemoryUserLoginStore } from "../src/storage/InMemoryUserLoginStore.js";
import {
  PairingInProgressError,
  PairingStoppedError,
  WorkerStillRunningError
} from "../src/threema/ThreemaBridgeClient.js";
import type {
  IncomingThreemaMessageEvent,
  IncomingThreemaReactionEvent,
  IncomingThreemaReadReceiptEvent,
  PairingState,
  SentThreemaMessage
} from "../src/threema/ThreemaBridgeClient.js";
import type { ChildHandle, SpawnChildParams } from "../src/worker/ChildWorkerClient.js";
import { ChildWorkerClient, resolveWorkerForkTarget } from "../src/worker/ChildWorkerClient.js";
import type { ChildToParentMessage, ParentToChildMessage } from "../src/worker/ipc-protocol.js";

// ---------------------------------------------------------------------------
// FakeChild — an EventEmitter-based ChildHandle for unit tests.
// No real fork, no real backend.
// ---------------------------------------------------------------------------

class FakeChild extends EventEmitter implements ChildHandle {
  public readonly sentMessages: ParentToChildMessage[] = [];
  public killed = false;
  public pid: number | undefined;
  public killSignal: string | undefined;

  public send(msg: ParentToChildMessage): void {
    this.sentMessages.push(msg);
  }

  // Override on() to keep TypeScript happy with the ChildHandle overloads.
  // EventEmitter.on already satisfies the shape; the cast is just for TS.
  public on(event: "message", listener: (msg: ChildToParentMessage) => void): this;
  public on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  public on(event: "error", listener: (err: Error) => void): this;
  public on(event: string, listener: (...args: unknown[]) => void): this {
    return super.on(event, listener);
  }

  public readonly killSignals: string[] = [];
  /** When true, a SIGTERM makes the child exit on the next tick (like a real child). */
  public exitOnSigterm = false;

  public kill(signal?: string): void {
    this.killed = true;
    this.killSignal = signal;
    this.killSignals.push(signal ?? "SIGTERM");
    if (signal === "SIGTERM" && this.exitOnSigterm) {
      setImmediate(() => this.emit("exit", 0, "SIGTERM"));
    }
  }

  // Helpers for test driving.

  /** Simulate the child becoming ready. */
  public emitReady(): void {
    const msg: ChildToParentMessage = { kind: "event", type: "ready" };
    this.emit("message", msg);
  }

  /** Simulate a fatal boot error. */
  public emitFatal(message: string): void {
    const msg: ChildToParentMessage = { kind: "event", type: "fatal", error: { message } };
    this.emit("message", msg);
  }

  /** Simulate an incoming Threema message event. */
  public emitIncomingMessage(event: IncomingThreemaMessageEvent): void {
    const msg: ChildToParentMessage = { kind: "event", type: "incomingMessage", event };
    this.emit("message", msg);
  }

  /** Simulate an incoming Threema reaction event. */
  public emitIncomingReaction(event: IncomingThreemaReactionEvent): void {
    this.emit("message", { kind: "event", type: "incomingReaction", event } satisfies ChildToParentMessage);
  }

  /** Simulate an incoming Threema read receipt event. */
  public emitIncomingReadReceipt(event: IncomingThreemaReadReceiptEvent): void {
    this.emit("message", { kind: "event", type: "incomingReadReceipt", event } satisfies ChildToParentMessage);
  }

  /** Simulate a connection error event. */
  public emitConnectionError(message: string, name?: string): void {
    const msg: ChildToParentMessage = {
      kind: "event",
      type: "connectionError",
      error: name !== undefined ? { message, name } : { message }
    };
    this.emit("message", msg);
  }

  /** Simulate a pairing-state event. */
  public emitPairingState(state: PairingState): void {
    const msg: ChildToParentMessage = { kind: "event", type: "pairingState", state };
    this.emit("message", msg);
  }

  /** Simulate the child sending a response to an RPC request. */
  public replyOk(id: string, result: unknown): void {
    const msg: ChildToParentMessage = { kind: "response", id, ok: true, result } as ChildToParentMessage;
    this.emit("message", msg);
  }

  public replyError(id: string, message: string, name?: string): void {
    const msg: ChildToParentMessage = {
      kind: "response",
      id,
      ok: false,
      error: name !== undefined ? { message, name } : { message }
    };
    this.emit("message", msg);
  }
}

// ---------------------------------------------------------------------------
// Factory helper: builds a client with a FakeChild injected.
// Returns the client and a reference to the FakeChild for test driving.
// ---------------------------------------------------------------------------

interface FakeSetup {
  client: ChildWorkerClient;
  fakeChild: FakeChild;
  spawnedParams: SpawnChildParams[];
}

let profileCount = 0;

function makeClient(
  overrides: Partial<
    ConstructorParameters<typeof ChildWorkerClient>[0] & {
      onIncomingMessage?: (msg: IncomingThreemaMessageEvent) => void;
      onIncomingReaction?: (reaction: IncomingThreemaReactionEvent) => void;
      onIncomingReadReceipt?: (receipt: IncomingThreemaReadReceiptEvent) => void;
      onConnectionError?: (err: Error) => void;
    }
  > = {}
): FakeSetup {
  const fakeChild = new FakeChild();
  const spawnedParams: SpawnChildParams[] = [];

  const client = new ChildWorkerClient({
    loginId: "test-login",
    profileDir: `/fake/profile-${++profileCount}`, // most of the workers here never exit, which blocks their profile
    environment: "sandbox",
    startupTimeoutMs: 2_000, // fast timeout for tests
    disconnectTimeoutMs: 50,
    killGraceMs: 50,
    spawnChild: (params) => {
      spawnedParams.push(params);
      return fakeChild;
    },
    ...overrides
  });

  return { client, fakeChild, spawnedParams };
}

// ---------------------------------------------------------------------------
// Utility: capture the id of the most-recently sent RPC command.
// ---------------------------------------------------------------------------

function lastSentId(fakeChild: FakeChild): string {
  const last = fakeChild.sentMessages.at(-1) as (ParentToChildMessage & { id: string }) | undefined;
  assert.ok(last !== undefined, "expected at least one sent message");
  assert.ok("id" in last && typeof last.id === "string", "expected sent message to have a string id");
  return last.id;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

void test("loadExistingIdentity: forks with password in env and resolves on ready event", async () => {
  const { client, fakeChild, spawnedParams } = makeClient();

  const loadPromise = client.loadExistingIdentity({ keyStoragePassword: "super-secret" });

  // The child should have been spawned synchronously before the first tick.
  assert.equal(spawnedParams.length, 1, "exactly one child should be spawned");
  const spawnedEnv = spawnedParams[0]!.env;

  // Password is in env.
  assert.equal(spawnedEnv["THREEMA_KEY_STORAGE_PASSWORD"], "super-secret");
  assert.equal(spawnedEnv["BRIDGE_LOGIN_ID"], "test-login");
  assert.match(spawnedEnv["BRIDGE_PROFILE_DIR"]!, /^\/fake\/profile-/);
  assert.equal(spawnedEnv["BRIDGE_THREEMA_ENV"], "sandbox");

  // Password must NOT be in any sent IPC message.
  for (const msg of fakeChild.sentMessages) {
    const serialized = JSON.stringify(msg);
    assert.ok(!serialized.includes("super-secret"), "password must not appear in any IPC message");
  }

  // Emit the ready event — this should resolve the load promise.
  fakeChild.emitReady();
  const identity = await loadPromise;

  assert.match(identity.profileDir, /^\/fake\/profile-/);
});

void test("loadExistingIdentity: password never appears in IPC messages after ready", async () => {
  const { client, fakeChild } = makeClient();

  const loadPromise = client.loadExistingIdentity({ keyStoragePassword: "another-secret" });
  fakeChild.emitReady();
  await loadPromise;

  // Send a text message and check its serialization.
  const sendTextPromise = client.sendTextMessage({ conversationId: "contact-TESTID01", text: "hello" });
  const id = lastSentId(fakeChild);
  fakeChild.replyOk(id, { threemaMessageId: "msg-001" });
  await sendTextPromise;

  for (const msg of fakeChild.sentMessages) {
    const serialized = JSON.stringify(msg);
    assert.ok(!serialized.includes("another-secret"), "password must not appear in any IPC message");
  }
});

void test("sendTextMessage: sends sendText command and resolves with SentThreemaMessage on ok response", async () => {
  const { client, fakeChild } = makeClient();

  const loadPromise = client.loadExistingIdentity({ keyStoragePassword: "pw" });
  fakeChild.emitReady();
  await loadPromise;

  const sendPromise = client.sendTextMessage({ conversationId: "contact-TESTID01", text: "Hello there" });

  // Inspect the sent IPC command.
  const sentCmd = fakeChild.sentMessages.at(-1) as ParentToChildMessage | undefined;
  assert.ok(sentCmd !== undefined);
  assert.equal(sentCmd.kind, "command");
  assert.equal(sentCmd.type, "sendText");
  if (sentCmd.kind === "command" && sentCmd.type === "sendText") {
    assert.deepEqual(sentCmd.options, { conversationId: "contact-TESTID01", text: "Hello there" });
  }

  const id = lastSentId(fakeChild);
  const expected: SentThreemaMessage = { threemaMessageId: "abc-123" };
  fakeChild.replyOk(id, expected);

  const result = await sendPromise;
  assert.deepEqual(result, expected);
});

void test("incomingMessage event invokes onIncomingMessage callback with the event payload", async () => {
  const received: IncomingThreemaMessageEvent[] = [];
  const { client, fakeChild } = makeClient({
    onIncomingMessage: (msg) => {
      received.push(msg);
    }
  });

  const loadPromise = client.loadExistingIdentity({ keyStoragePassword: "pw" });
  fakeChild.emitReady();
  await loadPromise;

  const incoming: IncomingThreemaMessageEvent = {
    senderIdentity: "SENDER01",
    conversationTag: "contact-SENDER01",
    messageId: "msg-xyz",
    body: "Hi from Threema"
  };
  fakeChild.emitIncomingMessage(incoming);

  // Allow the microtask queue to flush (the callback may be async).
  await Promise.resolve();

  assert.equal(received.length, 1);
  assert.deepEqual(received[0], incoming);
});

void test("sendReaction: sends sendReaction command and resolves on ok response", async () => {
  const { client, fakeChild } = makeClient();
  const loadPromise = client.loadExistingIdentity({ keyStoragePassword: "pw" });
  fakeChild.emitReady();
  await loadPromise;

  const sendPromise = client.sendReaction({
    conversationId: "contact-TESTID01",
    targetMessageId: "tmid-1",
    emoji: "👍",
    action: "apply"
  });
  const sentCmd = fakeChild.sentMessages.at(-1) as ParentToChildMessage | undefined;
  assert.ok(sentCmd !== undefined && sentCmd.kind === "command" && sentCmd.type === "sendReaction");
  if (sentCmd.kind === "command" && sentCmd.type === "sendReaction") {
    assert.deepEqual(sentCmd.options, {
      conversationId: "contact-TESTID01",
      targetMessageId: "tmid-1",
      emoji: "👍",
      action: "apply"
    });
  }
  fakeChild.replyOk(lastSentId(fakeChild), undefined);
  await sendPromise;
});

void test("markRead: sends markRead command and resolves on ok response", async () => {
  const { client, fakeChild } = makeClient();
  const loadPromise = client.loadExistingIdentity({ keyStoragePassword: "pw" });
  fakeChild.emitReady();
  await loadPromise;

  const readPromise = client.markRead({ conversationId: "contact-TESTID01" });
  const sentCmd = fakeChild.sentMessages.at(-1) as ParentToChildMessage | undefined;
  assert.ok(sentCmd !== undefined && sentCmd.kind === "command" && sentCmd.type === "markRead");
  fakeChild.replyOk(lastSentId(fakeChild), undefined);
  await readPromise;
});

void test("incomingReaction/incomingReadReceipt events invoke their callbacks", async () => {
  const reactions: IncomingThreemaReactionEvent[] = [];
  const receipts: IncomingThreemaReadReceiptEvent[] = [];
  const { client, fakeChild } = makeClient({
    onIncomingReaction: (r) => reactions.push(r),
    onIncomingReadReceipt: (r) => receipts.push(r)
  });

  const loadPromise = client.loadExistingIdentity({ keyStoragePassword: "pw" });
  fakeChild.emitReady();
  await loadPromise;

  const reaction: IncomingThreemaReactionEvent = {
    conversationTag: "contact-SENDER01",
    targetMessageId: "tmid-1",
    senderIdentity: "SENDER01",
    emoji: "👍",
    action: "apply"
  };
  const receipt: IncomingThreemaReadReceiptEvent = { conversationTag: "contact-SENDER01", messageId: "tmid-1" };
  fakeChild.emitIncomingReaction(reaction);
  fakeChild.emitIncomingReadReceipt(receipt);
  await Promise.resolve();

  assert.deepEqual(reactions, [reaction]);
  assert.deepEqual(receipts, [receipt]);
});

void test("connectionError event invokes onConnectionError with a reconstructed Error", async () => {
  const errors: Error[] = [];
  const { client, fakeChild } = makeClient({
    onConnectionError: (err) => {
      errors.push(err);
    }
  });

  const loadPromise = client.loadExistingIdentity({ keyStoragePassword: "pw" });
  fakeChild.emitReady();
  await loadPromise;

  fakeChild.emitConnectionError("Connection lost", "NetworkError");

  assert.equal(errors.length, 1);
  const err = errors[0]!;
  assert.equal(err.message, "Connection lost");
  assert.equal(err.name, "NetworkError");
});

void test("unexpected child exit after ready surfaces onConnectionError", async () => {
  const errors: Error[] = [];
  const { client, fakeChild } = makeClient({
    onConnectionError: (err) => {
      errors.push(err);
    }
  });

  const loadPromise = client.loadExistingIdentity({ keyStoragePassword: "pw" });
  fakeChild.emitReady();
  await loadPromise;

  // Simulate a crash: the child exits without us asking it to.
  fakeChild.emit("exit", 1, null);

  assert.equal(errors.length, 1, "a crash after ready should surface a connection error");
  assert.match(errors[0]!.message, /exited unexpectedly/);
});

void test("waitForBacklogProcessed resolves on the child's answer and rejects when the child dies first", async () => {
  const { client, fakeChild } = makeClient();
  await assert.rejects(client.waitForBacklogProcessed(), {
    message: "Your Threema session is not active. Send `!threema status` to see why."
  });
  const loadPromise = client.loadExistingIdentity({ keyStoragePassword: "pw" });
  fakeChild.emitReady();
  await loadPromise;

  const answered = client.waitForBacklogProcessed();
  assert.equal(fakeChild.sentMessages.at(-1)?.type, "waitForBacklog");
  fakeChild.replyOk(lastSentId(fakeChild), undefined);
  await answered;

  const abandoned = client.waitForBacklogProcessed();
  fakeChild.emit("exit", 1, null);
  await assert.rejects(abandoned);
});

void test("disconnect() suppresses onConnectionError for the child exit it causes", async () => {
  const errors: Error[] = [];
  const { client, fakeChild } = makeClient({
    onConnectionError: (err) => {
      errors.push(err);
    }
  });

  const loadPromise = client.loadExistingIdentity({ keyStoragePassword: "pw" });
  fakeChild.emitReady();
  await loadPromise;

  // The child exits in response to the SIGTERM from disconnect(). That exit is
  // expected and must NOT be surfaced as a connection error (which would
  // trigger a spurious reconnect of a deliberately-stopped session).
  fakeChild.exitOnSigterm = true;
  const disconnectPromise = client.disconnect();
  const id = lastSentId(fakeChild);
  fakeChild.replyOk(id, undefined);
  await disconnectPromise;

  assert.equal(errors.length, 0, "deliberate disconnect must not fire onConnectionError");
});

void test("loadExistingIdentity rejects when the fake child exits before ready", async () => {
  const { client, fakeChild } = makeClient();

  const loadPromise = client.loadExistingIdentity({ keyStoragePassword: "pw" });

  // Simulate the child dying immediately with code 1.
  fakeChild.emit("exit", 1, null);

  await assert.rejects(loadPromise, (err: Error) => {
    assert.match(err.message, /exited before becoming ready/);
    return true;
  });
});

void test("loadExistingIdentity rejects when the fake child emits a fatal event", async () => {
  const { client, fakeChild } = makeClient();

  const loadPromise = client.loadExistingIdentity({ keyStoragePassword: "pw" });
  fakeChild.emitFatal("THREEMA_KEY_STORAGE_PASSWORD is not set");

  await assert.rejects(loadPromise, (err: Error) => {
    assert.match(err.message, /worker fatal error/);
    assert.match(err.message, /THREEMA_KEY_STORAGE_PASSWORD/);
    return true;
  });
});

void test("disconnect: sends disconnect command, kills the child, and is safe to call again", async () => {
  const { client, fakeChild } = makeClient();

  const loadPromise = client.loadExistingIdentity({ keyStoragePassword: "pw" });
  fakeChild.emitReady();
  await loadPromise;

  // The child exits promptly in response to SIGTERM.
  fakeChild.exitOnSigterm = true;

  // client.disconnect() calls endpoint.request({ type: "disconnect" }), which
  // synchronously calls child.send(msg). We start disconnect, immediately grab
  // the id from sentMessages, and reply ok.
  const disconnectPromise = client.disconnect();
  const id = lastSentId(fakeChild);
  fakeChild.replyOk(id, undefined);

  await disconnectPromise;

  assert.deepEqual(fakeChild.killSignals, ["SIGTERM"], "a prompt exit should not escalate to SIGKILL");

  // Second call should be a no-op (no throw).
  await client.disconnect();
});

void test("disconnect: escalates to SIGKILL when the child does not exit after SIGTERM", async () => {
  const { client, fakeChild } = makeClient();

  const loadPromise = client.loadExistingIdentity({ keyStoragePassword: "pw" });
  fakeChild.emitReady();
  await loadPromise;

  const disconnectPromise = client.disconnect();
  const id = lastSentId(fakeChild);
  fakeChild.replyOk(id, undefined);
  // The child never emits "exit" — disconnect must still resolve (bounded) and
  // escalate from SIGTERM to SIGKILL.
  await disconnectPromise;

  assert.ok(fakeChild.killSignals.includes("SIGTERM"), "should send SIGTERM first");
  assert.ok(fakeChild.killSignals.includes("SIGKILL"), "should escalate to SIGKILL when the child hangs");
});

void test("disconnect: bounded when the child never answers the disconnect command", async () => {
  const { client, fakeChild } = makeClient();

  const loadPromise = client.loadExistingIdentity({ keyStoragePassword: "pw" });
  fakeChild.emitReady();
  await loadPromise;

  // Never reply to the disconnect command and never exit: disconnect() must
  // still resolve (the RPC times out, then the child is killed) rather than
  // hang shutdown.
  await client.disconnect();

  assert.ok(fakeChild.killSignals.includes("SIGTERM"), "a hung child is still terminated");
});

void test("disconnect: safe to call when no session was ever loaded (no-op)", async () => {
  const { client } = makeClient();
  // Should not throw.
  await client.disconnect();
});

for (const report of ["connectionError", "fatal"] as const) {
  void test(`a refusal reported as ${report} stops the worker and is reported once`, async () => {
    const errors: Error[] = [];
    const { client, fakeChild } = makeClient({ onConnectionError: (err) => errors.push(err) });
    fakeChild.exitOnSigterm = true;
    const loadPromise = client.loadExistingIdentity({ keyStoragePassword: "pw" });
    fakeChild.emitReady();
    await loadPromise;
    if (report === "connectionError") fakeChild.emitConnectionError("Threema refused the session: client-was-dropped");
    else fakeChild.emitFatal("TODO(DESK-487): Connection closed (code=4111, reason=x)");
    fakeChild.emitConnectionError("something that follows");
    await sleep(10); // the child exits
    assert.equal(fakeChild.killSignals[0], "SIGTERM");
    assert.deepEqual(
      errors.map((err) => err instanceof SessionRefusedError && err.refusal),
      [report === "fatal" ? "device-limit-reached" : "client-was-dropped"]
    );
  });
}

void test("a refusal while loading rejects the load and is reported once", async () => {
  const errors: Error[] = [];
  const { client, fakeChild } = makeClient({ onConnectionError: (err) => errors.push(err) });
  fakeChild.exitOnSigterm = true;
  const loadPromise = client.loadExistingIdentity({ keyStoragePassword: "pw" });
  fakeChild.emitConnectionError("Threema refused the session: client-was-dropped");
  await assert.rejects(loadPromise, SessionRefusedError);
  await sleep(10);
  assert.equal(errors.length, 1);
});

for (const use of ["disconnect", "hasIdentity"] as const) {
  void test(`${use} waits until a refused worker has exited`, async () => {
    const profileDir = await mkdtemp(path.join(tmpdir(), "bridge-profile-"));
    const { client, fakeChild: session } = makeClient({ profileDir, killGraceMs: 2_000 });
    const loadPromise = client.loadExistingIdentity({ keyStoragePassword: "pw" });
    session.emitReady();
    await loadPromise;
    session.emitConnectionError("Threema refused the session: client-was-dropped");

    let done = false;
    const used = client[use]().then(() => (done = true));
    await sleep(50);
    assert.equal(done, false);

    session.emit("exit", 0, "SIGTERM");
    await used;
    await client.disconnect(); // the worker is gone: nothing to wait for
    await rm(profileDir, { recursive: true });
  });
}

for (const [name, mode, hasStarted] of [
  ["a session worker", "session", true],
  ["a pairing worker", "pairing", true],
  ["a worker that could not be started", "session", false]
] as const) {
  void test(`${name} that reports an error and does not exit ${hasStarted ? "blocks" : "does not block"} its profile`, async () => {
    const profileDir = `/tmp/bridge-profile-${mode}-${hasStarted}`;
    const { client, fakeChild } = makeClient({ profileDir, killGraceMs: 10 });
    if (hasStarted) fakeChild.pid = 4711;
    const options = { keyStoragePassword: "pw" };
    const used = mode === "session" ? client.loadExistingIdentity(options) : client.startPairing(options);
    fakeChild.emit("error", new Error("the message could not be sent"));
    await assert.rejects(used);
    await client.disconnect(); // bounded

    const other = makeClient({ profileDir });
    if (hasStarted) {
      await assert.rejects(other.client.hasIdentity(), WorkerStillRunningError);
      await assert.rejects(other.client.loadExistingIdentity({ keyStoragePassword: "pw" }), WorkerStillRunningError);
      await assert.rejects(other.client.startPairing({ keyStoragePassword: "pw" }), /has not ended yet/);
      assert.equal(other.spawnedParams.length, 0);
      const { client: elsewhere, spawnedParams } = makeClient({ profileDir: `${profileDir}-of-another-user` });
      void elsewhere.loadExistingIdentity({ keyStoragePassword: "pw" }).catch(() => {});
      assert.equal(spawnedParams.length, 1);
      fakeChild.emit("exit", null, "SIGKILL");
    }
    const loaded = other.client.loadExistingIdentity({ keyStoragePassword: "pw" });
    other.fakeChild.emitReady();
    await loaded;
  });
}

void test("waiting for a refused worker that never exits is bounded", async () => {
  const { client, fakeChild } = makeClient({ killGraceMs: 20 });
  const loadPromise = client.loadExistingIdentity({ keyStoragePassword: "pw" });
  fakeChild.emitConnectionError("Threema refused the session: client-was-dropped");
  await assert.rejects(loadPromise, SessionRefusedError);
  await client.disconnect();
  assert.deepEqual(fakeChild.killSignals, ["SIGTERM", "SIGKILL"]);
});

void test("startPairing: forks a pair-mode child, streams state, resolves after the child exits", async () => {
  const states: PairingState[] = [];
  const profileDir = await mkdtemp(path.join(tmpdir(), "bridge-profile-"));
  await mkdir(`${profileDir}.pairing`);
  const { client, fakeChild, spawnedParams } = makeClient({ profileDir });

  const pairPromise = client.startPairing({
    keyStoragePassword: "pair-secret",
    onPairingState: (state) => {
      states.push(state);
    }
  });

  // Forked in pair mode with the password in env (and not in any IPC message).
  assert.equal(spawnedParams.length, 1);
  assert.equal(spawnedParams[0]!.env["BRIDGE_WORKER_MODE"], "pair");
  assert.equal(spawnedParams[0]!.env["THREEMA_KEY_STORAGE_PASSWORD"], "pair-secret");
  for (const msg of fakeChild.sentMessages) {
    assert.ok(!JSON.stringify(msg).includes("pair-secret"), "password must not appear in any IPC message");
  }

  // Stream pairing states (QR, then registered).
  fakeChild.emitPairingState({
    state: "waiting-for-handshake",
    joinUri: "threema://device-join#abc",
    qrCode: { payload: "threema://device-join#abc", svg: "<svg/>", terminal: "▓▓" }
  });
  fakeChild.emitPairingState({ state: "registered" });

  // The child replies ok to the startPairing command, then exits.
  const id = lastSentId(fakeChild);
  fakeChild.replyOk(id, undefined);
  fakeChild.emit("exit", 0, null);

  const result = await pairPromise;

  await rm(profileDir, { recursive: true });
  assert.equal(result.profileDir, profileDir);
  assert.equal(states.length, 2, "onPairingState was called for each streamed state");
  assert.equal(result.states.length, 2);
  assert.equal(states[0]!.state, "waiting-for-handshake");
  assert.ok(fakeChild.sentMessages.some((m) => "type" in m && m.type === "startPairing"));
});

void test("startPairing: rejects when the pairing child reports an error", async () => {
  const { client, fakeChild } = makeClient();

  const pairPromise = client.startPairing({ keyStoragePassword: "pw" });

  const id = lastSentId(fakeChild);
  fakeChild.replyError(id, "Device limit reached", "PairingError");
  fakeChild.emit("exit", 1, null);

  await assert.rejects(pairPromise, (err: Error) => {
    assert.match(err.message, /Device limit reached/);
    return true;
  });
});

void test("startPairing: replaces the old profile only after a successful pairing", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-profiles-"));
  const profileDir = path.join(root, "login");
  const pair = async (outcome: "ok" | "failed") => {
    const { client, fakeChild } = makeClient({ profileDir });
    const pairPromise = client.startPairing({ keyStoragePassword: "pw" });
    // A reconnect creates a new client for the same profile.
    const reconnect = makeClient({ profileDir });
    await assert.rejects(reconnect.client.loadExistingIdentity({ keyStoragePassword: "pw" }), /pairing is in progress/);
    await assert.rejects(reconnect.client.hasIdentity(), PairingInProgressError);
    await assert.rejects(reconnect.client.startPairing({ keyStoragePassword: "pw" }), /already running/);
    assert.equal(reconnect.spawnedParams.length, 0);
    // The worker writes the new profile next to the old one.
    await mkdir(`${profileDir}.pairing`);
    await writeFile(path.join(`${profileDir}.pairing`, "key"), "new");
    if (outcome === "ok") fakeChild.replyOk(lastSentId(fakeChild), undefined);
    else fakeChild.replyError(lastSentId(fakeChild), "Timed out");
    fakeChild.emit("exit", 0, null);
    await pairPromise;
  };
  try {
    await mkdir(profileDir);
    await writeFile(path.join(profileDir, "key"), "old");

    await assert.rejects(pair("failed"), /Timed out/);
    assert.equal(await readFile(path.join(profileDir, "key"), "utf8"), "old");
    assert.deepEqual(await readdir(root), ["login"]);

    await pair("ok");
    assert.equal(await readFile(path.join(profileDir, "key"), "utf8"), "new");
    assert.deepEqual(await readdir(root), ["login"], "no copy of the old key material is left");

    const { client, fakeChild } = makeClient({ profileDir });
    const loadPromise = client.loadExistingIdentity({ keyStoragePassword: "pw" });
    fakeChild.emitReady();
    await loadPromise;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test("startPairing: a failure before the pairing starts does not delete a complete new profile", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-profiles-"));
  const profileDir = path.join(root, "login");
  try {
    // Left behind by a stop between the two renames of a successful pairing.
    await mkdir(`${profileDir}.pairing`);
    await writeFile(path.join(`${profileDir}.pairing`, "key"), "new");
    await mkdir(`${profileDir}.replaced`);
    const { client, fakeChild } = makeClient({ profileDir });
    const pairPromise = client.startPairing({ keyStoragePassword: "pw" });
    fakeChild.emit("exit", 1, null);
    await assert.rejects(pairPromise);
    assert.equal(await readFile(path.join(profileDir, "key"), "utf8"), "new");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const [end, expected] of [
  ["timeout", /timed out/],
  ["stop", PairingStoppedError]
] as const) {
  void test(`startPairing: a worker that does not end after a ${end} holds up only the next worker`, async () => {
    const { client, fakeChild } = makeClient({ pairingTimeoutMs: end === "timeout" ? 10 : 60_000, killGraceMs: 20 });
    const pairPromise = client.startPairing({ keyStoragePassword: "pw" });
    const ended = assert.rejects(pairPromise, expected);
    // For a shutdown, which waits for this, and for the user.
    if (end === "stop") assert.equal(await client.stopPairing(), true);
    await ended;
    assert.deepEqual(fakeChild.killSignals, ["SIGTERM", "SIGKILL"]);
    await assert.rejects(client.startPairing({ keyStoragePassword: "pw" }), /has not ended yet/);
    fakeChild.emit("exit", null, "SIGKILL");
    const next = client.startPairing({ keyStoragePassword: "pw" });
    fakeChild.emit("exit", 1, null);
    await assert.rejects(next, (err: Error) => !/has not ended yet/.test(err.message));
  });
}

void test("startPairing: a finished profile is not put in place while its worker still exists", async () => {
  const profileDir = await mkdtemp(path.join(tmpdir(), "bridge-profile-"));
  await writeFile(path.join(profileDir, "key"), "old");
  await mkdir(`${profileDir}.pairing`);
  const { client, fakeChild } = makeClient({ profileDir, killGraceMs: 20 });
  const pairPromise = client.startPairing({ keyStoragePassword: "pw" });
  const ended = assert.rejects(pairPromise, PairingStoppedError);
  fakeChild.replyOk(lastSentId(fakeChild), undefined);
  await client.stopPairing();
  await ended;
  assert.equal(await readFile(path.join(profileDir, "key"), "utf8"), "old");
  await rm(profileDir, { recursive: true });
});

/** A user with an old profile and a running re-pairing, wired like in main.ts. */
async function setupPairing(pairingTimeoutMs = 60_000) {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-profiles-"));
  const children: FakeChild[] = [];
  const logins = new InMemoryUserLoginStore({ profileRoot: root });
  const manager = new BridgeSessionManager({
    logins,
    clientFactory: (login) =>
      makeClient({
        profileDir: login.profileDir,
        loginId: login.loginId,
        pairingTimeoutMs,
        spawnChild: () => {
          const child = new FakeChild();
          child.exitOnSigterm = true;
          children.push(child);
          return child;
        }
      }).client
  });
  const notices: string[] = [];
  let completed = 0;
  const handler = new ManagementCommandHandler({
    commandPrefix: "!bridge",
    clientForUser: async (user) => await manager.getClient(user, (await manager.getOrCreateDefaultLogin(user)).loginId),
    messenger: {
      sendNotice: (_room, body) => Promise.resolve(void notices.push(body)),
      sendImage: () => Promise.resolve()
    },
    stopPairingForUser: (user) => manager.stopPairing(user),
    unpairUser: (user) => manager.unpairUser(user),
    onPairingComplete: () => Promise.resolve(void completed++)
  });
  const send = (command: string, sender = "@alice:x") =>
    handler.handle({ roomId: "!r:x", sender, body: `!bridge ${command}` });
  const { profileDir } = await manager.getOrCreateDefaultLogin("@alice:x");
  await mkdir(profileDir, { recursive: true });
  await writeFile(path.join(profileDir, "key"), "old");
  const pair = async () => {
    const running = send("pair");
    await sleep(5);
    await mkdir(`${profileDir}.pairing`, { recursive: true });
    await writeFile(path.join(`${profileDir}.pairing`, "key"), "new");
    return { running, child: children.at(-1)! };
  };
  const createSession = async (user: string) =>
    await manager.getClient(user, (await manager.getOrCreateDefaultLogin(user)).loginId);
  return {
    pair,
    send,
    logins,
    createSession,
    stopAll: () => manager.stopAllSessions(),
    /** Everything the user has read since the start of the pairing. */
    texts: () => notices.filter((n) => !n.startsWith("Starting")),
    completed: () => completed,
    key: () => readFile(path.join(profileDir, "key"), "utf8"),
    dirs: () => readdir(root),
    profile: path.basename(profileDir),
    cleanup: () => rm(root, { recursive: true, force: true })
  };
}

void test("stop-pairing ends the user's own pairing, keeps the old profile, and is reported once", async () => {
  const t = await setupPairing();
  const first = await t.pair();
  await t.send("stop-pairing", "@mallory:x");
  assert.deepEqual(first.child.killSignals, []);
  assert.match(t.texts().pop()!, /No Threema pairing is running/);
  assert.equal(await t.logins.getDefaultLogin("@mallory:x"), undefined, "asking does not create a login");
  await t.createSession("@mallory:x");
  await t.send("stop-pairing", "@mallory:x");
  assert.deepEqual(first.child.killSignals, []);
  assert.match(t.texts().pop()!, /No Threema pairing is running/);

  await t.send("stop-pairing");
  await first.running;
  assert.deepEqual(first.child.killSignals, ["SIGTERM"]);
  assert.deepEqual(t.texts().slice(2), ["Threema pairing was stopped."]);
  assert.equal(await t.key(), "old");
  assert.deepEqual(await t.dirs(), [t.profile]);

  const second = await t.pair();
  second.child.replyOk(lastSentId(second.child), undefined);
  second.child.emit("exit", 0, null);
  await second.running;
  assert.match(t.texts().at(-1)!, /successful/);
  assert.equal(await t.key(), "new");

  await t.send("stop-pairing");
  assert.match(t.texts().at(-1)!, /No Threema pairing is running/);
  await t.cleanup();
});

for (const late of ["encrypting", "registered", "reply"] as const) {
  void test(`stop-pairing does not damage a pairing that is just succeeding (${late})`, async () => {
    const t = await setupPairing();
    const { running, child } = await t.pair();
    if (late === "encrypting") child.emitPairingState({ state: "syncing", phase: "encrypting" });
    if (late === "registered") child.emitPairingState({ state: "registered" });
    const stopped = t.send("stop-pairing");
    // "reply": the worker has succeeded, but its answer arrives after the stop.
    while (late === "reply" && child.killSignals.length === 0) await Promise.resolve();
    child.replyOk(lastSentId(child), undefined);
    if (late !== "reply") child.emit("exit", 0, null);
    await Promise.all([running, stopped]);
    assert.deepEqual(child.killSignals, late === "reply" ? ["SIGTERM"] : []);
    assert.equal(await t.key(), "new");
    assert.deepEqual(await t.dirs(), [t.profile]);
    assert.equal(t.completed(), 1);
    assert.ok(t.texts().some((text) => text.includes("successful")));
    assert.ok(!t.texts().some((text) => /was stopped|failed/.test(text)));
    await t.cleanup();
  });
}

for (const late of [undefined, "encrypting", "reply", "activating"] as const) {
  void test(`unpair ends a running pairing and discards its result (${late})`, async () => {
    const t = await setupPairing();
    const { running, child } = await t.pair();
    if (late === "encrypting") child.emitPairingState({ state: "syncing", phase: "encrypting" });
    child.exitOnSigterm = late === undefined || late === "encrypting";
    if (late === "activating") {
      child.replyOk(lastSentId(child), undefined);
      child.emit("exit", 0, null);
      // Only microtasks, so the new profile is being put in place, but no file operation has finished.
      for (let i = 0; i < 50; i++) await Promise.resolve();
    }
    const unpaired = t.send("unpair");
    while (late === "reply" && child.killSignals.length === 0) await sleep(1);
    if (late === "reply") {
      child.replyOk(lastSentId(child), undefined);
      child.emit("exit", 0, null);
    }
    await Promise.all([running, unpaired]);
    assert.deepEqual(child.killSignals, late === "activating" ? [] : ["SIGTERM"]); // there, it has exited before
    assert.equal(t.completed(), 0);
    assert.deepEqual(await t.dirs(), []);
    assert.equal(await t.logins.getDefaultLogin("@alice:x"), undefined);
    assert.deepEqual(
      t.texts().filter((text) => /removed|failed|stopped|successful/.test(text)),
      [
        "✅ Threema session removed. If the Threema app on your phone still lists this bridge as a linked device, " +
          "remove it there too: a phone can link only two computers. You can pair again with `!bridge pair`."
      ]
    );
    await t.cleanup();
  });
}

void test("shutdown ends a running pairing and keeps the old profile", async () => {
  const t = await setupPairing();
  const { running, child } = await t.pair();
  await t.stopAll();
  assert.deepEqual(child.killSignals, ["SIGTERM"]);
  assert.deepEqual(await t.dirs(), [t.profile]);
  assert.equal(await t.key(), "old");
  await running;
  await t.cleanup();
});

void test("a pairing that is not completed in time tells the user what to do next", async () => {
  const t = await setupPairing(20);
  const { running, child } = await t.pair();
  await sleep(20);
  child.emitPairingState({ state: "error", type: { kind: "connection-error" }, message: "closed" } as PairingState);
  await running;
  assert.deepEqual(t.texts(), [
    "❌ The Threema pairing was not completed in time. Send `!bridge pair` to start a new one."
  ]);
  assert.equal(await t.key(), "old");
  await t.cleanup();
});

void test("startPairing: an error event ends the pairing only when the child is gone", async () => {
  const { client, fakeChild } = makeClient();
  const pairPromise = client.startPairing({ keyStoragePassword: "pw" });
  pairPromise.catch(() => {});
  fakeChild.pid = 4711; // a process that exists
  fakeChild.emit("error", new Error("channel error"));
  await sleep(10);
  assert.deepEqual(fakeChild.killSignals, ["SIGTERM"]);
  await assert.rejects(client.startPairing({ keyStoragePassword: "pw" }), /already running/);
  fakeChild.emit("exit", null, "SIGTERM");
  await assert.rejects(pairPromise, /channel error/);
});

void test("startPairing: rejects on a fatal event from the pairing child", async () => {
  const { client, fakeChild } = makeClient();

  const pairPromise = client.startPairing({ keyStoragePassword: "pw" });

  fakeChild.emitFatal("WASM panic during device join");
  fakeChild.emit("exit", 1, null);

  await assert.rejects(pairPromise, (err: Error) => {
    assert.match(err.message, /Pairing worker fatal error/);
    assert.match(err.message, /WASM panic/);
    return true;
  });
});

void test("startPairing: rejected while a session child is already running", async () => {
  const { client, fakeChild } = makeClient();

  const loadPromise = client.loadExistingIdentity({ keyStoragePassword: "pw" });
  fakeChild.emitReady();
  await loadPromise;

  await assert.rejects(client.startPairing({ keyStoragePassword: "pw" }), (err: Error) => {
    assert.equal(
      err.message,
      "Your Threema session is already running. To link it again, send `!threema unpair` and then `!threema pair`."
    );
    return true;
  });
});

void test("resolveWorkerForkTarget: .ts URL targets worker.ts and imports a tsx loader", () => {
  // For a .ts entry the child must load TypeScript via tsx. execArgv[1] is either an absolute
  // file:// loader path (when tsx resolves from the given location) or the bare "tsx" fallback
  // (when it does not). Which one depends on the environment — e.g. from this synthetic path tsx
  // is unresolvable locally but resolvable on CI — so accept both. The production absolute-path
  // case is asserted strictly in the next test.
  const result = resolveWorkerForkTarget("file:///some/project/src/worker/ChildWorkerClient.ts");
  assert.ok(result.modulePath.endsWith("worker.ts"), `expected worker.ts, got ${result.modulePath}`);
  assert.equal(result.execArgv[0], "--import");
  const loader = result.execArgv[1] ?? "";
  assert.ok(loader === "tsx" || /^file:\/\/.*tsx.*\.mjs$/.test(loader), `unexpected tsx loader: ${loader}`);
});

void test("resolveWorkerForkTarget: real .ts module URL resolves tsx to an absolute loader path", () => {
  // From the real source location, tsx resolves in the pnpm store; the child must
  // get an absolute file:// loader URL (a bare `--import tsx` fails from the child cwd).
  const realModuleUrl = new URL("../src/worker/ChildWorkerClient.ts", import.meta.url).href;
  const result = resolveWorkerForkTarget(realModuleUrl);
  assert.ok(result.modulePath.endsWith("worker.ts"), `expected worker.ts, got ${result.modulePath}`);
  assert.equal(result.execArgv[0], "--import");
  assert.match(
    result.execArgv[1] ?? "",
    /^file:\/\/.*tsx.*\.mjs$/,
    `expected absolute tsx loader, got ${result.execArgv[1]}`
  );
});

void test("resolveWorkerForkTarget: .js URL returns worker.js + empty execArgv", () => {
  const result = resolveWorkerForkTarget("file:///some/project/dist/worker/ChildWorkerClient.js");
  assert.ok(result.modulePath.endsWith("worker.js"), `expected worker.js, got ${result.modulePath}`);
  assert.deepEqual(result.execArgv, []);
});

void test("loadExistingIdentity: rejects if a session child is already running", async () => {
  const { client, fakeChild } = makeClient();

  const first = client.loadExistingIdentity({ keyStoragePassword: "pw" });
  fakeChild.emitReady();
  await first;

  await assert.rejects(client.loadExistingIdentity({ keyStoragePassword: "pw2" }), /already running/);
});

void test("listBackfillCandidates and fetchBackfillMessage reject without a session", async () => {
  const { client } = makeClient();
  await assert.rejects(client.listBackfillCandidates(0), /session is not active/);
  await assert.rejects(client.fetchBackfillMessage("contact-ECHOECHO", "1"), /session is not active/);
});

void test("nothing is sent to a worker that is still loading, and it can be ended", async () => {
  const { client, fakeChild } = makeClient();
  fakeChild.exitOnSigterm = true;
  const loaded = client.loadExistingIdentity({ keyStoragePassword: "pw" });
  const starting = {
    name: "UserFacingError",
    message: 'Your Threema session is still starting. Please try this again once `!threema status` says "Connected".'
  };
  const conversationId = "contact-TESTID01";
  await assert.rejects(client.sendTextMessage({ conversationId, text: "early" }), starting);
  await assert.rejects(client.markRead({ conversationId }), starting);
  assert.deepEqual(fakeChild.sentMessages, []);

  const rejected = assert.rejects(loaded, /exited before becoming ready/);
  const ended = client.disconnect();
  assert.deepEqual(
    fakeChild.sentMessages.map((message) => (message as { type?: string }).type),
    ["disconnect"]
  );
  fakeChild.replyOk(lastSentId(fakeChild), undefined);
  await ended;
  await rejected;
  await assert.rejects(client.sendTextMessage({ conversationId, text: "late" }), /session is not active/);
});

void test("between two attempts to start, a message is answered like during one", async () => {
  let reconnecting = true;
  const { client } = makeClient({ isReconnecting: () => reconnecting });
  const send = () => client.sendTextMessage({ conversationId: "contact-TESTID01", text: "early" });
  await assert.rejects(
    send(),
    /interrupted, the bridge is reconnecting\. Please try this again once `!threema status` says "Connected"/
  );
  reconnecting = false;
  await assert.rejects(send(), /not active\. Send `!threema status` to see why/);
});

void test("the connection status comes from the current worker only", async () => {
  const children: FakeChild[] = [];
  const { client } = makeClient({
    spawnChild: () => {
      const child = new FakeChild();
      child.exitOnSigterm = true;
      children.push(child);
      return child;
    }
  });
  const start = async () => {
    const loaded = client.loadExistingIdentity({ keyStoragePassword: "pw" });
    const child = children.at(-1)!;
    child.emitReady();
    await loaded;
    return (...states: number[]) => {
      for (const state of states) child.emit("message", { kind: "event", type: "connectionState", state });
    };
  };

  const first = await start();
  assert.equal(client.connectionStatus, undefined);
  first(0, 1, 2, 3);
  assert.equal(client.connectionStatus, "connected");
  for (let i = 0; i < 5; i++) first(4, 0, 1);
  assert.equal(client.connectionStatus, "failing");

  await client.disconnect();
  const second = await start();
  assert.equal(client.connectionStatus, undefined, "a new worker starts with a clean state");
  second(4, 0, 1, 4);
  assert.equal(client.connectionStatus, "interrupted");
  await client.disconnect();
});

void test("a connection that keeps failing is reported", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reports = 0;
  const child = new FakeChild();
  const client = new ChildWorkerClient({
    loginId: "alice",
    profileDir: "/tmp/alice",
    onConnectionFailing: () => (reports += 1),
    spawnChild: () => child
  });
  const loaded = client.loadExistingIdentity({ keyStoragePassword: "pw" });
  child.emitReady();
  await loaded;
  for (let i = 0; i < 5; i++) {
    for (const state of [0, 1, 4]) child.emit("message", { kind: "event", type: "connectionState", state });
  }
  t.mock.timers.tick(5 * 60_000);
  assert.equal(reports, 1);
});
