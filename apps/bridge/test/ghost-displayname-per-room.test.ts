import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MatrixAppServiceRoomService,
  type MatrixAppServiceIntent,
  type MatrixAppServiceIntentProvider,
  type MatrixEventContent
} from "../src/matrix/MatrixAppServiceRuntime.js";

/**
 * Minimal intent that records profile and room-state writes. Deliberately separate from
 * RecordingIntent in matrix-appservice-runtime.test.ts: implementing the optional state-event
 * methods there would switch on code paths those tests expect to be inert.
 */
class ProfileIntent implements MatrixAppServiceIntent {
  public readonly displayNames: string[] = [];
  public readonly roomStates: Array<{
    readonly roomId: string;
    readonly stateKey: string;
    readonly content: MatrixEventContent;
  }> = [];
  /** Server-side state per `${roomId}\0${stateKey}`, pre-seeded by the test. */
  public readonly state = new Map<string, MatrixEventContent>();
  public globalDisplayName: string | undefined;

  public sendEvent(): Promise<{ readonly event_id: string }> {
    return Promise.resolve({ event_id: "$unused" });
  }

  public setDisplayName(displayName: string): Promise<void> {
    this.displayNames.push(displayName);
    this.globalDisplayName = displayName;
    return Promise.resolve();
  }

  public getProfileInfo(): Promise<{ readonly displayname?: string }> {
    return Promise.resolve(this.globalDisplayName === undefined ? {} : { displayname: this.globalDisplayName });
  }

  public getRoomStateContent(roomId: string, _eventType: string, stateKey: string) {
    return Promise.resolve(this.state.get(`${roomId}\0${stateKey}`));
  }

  public sendRoomState(roomId: string, _eventType: string, stateKey: string, content: MatrixEventContent) {
    this.roomStates.push({ roomId, stateKey, content });
    this.state.set(`${roomId}\0${stateKey}`, content);
    return Promise.resolve();
  }
}

class ProfileIntentProvider implements MatrixAppServiceIntentProvider {
  readonly #intents = new Map<string, ProfileIntent>();

  public getIntent(matrixUserId = "@bridgebot:localhost"): ProfileIntent {
    const existing = this.#intents.get(matrixUserId);
    if (existing !== undefined) return existing;
    const intent = new ProfileIntent();
    this.#intents.set(matrixUserId, intent);
    return intent;
  }
}

const GHOST = "@threema_echoecho:localhost";
const ROOM_A = "!owner-a:localhost";
const ROOM_B = "!owner-b:localhost";

function setup() {
  const intents = new ProfileIntentProvider();
  const rooms = new MatrixAppServiceRoomService({ intents, botMatrixUserId: "@bridgebot:localhost" });
  const intent = intents.getIntent(GHOST);
  intent.globalDisplayName = "Echo Echo (Threema)";
  intent.state.set(`${ROOM_A}\0${GHOST}`, { membership: "join", displayname: "Echo Echo (Threema)" });
  intent.state.set(`${ROOM_B}\0${GHOST}`, { membership: "join", displayname: "Echo Echo (Threema)" });
  return { rooms, intent };
}

void test("two owners with different names for one shared ghost do not overwrite each other", async () => {
  const { rooms, intent } = setup();

  // Owner A's login, then owner B's login, then A again — the alternation that produced the flapping.
  await rooms.ensureGhostProfile(GHOST, "Echo Echo (Threema)", ROOM_A);
  await rooms.ensureGhostProfile(GHOST, "~echo (Threema)", ROOM_B);
  await rooms.ensureGhostProfile(GHOST, "Echo Echo (Threema)", ROOM_A);

  assert.deepEqual(
    intent.roomStates.map((s) => [s.roomId, s.content["displayname"]]),
    [[ROOM_B, "~echo (Threema)"]],
    "only owner B's own room is rewritten; owner A's room already had A's name and stays untouched"
  );
  assert.deepEqual(intent.displayNames, [], "the shared global profile is never overwritten");
});

void test("the global profile is seeded once when still empty, then left alone", async () => {
  const { rooms, intent } = setup();
  intent.globalDisplayName = undefined;

  await rooms.ensureGhostProfile(GHOST, "Echo Echo (Threema)", ROOM_A);
  await rooms.ensureGhostProfile(GHOST, "~echo (Threema)", ROOM_B);

  assert.deepEqual(intent.displayNames, ["Echo Echo (Threema)"]);
});

void test("a per-room rewrite keeps the avatar and is not repeated for an unchanged name", async () => {
  const { rooms, intent } = setup();
  intent.state.set(`${ROOM_B}\0${GHOST}`, {
    membership: "join",
    displayname: "Echo Echo (Threema)",
    avatar_url: "mxc://localhost/echo"
  });

  await rooms.ensureGhostProfile(GHOST, "~echo (Threema)", ROOM_B);
  await rooms.ensureGhostProfile(GHOST, "~echo (Threema)", ROOM_B);

  assert.equal(intent.roomStates.length, 1, "same name twice must not produce a second state event");
  assert.deepEqual(intent.roomStates[0]?.content, {
    membership: "join",
    displayname: "~echo (Threema)",
    avatar_url: "mxc://localhost/echo"
  });
});

void test("a ghost that has not joined the room yet is left to the join event", async () => {
  const { rooms, intent } = setup();
  intent.state.set(`${ROOM_B}\0${GHOST}`, { membership: "invite" });

  await rooms.ensureGhostProfile(GHOST, "~echo (Threema)", ROOM_B);

  assert.deepEqual(intent.roomStates, []);
});
