import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatGhostDisplayName,
  ThreemaIncomingTextRouter,
  type EditTextAsGhostOptions,
  type EnsureDirectRoomOptions,
  type EnsureGroupRoomOptions,
  type MatrixRoomService,
  type OwnerPuppetService,
  type RedactEventAsGhostOptions,
  type SendMediaAsGhostOptions,
  type SendReactionAsGhostOptions,
  type SendReadReceiptAsGhostOptions,
  type SendTextAsGhostOptions
} from "../src/matrix/ThreemaIncomingTextRouter.js";
import { InMemoryBridgeEventStore } from "../src/storage/events.js";
import { InMemoryPortalStore } from "../src/storage/portals.js";
import { InMemoryReactionStore } from "../src/storage/reactions.js";
import { InMemoryRemoteUserStore } from "../src/storage/remote-users.js";

class FakeMatrixRoomService implements MatrixRoomService {
  public readonly ensuredRooms: EnsureDirectRoomOptions[] = [];
  public readonly ensuredGroupRooms: EnsureGroupRoomOptions[] = [];
  public readonly sentTexts: SendTextAsGhostOptions[] = [];
  public readonly sentMedia: SendMediaAsGhostOptions[] = [];
  public readonly ensuredProfiles: Array<{ ghostUserId: string; displayName: string }> = [];
  public readonly renamedRooms: Array<{ roomId: string; ghostMatrixUserId: string; name: string }> = [];
  public readonly setRoomAvatars: Array<{ roomId: string; ghostMatrixUserId: string }> = [];
  /** Simulates the hash persisted in m.room.avatar content (survives "restarts" of the router). */
  public readonly roomAvatarHashes = new Map<string, string>();
  public readonly clearedRoomAvatars: Array<{ roomId: string; ghostMatrixUserId: string }> = [];
  public readonly invitedGhosts: Array<{ roomId: string; ghostMatrixUserId: string }> = [];
  public readonly kickedGhosts: Array<{ roomId: string; ghostMatrixUserId: string }> = [];
  public readonly ensuredOwnerInvites: Array<{
    roomId: string;
    inviterGhostMatrixUserId: string;
    ownerMatrixUserId: string;
  }> = [];

  public ensureDirectRoom(options: EnsureDirectRoomOptions): Promise<string> {
    this.ensuredRooms.push(options);
    return Promise.resolve(`!room-${this.ensuredRooms.length}:localhost`);
  }

  public ensureGroupRoom(options: EnsureGroupRoomOptions): Promise<string> {
    this.ensuredGroupRooms.push(options);
    return Promise.resolve(`!group-${this.ensuredGroupRooms.length}:localhost`);
  }

  public sendTextAsGhost(options: SendTextAsGhostOptions): Promise<{ readonly matrixEventId: string }> {
    this.sentTexts.push(options);
    return Promise.resolve({ matrixEventId: `$matrix-${this.sentTexts.length}` });
  }

  public uploadAndSendMediaAsGhost(options: SendMediaAsGhostOptions): Promise<{ readonly matrixEventId: string }> {
    this.sentMedia.push(options);
    return Promise.resolve({ matrixEventId: `$media-${this.sentMedia.length}` });
  }

  public readonly sentReactions: SendReactionAsGhostOptions[] = [];
  public readonly redactedEvents: RedactEventAsGhostOptions[] = [];
  public readonly sentReadReceipts: SendReadReceiptAsGhostOptions[] = [];
  public readonly ensuredAvatars: Array<{ ghostUserId: string }> = [];

  public ensureGhostProfile(ghostUserId: string, displayName: string): Promise<void> {
    this.ensuredProfiles.push({ ghostUserId, displayName });
    return Promise.resolve();
  }

  public ensureGhostAvatar(ghostUserId: string, _avatarBytes: Uint8Array): Promise<void> {
    this.ensuredAvatars.push({ ghostUserId });
    return Promise.resolve();
  }

  public setRoomName(roomId: string, ghostMatrixUserId: string, name: string): Promise<void> {
    this.renamedRooms.push({ roomId, ghostMatrixUserId, name });
    return Promise.resolve();
  }

  public setRoomAvatar(
    roomId: string,
    ghostMatrixUserId: string,
    _avatarBytes: Uint8Array,
    contentSha256?: string
  ): Promise<void> {
    this.setRoomAvatars.push({ roomId, ghostMatrixUserId });
    if (contentSha256 !== undefined) {
      this.roomAvatarHashes.set(roomId, contentSha256);
    }
    return Promise.resolve();
  }

  public getRoomAvatarHash(roomId: string, _ghostMatrixUserId: string): Promise<string | undefined> {
    return Promise.resolve(this.roomAvatarHashes.get(roomId));
  }

  public clearRoomAvatar(roomId: string, ghostMatrixUserId: string): Promise<void> {
    this.clearedRoomAvatars.push({ roomId, ghostMatrixUserId });
    this.roomAvatarHashes.set(roomId, "");
    return Promise.resolve();
  }

  public inviteGhostToRoom(roomId: string, ghostMatrixUserId: string): Promise<void> {
    this.invitedGhosts.push({ roomId, ghostMatrixUserId });
    return Promise.resolve();
  }

  public kickGhostFromRoom(roomId: string, ghostMatrixUserId: string): Promise<void> {
    this.kickedGhosts.push({ roomId, ghostMatrixUserId });
    return Promise.resolve();
  }

  public ensureOwnerInvited(
    roomId: string,
    inviterGhostMatrixUserId: string,
    ownerMatrixUserId: string
  ): Promise<void> {
    this.ensuredOwnerInvites.push({ roomId, inviterGhostMatrixUserId, ownerMatrixUserId });
    return Promise.resolve();
  }

  public readonly sentEdits: EditTextAsGhostOptions[] = [];

  public sendReactionAsGhost(options: SendReactionAsGhostOptions): Promise<{ readonly matrixEventId: string }> {
    this.sentReactions.push(options);
    return Promise.resolve({ matrixEventId: `$reaction-${this.sentReactions.length}` });
  }

  public editTextAsGhost(options: EditTextAsGhostOptions): Promise<{ readonly matrixEventId: string }> {
    this.sentEdits.push(options);
    return Promise.resolve({ matrixEventId: `$edit-${this.sentEdits.length}` });
  }

  public getEditsAsGhost(): Promise<readonly string[]> {
    return Promise.resolve([]);
  }

  public redactEventAsGhost(options: RedactEventAsGhostOptions): Promise<void> {
    this.redactedEvents.push(options);
    return Promise.resolve();
  }

  public sendReadReceiptAsGhost(options: SendReadReceiptAsGhostOptions): Promise<void> {
    this.sentReadReceipts.push(options);
    return Promise.resolve();
  }
}

void test("creates ghost user and portal, sends incoming Threema text to the correct Matrix room", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const events = new InMemoryBridgeEventStore();
  const router = new ThreemaIncomingTextRouter({ events, matrixRooms, portals, remoteUsers });

  const result = await router.routeIncomingText({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaMessageId: "threema-message-1",
    threemaConversationId: "ECHOECHO",
    senderThreemaIdentity: "ECHOECHO",
    text: "hello matrix"
  });

  assert.equal(result.portal.matrixRoomId, "!room-1:localhost");
  assert.equal(result.remoteUser.matrixUserId, "@threema_echoecho:localhost");
  assert.deepEqual(matrixRooms.ensuredRooms, [
    {
      portalKey: "@alice:localhost|alice-login|ECHOECHO",
      ownerMatrixUserId: "@alice:localhost",
      ghostMatrixUserId: "@threema_echoecho:localhost",
      suggestedName: "ECHOECHO"
    }
  ]);
  assert.deepEqual(matrixRooms.sentTexts, [
    {
      roomId: "!room-1:localhost",
      ghostMatrixUserId: "@threema_echoecho:localhost",
      text: "hello matrix",
      transactionId: "threema-ECHOECHO-threema-message-1"
    }
  ]);
  assert.deepEqual(
    (await events.listEvents()).map((event) => ({
      ownerMatrixUserId: event.ownerMatrixUserId,
      loginId: event.loginId,
      direction: event.direction,
      matrixEventId: event.matrixEventId,
      threemaMessageId: event.threemaMessageId
    })),
    [
      {
        ownerMatrixUserId: "@alice:localhost",
        loginId: "alice-login",
        direction: "threema-to-matrix",
        matrixEventId: "$matrix-1",
        threemaMessageId: "threema-message-1"
      }
    ]
  );
});

void test("reuses an existing portal for subsequent incoming messages", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const router = new ThreemaIncomingTextRouter({
    events: new InMemoryBridgeEventStore(),
    matrixRooms,
    portals,
    remoteUsers
  });

  await router.routeIncomingText({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaMessageId: "threema-message-1",
    threemaConversationId: "ECHOECHO",
    senderThreemaIdentity: "ECHOECHO",
    text: "first"
  });
  await router.routeIncomingText({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaMessageId: "threema-message-2",
    threemaConversationId: "ECHOECHO",
    senderThreemaIdentity: "ECHOECHO",
    text: "second"
  });

  assert.equal(matrixRooms.ensuredRooms.length, 1);
  assert.deepEqual(
    matrixRooms.sentTexts.map((message) => ({ roomId: message.roomId, text: message.text })),
    [
      { roomId: "!room-1:localhost", text: "first" },
      { roomId: "!room-1:localhost", text: "second" }
    ]
  );
  // The reused-portal message re-invites the owner in case they left (#51).
  assert.deepEqual(matrixRooms.ensuredOwnerInvites, [
    {
      roomId: "!room-1:localhost",
      inviterGhostMatrixUserId: "@threema_echoecho:localhost",
      ownerMatrixUserId: "@alice:localhost"
    }
  ]);
});

void test("keeps incoming routes isolated by owning Matrix user and login", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const router = new ThreemaIncomingTextRouter({
    events: new InMemoryBridgeEventStore(),
    matrixRooms,
    portals,
    remoteUsers
  });

  await router.routeIncomingText({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaMessageId: "alice-message",
    threemaConversationId: "ECHOECHO",
    senderThreemaIdentity: "ECHOECHO",
    text: "alice"
  });
  await router.routeIncomingText({
    ownerMatrixUserId: "@bob:localhost",
    loginId: "bob-login",
    threemaMessageId: "bob-message",
    threemaConversationId: "ECHOECHO",
    senderThreemaIdentity: "ECHOECHO",
    text: "bob"
  });

  assert.deepEqual(
    matrixRooms.sentTexts.map((message) => ({
      roomId: message.roomId,
      ghostMatrixUserId: message.ghostMatrixUserId,
      text: message.text
    })),
    [
      {
        roomId: "!room-1:localhost",
        ghostMatrixUserId: "@threema_echoecho:localhost",
        text: "alice"
      },
      {
        roomId: "!room-2:localhost",
        ghostMatrixUserId: "@threema_echoecho:localhost",
        text: "bob"
      }
    ]
  );
});

void test("sets ghost display name from senderName and uses it as room name", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const router = new ThreemaIncomingTextRouter({
    events: new InMemoryBridgeEventStore(),
    matrixRooms,
    portals,
    remoteUsers,
    displaynameTemplate: "{{.Name}} (Threema)"
  });

  await router.routeIncomingText({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaMessageId: "msg-1",
    threemaConversationId: "contact-ECHOECHO",
    senderThreemaIdentity: "ECHOECHO",
    senderName: "Echo Echo",
    text: "hi"
  });

  assert.deepEqual(matrixRooms.ensuredRooms, [
    {
      portalKey: "@alice:localhost|alice-login|contact-ECHOECHO",
      ownerMatrixUserId: "@alice:localhost",
      ghostMatrixUserId: "@threema_echoecho:localhost",
      suggestedName: "Echo Echo (Threema)"
    }
  ]);
  assert.deepEqual(matrixRooms.ensuredProfiles, [
    { ghostUserId: "@threema_echoecho:localhost", displayName: "Echo Echo (Threema)" }
  ]);
});

void test("updates ghost display name on subsequent messages without re-creating the room", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const router = new ThreemaIncomingTextRouter({
    events: new InMemoryBridgeEventStore(),
    matrixRooms,
    portals,
    remoteUsers,
    displaynameTemplate: "{{.Name}} (Threema)"
  });

  await router.routeIncomingText({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaMessageId: "msg-1",
    threemaConversationId: "contact-ECHOECHO",
    senderThreemaIdentity: "ECHOECHO",
    senderName: "Echo Echo",
    text: "first"
  });
  await router.routeIncomingText({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaMessageId: "msg-2",
    threemaConversationId: "contact-ECHOECHO",
    senderThreemaIdentity: "ECHOECHO",
    senderName: "Echo Echo Renamed",
    text: "second"
  });

  assert.equal(matrixRooms.ensuredRooms.length, 1, "portal room created only once");
  assert.equal(matrixRooms.ensuredProfiles.length, 2, "profile updated on each message");
  assert.equal(matrixRooms.ensuredProfiles[1]?.displayName, "Echo Echo Renamed (Threema)");
  assert.deepEqual(
    matrixRooms.renamedRooms,
    [
      {
        roomId: "!room-1:localhost",
        ghostMatrixUserId: "@threema_echoecho:localhost",
        name: "Echo Echo Renamed (Threema)"
      }
    ],
    "room renamed when display name changes"
  );
});

void test("routes incoming Threema image to Matrix as m.image via uploadAndSendMediaAsGhost", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const router = new ThreemaIncomingTextRouter({
    events: new InMemoryBridgeEventStore(),
    matrixRooms,
    portals,
    remoteUsers
  });

  const fakeImageBytes = Buffer.from("fake-image-data");

  const result = await router.routeIncomingMedia({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaMessageId: "media-msg-1",
    threemaConversationId: "contact-ECHOECHO",
    senderThreemaIdentity: "ECHOECHO",
    senderName: "Echo Echo",
    media: {
      type: "image",
      mimeType: "image/jpeg",
      fileName: "photo.jpg",
      caption: "Look at this!",
      bytes: fakeImageBytes
    }
  });

  assert.equal(result.portal.matrixRoomId, "!room-1:localhost");
  assert.equal(result.remoteUser.matrixUserId, "@threema_echoecho:localhost");
  assert.equal(matrixRooms.sentTexts.length, 0, "no text sent");
  assert.equal(matrixRooms.sentMedia.length, 1);
  assert.deepEqual(matrixRooms.sentMedia[0], {
    roomId: "!room-1:localhost",
    ghostMatrixUserId: "@threema_echoecho:localhost",
    media: {
      type: "image",
      mimeType: "image/jpeg",
      fileName: "photo.jpg",
      caption: "Look at this!",
      bytes: fakeImageBytes
    },
    transactionId: "threema-ECHOECHO-media-msg-1"
  });
});

void test("reuses portal for media messages after text messages", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const router = new ThreemaIncomingTextRouter({
    events: new InMemoryBridgeEventStore(),
    matrixRooms,
    portals,
    remoteUsers
  });

  await router.routeIncomingText({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaMessageId: "msg-1",
    threemaConversationId: "contact-ECHOECHO",
    senderThreemaIdentity: "ECHOECHO",
    text: "hello"
  });

  await router.routeIncomingMedia({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaMessageId: "msg-2",
    threemaConversationId: "contact-ECHOECHO",
    senderThreemaIdentity: "ECHOECHO",
    media: { type: "file", mimeType: "application/pdf", fileName: "doc.pdf", bytes: Buffer.from("pdf") }
  });

  assert.equal(matrixRooms.ensuredRooms.length, 1, "portal created only once");
  assert.equal(matrixRooms.sentTexts.length, 1);
  assert.equal(matrixRooms.sentMedia.length, 1);
  assert.equal(matrixRooms.sentMedia[0]?.roomId, "!room-1:localhost");
});

// --- formatGhostDisplayName unit tests ---

void test("formatGhostDisplayName: uses name when available", () => {
  assert.equal(formatGhostDisplayName("{{.Name}} (Threema)", "Alice", "AAAAAAAA"), "Alice (Threema)");
});

void test("formatGhostDisplayName: falls back to identity when name is undefined", () => {
  assert.equal(formatGhostDisplayName("{{.Name}} (Threema)", undefined, "AAAAAAAA"), "AAAAAAAA (Threema)");
});

void test("formatGhostDisplayName: supports {{.Identity}} placeholder", () => {
  assert.equal(formatGhostDisplayName("{{.Name}} [{{.Identity}}]", "Alice", "AAAAAAAA"), "Alice [AAAAAAAA]");
});

void test("formatGhostDisplayName: default template {{.Name}} returns name as-is", () => {
  assert.equal(formatGhostDisplayName("{{.Name}}", "Alice", "AAAAAAAA"), "Alice");
});

void test("formatGhostDisplayName: identity-only template ignores name", () => {
  assert.equal(formatGhostDisplayName("{{.Identity}}", "Alice", "AAAAAAAA"), "AAAAAAAA");
});

// --- Group message routing tests ---

void test("routes incoming Threema group text to a Matrix group room", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const router = new ThreemaIncomingTextRouter({
    events: new InMemoryBridgeEventStore(),
    matrixRooms,
    portals,
    remoteUsers,
    displaynameTemplate: "{{.Name}} (Threema)"
  });

  const result = await router.routeIncomingGroupText({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaMessageId: "group-msg-1",
    threemaConversationId: "group-ECHOECHO-abcdef0123456789",
    senderThreemaIdentity: "SENDER01",
    senderName: "Bob",
    groupName: "Team Chat",
    text: "Hey everyone!"
  });

  assert.equal(result.portal.matrixRoomId, "!group-1:localhost");
  assert.equal(result.portal.conversationType, "group");
  assert.equal(result.remoteUser.matrixUserId, "@threema_sender01:localhost");
  assert.equal(matrixRooms.ensuredRooms.length, 0, "no DM room created");
  assert.equal(matrixRooms.ensuredGroupRooms.length, 1);
  assert.deepEqual(matrixRooms.ensuredGroupRooms[0], {
    portalKey: "@alice:localhost|alice-login|group-ECHOECHO-abcdef0123456789",
    ownerMatrixUserId: "@alice:localhost",
    ghostMatrixUserId: "@threema_sender01:localhost",
    roomName: "Team Chat",
    initialMemberGhostUserIds: undefined
  });
  assert.equal(matrixRooms.sentTexts[0]?.text, "Hey everyone!");
});

void test("reuses group portal room for subsequent group messages", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const router = new ThreemaIncomingTextRouter({
    events: new InMemoryBridgeEventStore(),
    matrixRooms,
    portals,
    remoteUsers
  });

  const groupConversationId = "group-ECHOECHO-abcdef0123456789";

  await router.routeIncomingGroupText({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaMessageId: "msg-1",
    threemaConversationId: groupConversationId,
    senderThreemaIdentity: "SENDER01",
    groupName: "Team",
    text: "first"
  });
  await router.routeIncomingGroupText({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaMessageId: "msg-2",
    threemaConversationId: groupConversationId,
    senderThreemaIdentity: "SENDER02",
    groupName: "Team",
    text: "second"
  });

  assert.equal(matrixRooms.ensuredGroupRooms.length, 1, "group room created only once");
  assert.equal(matrixRooms.sentTexts.length, 2);
  assert.equal(matrixRooms.sentTexts[0]?.roomId, "!group-1:localhost");
  assert.equal(matrixRooms.sentTexts[1]?.roomId, "!group-1:localhost");
  assert.equal(matrixRooms.sentTexts[1]?.ghostMatrixUserId, "@threema_sender02:localhost");
});

void test("routes incoming Threema group media to Matrix group room", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const router = new ThreemaIncomingTextRouter({
    events: new InMemoryBridgeEventStore(),
    matrixRooms,
    portals,
    remoteUsers
  });

  const result = await router.routeIncomingGroupMedia({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaMessageId: "media-msg-1",
    threemaConversationId: "group-ECHOECHO-abcdef0123456789",
    senderThreemaIdentity: "SENDER01",
    groupName: "Team Chat",
    media: { type: "image", mimeType: "image/jpeg", bytes: Buffer.from("img") }
  });

  assert.equal(result.portal.conversationType, "group");
  assert.equal(matrixRooms.sentMedia.length, 1);
  assert.equal(matrixRooms.sentTexts.length, 0);
});

// --- Stale portal recovery tests ---

class ForbiddenOnFirstSendRoomService extends FakeMatrixRoomService {
  public failNextSend = false;

  public override async sendTextAsGhost(options: SendTextAsGhostOptions): Promise<{ readonly matrixEventId: string }> {
    if (this.failNextSend) {
      this.failNextSend = false;
      const err = Object.assign(new Error("You are not invited to this room."), {
        errcode: "M_FORBIDDEN"
      });
      throw err;
    }
    return super.sendTextAsGhost(options);
  }
}

void test("recreates stale portal and retries send when M_FORBIDDEN is thrown", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new ForbiddenOnFirstSendRoomService();
  const router = new ThreemaIncomingTextRouter({
    events: new InMemoryBridgeEventStore(),
    matrixRooms,
    portals,
    remoteUsers
  });

  // Create an initial portal (simulates a persisted-across-restart stale portal).
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    matrixRoomId: "!stale-room:localhost",
    conversationType: "direct"
  });

  // Make the first send attempt fail with M_FORBIDDEN.
  matrixRooms.failNextSend = true;

  const result = await router.routeIncomingText({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaMessageId: "msg-1",
    threemaConversationId: "contact-ECHOECHO",
    senderThreemaIdentity: "ECHOECHO",
    text: "hello"
  });

  // A new room should have been created (the recovery path creates a new portal).
  assert.equal(matrixRooms.ensuredRooms.length, 1, "new room created after stale portal recovery");
  assert.equal(result.portal.matrixRoomId, "!room-1:localhost", "message routed to the new room");
  assert.equal(matrixRooms.sentTexts.length, 1, "message was delivered after recovery");
  assert.equal(matrixRooms.sentTexts[0]?.text, "hello");

  // Old stale portal should be gone from the store; the new one is used.
  const portalInDb = await portals.getPortalByConversation("@alice:localhost", "alice-login", "contact-ECHOECHO");
  assert.equal(portalInDb?.matrixRoomId, "!room-1:localhost", "portal store updated to new room");
});

void test("duplicate threemaMessageId returns undefined and sends to Matrix only once", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const events = new InMemoryBridgeEventStore();
  const router = new ThreemaIncomingTextRouter({ events, matrixRooms, portals, remoteUsers });

  const event = {
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaMessageId: "dup-msg",
    threemaConversationId: "ECHOECHO",
    senderThreemaIdentity: "ECHOECHO",
    text: "hello"
  };

  const first = await router.routeIncomingText(event);
  assert.notEqual(first, undefined);

  const second = await router.routeIncomingText(event);
  assert.equal(second, undefined, "duplicate is dropped");

  assert.equal(matrixRooms.sentTexts.length, 1, "Matrix send happens exactly once");
});

void test("concurrent first-contact messages create exactly one Matrix room and neither drops", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  // Room service that yields a couple of microtasks before returning, to expose any race
  // between two concurrent provisioning paths for the same brand-new conversation.
  const matrixRooms = new (class extends FakeMatrixRoomService {
    public override async ensureDirectRoom(options: EnsureDirectRoomOptions): Promise<string> {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return super.ensureDirectRoom(options);
    }
  })();
  const events = new InMemoryBridgeEventStore();
  const router = new ThreemaIncomingTextRouter({ events, matrixRooms, portals, remoteUsers });

  const base = {
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "ECHOECHO",
    senderThreemaIdentity: "ECHOECHO"
  };

  const [a, b] = await Promise.all([
    router.routeIncomingText({ ...base, threemaMessageId: "msg-a", text: "a" }),
    router.routeIncomingText({ ...base, threemaMessageId: "msg-b", text: "b" })
  ]);

  assert.notEqual(a, undefined, "first concurrent call delivered");
  assert.notEqual(b, undefined, "second concurrent call delivered");
  assert.equal(matrixRooms.ensuredRooms.length, 1, "exactly one Matrix room created");
  assert.equal(a?.portal.matrixRoomId, b?.portal.matrixRoomId, "both routed to the same portal");
  assert.equal(matrixRooms.sentTexts.length, 2, "both messages delivered");
});

void test("does not suppress non-M_FORBIDDEN errors during send", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new (class extends FakeMatrixRoomService {
    public override sendTextAsGhost(): Promise<never> {
      return Promise.reject(Object.assign(new Error("Internal Server Error"), { httpStatus: 500 }));
    }
  })();
  const router = new ThreemaIncomingTextRouter({
    events: new InMemoryBridgeEventStore(),
    matrixRooms,
    portals,
    remoteUsers
  });

  await assert.rejects(
    () =>
      router.routeIncomingText({
        ownerMatrixUserId: "@alice:localhost",
        loginId: "alice-login",
        threemaMessageId: "msg-1",
        threemaConversationId: "contact-ECHOECHO",
        senderThreemaIdentity: "ECHOECHO",
        text: "hello"
      }),
    /Internal Server Error/
  );
});

// --- Incoming reaction routing (Threema → Matrix) ---

interface ReactionFixture {
  router: ThreemaIncomingTextRouter;
  matrixRooms: FakeMatrixRoomService;
  reactions: InMemoryReactionStore;
}

async function reactionFixture(conversationId = "contact-ECHOECHO"): Promise<ReactionFixture> {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const events = new InMemoryBridgeEventStore();
  const reactions = new InMemoryReactionStore();
  const router = new ThreemaIncomingTextRouter({ events, matrixRooms, portals, remoteUsers, reactions });

  // Seed a bridged message: Threema "tmid-1" ↔ Matrix "$orig-1", plus its portal.
  await events.recordEvent({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    direction: "threema-to-matrix",
    matrixEventId: "$orig-1",
    threemaMessageId: "tmid-1"
  });
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: conversationId,
    matrixRoomId: "!room-1:localhost",
    conversationType: conversationId.startsWith("group-") ? "group" : "direct"
  });

  return { router, matrixRooms, reactions };
}

void test("incoming reaction is mirrored as an m.reaction from the reactor ghost", async () => {
  const { router, matrixRooms } = await reactionFixture();

  await router.routeIncomingReaction({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    senderThreemaIdentity: "ECHOECHO",
    targetThreemaMessageId: "tmid-1",
    emoji: "👍",
    action: "apply",
    transactionId: "txn-1"
  });

  assert.deepEqual(matrixRooms.sentReactions, [
    {
      roomId: "!room-1:localhost",
      ghostMatrixUserId: "@threema_echoecho:localhost",
      targetEventId: "$orig-1",
      emoji: "👍",
      transactionId: "txn-1"
    }
  ]);
});

void test("a reaction is sent again if the bridge ended before it knew the event ID", async () => {
  const { router, matrixRooms, reactions } = await reactionFixture();
  const event = {
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    senderThreemaIdentity: "ECHOECHO",
    targetThreemaMessageId: "tmid-1",
    emoji: "👍",
    action: "apply" as const
  };
  await reactions.recordReaction({ ...event, senderIdentity: "ECHOECHO", direction: "threema-to-matrix" });
  await router.routeIncomingReaction(event);
  await router.routeIncomingReaction({ ...event, action: "withdraw" });
  assert.equal(matrixRooms.sentReactions.length, 1);
  assert.equal(matrixRooms.redactedEvents.length, 1);
});

void test("incoming reaction is deduped across observer re-fires", async () => {
  const { router, matrixRooms } = await reactionFixture();
  const event = {
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    senderThreemaIdentity: "ECHOECHO",
    targetThreemaMessageId: "tmid-1",
    emoji: "👍",
    action: "apply" as const
  };

  await router.routeIncomingReaction(event);
  await router.routeIncomingReaction(event);

  assert.equal(matrixRooms.sentReactions.length, 1, "reaction mirrored exactly once");
});

void test("incoming reaction on an unmapped message is dropped (no-op)", async () => {
  const { router, matrixRooms } = await reactionFixture();

  await router.routeIncomingReaction({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    senderThreemaIdentity: "ECHOECHO",
    targetThreemaMessageId: "unknown-tmid",
    emoji: "👍",
    action: "apply"
  });

  assert.equal(matrixRooms.sentReactions.length, 0, "no reaction sent for unknown target");
});

void test("incoming reaction withdraw redacts the mirrored reaction event", async () => {
  const { router, matrixRooms } = await reactionFixture();
  const base = {
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    senderThreemaIdentity: "ECHOECHO",
    targetThreemaMessageId: "tmid-1",
    emoji: "👍"
  };

  await router.routeIncomingReaction({ ...base, action: "apply" });
  await router.routeIncomingReaction({ ...base, action: "withdraw" });

  assert.deepEqual(matrixRooms.redactedEvents, [
    {
      roomId: "!room-1:localhost",
      ghostMatrixUserId: "@threema_echoecho:localhost",
      eventId: "$reaction-1"
    }
  ]);

  // After withdrawal a fresh apply of the same emoji is mirrored again (dedup row cleared).
  await router.routeIncomingReaction({ ...base, action: "apply" });
  assert.equal(matrixRooms.sentReactions.length, 2, "re-applied after withdrawal");
});

// --- Own-event mirroring via double puppeting (#22/#23) ---

class RecordingOwnerPuppetService implements OwnerPuppetService {
  public enabled = true;
  /** When set, sendMessageAsOwner/sendMediaAsOwner return undefined (degraded fallback). */
  public degraded = false;
  public readonly sentReceipts: Array<{ owner: string; roomId: string; eventId: string }> = [];
  public readonly sentReactions: Array<{ owner: string; roomId: string; targetEventId: string; emoji: string }> = [];
  public readonly redactions: Array<{ owner: string; roomId: string; eventId: string }> = [];
  public readonly sentMessages: Array<{
    owner: string;
    roomId: string;
    text: string;
    inReplyToEventId: string | undefined;
  }> = [];
  public readonly sentMedia: Array<{ owner: string; roomId: string; fileName: string | undefined }> = [];

  public isEnabled(): boolean {
    return this.enabled;
  }

  public sendReadReceiptAsOwner(owner: string, roomId: string, eventId: string): Promise<void> {
    this.sentReceipts.push({ owner, roomId, eventId });
    return Promise.resolve();
  }

  public sendReactionAsOwner(
    owner: string,
    roomId: string,
    targetEventId: string,
    emoji: string
  ): Promise<{ readonly matrixEventId: string } | undefined> {
    this.sentReactions.push({ owner, roomId, targetEventId, emoji });
    return Promise.resolve({ matrixEventId: `$own-reaction-${this.sentReactions.length}` });
  }

  public redactAsOwner(owner: string, roomId: string, eventId: string): Promise<void> {
    this.redactions.push({ owner, roomId, eventId });
    return Promise.resolve();
  }

  public sendMessageAsOwner(
    owner: string,
    roomId: string,
    options: { readonly text: string; readonly inReplyToEventId?: string }
  ): Promise<{ readonly matrixEventId: string } | undefined> {
    this.sentMessages.push({ owner, roomId, text: options.text, inReplyToEventId: options.inReplyToEventId });
    if (this.degraded) return Promise.resolve(undefined);
    return Promise.resolve({ matrixEventId: `$own-message-${this.sentMessages.length}` });
  }

  public sendMediaAsOwner(
    owner: string,
    roomId: string,
    media: { readonly fileName?: string }
  ): Promise<{ readonly matrixEventId: string } | undefined> {
    this.sentMedia.push({ owner, roomId, fileName: media.fileName });
    if (this.degraded) return Promise.resolve(undefined);
    return Promise.resolve({ matrixEventId: `$own-media-${this.sentMedia.length}` });
  }

  public async getMessageContent(): Promise<undefined> {
    return undefined;
  }
}

interface OwnEventFixture extends ReactionFixture {
  doublePuppet: RecordingOwnerPuppetService;
  events: InMemoryBridgeEventStore;
  portals: InMemoryPortalStore;
}

async function ownEventFixture(): Promise<OwnEventFixture> {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const events = new InMemoryBridgeEventStore();
  const reactions = new InMemoryReactionStore();
  const doublePuppet = new RecordingOwnerPuppetService();
  const router = new ThreemaIncomingTextRouter({
    events,
    matrixRooms,
    portals,
    remoteUsers,
    reactions,
    doublePuppet
  });

  await events.recordEvent({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    direction: "threema-to-matrix",
    matrixEventId: "$orig-1",
    threemaMessageId: "tmid-1"
  });
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    matrixRoomId: "!room-1:localhost",
    conversationType: "direct"
  });

  return { router, matrixRooms, reactions, doublePuppet, events, portals };
}

void test("own read receipt is mirrored as the owner on the mapped event", async () => {
  const { router, doublePuppet } = await ownEventFixture();

  await router.routeOwnReadReceipt({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    threemaMessageId: "tmid-1"
  });

  assert.deepEqual(doublePuppet.sentReceipts, [
    { owner: "@alice:localhost", roomId: "!room-1:localhost", eventId: "$orig-1" }
  ]);
});

void test("own read receipt on an unmapped message or with disabled service is a no-op", async () => {
  const { router, doublePuppet } = await ownEventFixture();

  await router.routeOwnReadReceipt({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    threemaMessageId: "unknown-tmid"
  });
  assert.equal(doublePuppet.sentReceipts.length, 0);

  doublePuppet.enabled = false;
  await router.routeOwnReadReceipt({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    threemaMessageId: "tmid-1"
  });
  assert.equal(doublePuppet.sentReceipts.length, 0);
});

void test("own reaction is mirrored as the owner, deduped, and withdrawable", async () => {
  const { router, doublePuppet } = await ownEventFixture();
  const base = {
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    senderThreemaIdentity: "MYOWNID1",
    targetThreemaMessageId: "tmid-1",
    emoji: "👍"
  };

  await router.routeOwnReaction({ ...base, action: "apply" });
  assert.deepEqual(doublePuppet.sentReactions, [
    { owner: "@alice:localhost", roomId: "!room-1:localhost", targetEventId: "$orig-1", emoji: "👍" }
  ]);

  // Observer re-fire is deduped through the reactions store.
  await router.routeOwnReaction({ ...base, action: "apply" });
  assert.equal(doublePuppet.sentReactions.length, 1);

  // Withdraw redacts the mirrored owner reaction and clears the dedup row.
  await router.routeOwnReaction({ ...base, action: "withdraw" });
  assert.deepEqual(doublePuppet.redactions, [
    { owner: "@alice:localhost", roomId: "!room-1:localhost", eventId: "$own-reaction-1" }
  ]);
  await router.routeOwnReaction({ ...base, action: "apply" });
  assert.equal(doublePuppet.sentReactions.length, 2, "re-applied after withdrawal");
});

void test("own reaction on an unmapped message is dropped; absent service never throws", async () => {
  const { router, doublePuppet } = await ownEventFixture();

  await router.routeOwnReaction({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    senderThreemaIdentity: "MYOWNID1",
    targetThreemaMessageId: "unknown-tmid",
    emoji: "👍",
    action: "apply"
  });
  assert.equal(doublePuppet.sentReactions.length, 0);

  // Router without a doublePuppet dep: routes are silent no-ops.
  const { router: bareRouter } = await reactionFixture();
  await bareRouter.routeOwnReaction({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    senderThreemaIdentity: "MYOWNID1",
    targetThreemaMessageId: "tmid-1",
    emoji: "👍",
    action: "apply"
  });
  await bareRouter.routeOwnReadReceipt({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    threemaMessageId: "tmid-1"
  });
});

// --- Own-message mirroring via double puppeting (WP8/#60) ---

void test("own text message is mirrored as the owner in an existing 1:1 portal", async () => {
  const { router, doublePuppet, matrixRooms } = await ownEventFixture();

  await router.routeOwnMessage({
    ownerMatrixUserId: "@alice:localhost",
    createdAt: new Date(),
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    threemaMessageId: "own-tmid-1",
    body: "hi from my phone"
  });

  assert.deepEqual(doublePuppet.sentMessages, [
    { owner: "@alice:localhost", roomId: "!room-1:localhost", text: "hi from my phone", inReplyToEventId: undefined }
  ]);
  // No new portal/room created — the existing one is reused.
  assert.equal(matrixRooms.ensuredRooms.length, 0);
});

void test("own text message records the resulting event so it maps, and echoes are suppressed", async () => {
  const { router, doublePuppet, events } = await ownEventFixture();

  await router.routeOwnMessage({
    ownerMatrixUserId: "@alice:localhost",
    createdAt: new Date(),
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    threemaMessageId: "own-tmid-2",
    body: "second message"
  });

  assert.equal(doublePuppet.sentMessages.length, 1);
  const recorded = (await events.listEvents("@alice:localhost")).find((e) => e.threemaMessageId === "own-tmid-2");
  assert.ok(recorded, "own message maps to the sent Matrix event");
  assert.equal(recorded?.direction, "threema-to-matrix");
  assert.equal(recorded?.matrixEventId, "$own-message-1");
});

void test("own text message creates a new 1:1 portal when none exists yet", async () => {
  // Dedicated fixture (not ownEventFixture()): that fixture pre-seeds a "contact-ECHOECHO" portal
  // directly in the store, out-of-band from FakeMatrixRoomService's own room-id counter, which would
  // collide with the counter's first real ensureDirectRoom() call here.
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const events = new InMemoryBridgeEventStore();
  const doublePuppet = new RecordingOwnerPuppetService();
  const router = new ThreemaIncomingTextRouter({ events, matrixRooms, portals, remoteUsers, doublePuppet });

  await router.routeOwnMessage({
    ownerMatrixUserId: "@alice:localhost",
    createdAt: new Date(),
    loginId: "alice-login",
    threemaConversationId: "contact-NEWCONTACT",
    threemaMessageId: "own-tmid-new",
    body: "texting someone new from my phone"
  });

  assert.equal(matrixRooms.ensuredRooms.length, 1);
  assert.equal(matrixRooms.ensuredRooms[0]?.ghostMatrixUserId, "@threema_newcontact:localhost");
  assert.deepEqual(doublePuppet.sentMessages, [
    {
      owner: "@alice:localhost",
      roomId: "!room-1:localhost",
      text: "texting someone new from my phone",
      inReplyToEventId: undefined
    }
  ]);
});

void test("own message with a quote resolves to a Matrix reply", async () => {
  const { router, doublePuppet } = await ownEventFixture();

  await router.routeOwnMessage({
    ownerMatrixUserId: "@alice:localhost",
    createdAt: new Date(),
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    threemaMessageId: "own-tmid-3",
    body: "replying from my phone",
    quotedThreemaMessageId: "tmid-1"
  });

  assert.deepEqual(doublePuppet.sentMessages, [
    {
      owner: "@alice:localhost",
      roomId: "!room-1:localhost",
      text: "replying from my phone",
      inReplyToEventId: "$orig-1"
    }
  ]);
});

void test("own media message is uploaded and sent as the owner", async () => {
  const { router, doublePuppet } = await ownEventFixture();

  await router.routeOwnMessage({
    ownerMatrixUserId: "@alice:localhost",
    createdAt: new Date(),
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    threemaMessageId: "own-media-tmid-1",
    media: { type: "image", mimeType: "image/jpeg", fileName: "photo.jpg", bytes: Buffer.from("fake") }
  });

  assert.deepEqual(doublePuppet.sentMedia, [
    { owner: "@alice:localhost", roomId: "!room-1:localhost", fileName: "photo.jpg" }
  ]);
});

void test("own message echo backstop: a threemaMessageId already mapped to a bridged event is skipped", async () => {
  const { router, doublePuppet, events } = await ownEventFixture();

  // Simulate AppServiceTextMessageRouter's Matrix→Threema claim + attach for a bridge-sent message.
  await events.recordEvent({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    direction: "matrix-to-threema",
    matrixEventId: "$bridge-sent-1",
    threemaMessageId: "bridge-echo-tmid"
  });

  await router.routeOwnMessage({
    ownerMatrixUserId: "@alice:localhost",
    createdAt: new Date(),
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    threemaMessageId: "bridge-echo-tmid",
    body: "this is the reflection of our own send"
  });

  assert.equal(doublePuppet.sentMessages.length, 0, "must not re-mirror a bridge-sent echo");
});

void test("own message in a group with no existing portal is a no-op (no group metadata to create one)", async () => {
  const { router, doublePuppet } = await ownEventFixture();

  await router.routeOwnMessage({
    ownerMatrixUserId: "@alice:localhost",
    createdAt: new Date(),
    loginId: "alice-login",
    threemaConversationId: "group-CREATOR1-ab12cd34ef567890",
    threemaMessageId: "own-group-tmid-1",
    body: "first message in a brand new group, from my phone"
  });

  assert.equal(doublePuppet.sentMessages.length, 0);
});

void test("own message in an existing group portal is mirrored as the owner", async () => {
  const { router, doublePuppet, portals } = await ownEventFixture();
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "group-CREATOR1-ab12cd34ef567890",
    matrixRoomId: "!group-room:localhost",
    conversationType: "group"
  });

  await router.routeOwnMessage({
    ownerMatrixUserId: "@alice:localhost",
    createdAt: new Date(),
    loginId: "alice-login",
    threemaConversationId: "group-CREATOR1-ab12cd34ef567890",
    threemaMessageId: "own-group-tmid-2",
    body: "typed in the group on my phone"
  });

  assert.deepEqual(doublePuppet.sentMessages, [
    {
      owner: "@alice:localhost",
      roomId: "!group-room:localhost",
      text: "typed in the group on my phone",
      inReplyToEventId: undefined
    }
  ]);
});

void test("own message is a no-op when disabled or the service is absent", async () => {
  const { router, doublePuppet } = await ownEventFixture();

  doublePuppet.enabled = false;
  await router.routeOwnMessage({
    ownerMatrixUserId: "@alice:localhost",
    createdAt: new Date(),
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    threemaMessageId: "own-tmid-disabled",
    body: "should not mirror"
  });
  assert.equal(doublePuppet.sentMessages.length, 0);

  const { router: bareRouter } = await reactionFixture();
  await bareRouter.routeOwnMessage({
    ownerMatrixUserId: "@alice:localhost",
    createdAt: new Date(),
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    threemaMessageId: "own-tmid-no-service",
    body: "should not throw"
  });
});

void test("own message degraded fallback (single-puppet) does not record a bogus event mapping", async () => {
  const { router, doublePuppet, events } = await ownEventFixture();
  doublePuppet.degraded = true;

  await router.routeOwnMessage({
    ownerMatrixUserId: "@alice:localhost",
    createdAt: new Date(),
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    threemaMessageId: "own-tmid-degraded",
    body: "mint failed, degraded"
  });

  assert.equal(doublePuppet.sentMessages.length, 1, "the send was attempted");
  const recorded = (await events.listEvents("@alice:localhost")).find(
    (e) => e.threemaMessageId === "own-tmid-degraded"
  );
  assert.equal(recorded, undefined, "no event id to record on degraded fallback");
});

// --- Incoming edit / delete routing (Threema → Matrix) ---

void test("incoming Threema edit is mirrored as an m.replace from the original sender ghost", async () => {
  const { router, matrixRooms } = await reactionFixture();

  await router.routeIncomingEdit({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    senderThreemaIdentity: "ECHOECHO",
    targetThreemaMessageId: "tmid-1",
    newText: "edited text"
  });

  assert.deepEqual(matrixRooms.sentEdits, [
    {
      roomId: "!room-1:localhost",
      ghostMatrixUserId: "@threema_echoecho:localhost",
      targetEventId: "$orig-1",
      newText: "edited text"
    }
  ]);
});

void test("incoming Threema edit on an unmapped message is dropped (no-op)", async () => {
  const { router, matrixRooms } = await reactionFixture();

  await router.routeIncomingEdit({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    senderThreemaIdentity: "ECHOECHO",
    targetThreemaMessageId: "unmapped",
    newText: "edited text"
  });

  assert.equal(matrixRooms.sentEdits.length, 0);
});

void test("incoming Threema delete redacts the mirrored Matrix event", async () => {
  const { router, matrixRooms } = await reactionFixture();

  await router.routeIncomingDelete({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    senderThreemaIdentity: "ECHOECHO",
    targetThreemaMessageId: "tmid-1"
  });

  assert.deepEqual(matrixRooms.redactedEvents, [
    {
      roomId: "!room-1:localhost",
      ghostMatrixUserId: "@threema_echoecho:localhost",
      eventId: "$orig-1"
    }
  ]);
});

void test("incoming Threema delete on an unmapped message is dropped (no-op)", async () => {
  const { router, matrixRooms } = await reactionFixture();

  await router.routeIncomingDelete({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    senderThreemaIdentity: "ECHOECHO",
    targetThreemaMessageId: "unmapped"
  });

  assert.equal(matrixRooms.redactedEvents.length, 0);
});

// --- Incoming read receipt routing (Threema → Matrix) ---

void test("incoming read receipt advances the contact ghost's read marker", async () => {
  const { router, matrixRooms } = await reactionFixture();

  await router.routeIncomingReadReceipt({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    threemaMessageId: "tmid-1"
  });

  assert.deepEqual(matrixRooms.sentReadReceipts, [
    {
      roomId: "!room-1:localhost",
      ghostMatrixUserId: "@threema_echoecho:localhost",
      eventId: "$orig-1"
    }
  ]);
});

void test("incoming read receipt on an unmapped message is dropped", async () => {
  const { router, matrixRooms } = await reactionFixture();

  await router.routeIncomingReadReceipt({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "contact-ECHOECHO",
    threemaMessageId: "unknown-tmid"
  });

  assert.equal(matrixRooms.sentReadReceipts.length, 0);
});

void test("sets ghost avatar when senderAvatarBytes is provided for the first time", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const events = new InMemoryBridgeEventStore();
  const router = new ThreemaIncomingTextRouter({ portals, remoteUsers, matrixRooms, events });

  const avatarBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02]); // JPEG magic

  await router.routeIncomingText({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaMessageId: "tmid-1",
    threemaConversationId: "contact-AVATARXX",
    senderThreemaIdentity: "AVATARXX",
    senderName: "Avatar User",
    senderAvatarBytes: avatarBytes,
    text: "hello"
  });

  assert.equal(matrixRooms.ensuredAvatars.length, 1);
  assert.equal(matrixRooms.ensuredAvatars[0]?.ghostUserId, "@threema_avatarxx:localhost");
});

void test("does not re-upload ghost avatar when senderAvatarBytes is unchanged", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const events = new InMemoryBridgeEventStore();
  const router = new ThreemaIncomingTextRouter({ portals, remoteUsers, matrixRooms, events });

  const avatarBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02]);

  for (const id of ["tmid-1", "tmid-2", "tmid-3"]) {
    await router.routeIncomingText({
      ownerMatrixUserId: "@alice:localhost",
      loginId: "alice-login",
      threemaMessageId: id,
      threemaConversationId: "contact-AVATARXX",
      senderThreemaIdentity: "AVATARXX",
      senderAvatarBytes: avatarBytes,
      text: "hello"
    });
  }

  // Only uploaded once despite three messages with the same avatar
  assert.equal(matrixRooms.ensuredAvatars.length, 1);
});

void test("re-uploads ghost avatar when senderAvatarBytes changes", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const events = new InMemoryBridgeEventStore();
  const router = new ThreemaIncomingTextRouter({ portals, remoteUsers, matrixRooms, events });

  const avatarV1 = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02]);
  const avatarV2 = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x03, 0x04]);

  await router.routeIncomingText({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaMessageId: "tmid-1",
    threemaConversationId: "contact-AVATARXX",
    senderThreemaIdentity: "AVATARXX",
    senderAvatarBytes: avatarV1,
    text: "hello"
  });

  await router.routeIncomingText({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaMessageId: "tmid-2",
    threemaConversationId: "contact-AVATARXX",
    senderThreemaIdentity: "AVATARXX",
    senderAvatarBytes: avatarV2,
    text: "updated pic"
  });

  // Uploaded twice: once for v1, once for v2
  assert.equal(matrixRooms.ensuredAvatars.length, 2);
});

// Drain all pending microtasks so fire-and-forget background syncs complete before asserting.
async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

// --- Changes that do not reach the homeserver (#156) ---

const away = () => new Error("connect ECONNREFUSED");
const refusal = () => Object.assign(new Error("M_FORBIDDEN"), { errcode: "M_FORBIDDEN", statusCode: 403 });

/** The first call of `method` throws. Returns the number of all calls. */
function failFirst(rooms: FakeMatrixRoomService, method: keyof FakeMatrixRoomService, error: () => Error) {
  const works = (rooms[method] as (...args: unknown[]) => Promise<unknown>).bind(rooms);
  const calls = { count: 0 };
  Object.assign(rooms, {
    [method]: (...args: unknown[]) => (calls.count++ === 0 ? Promise.reject(error()) : works(...args))
  });
  return calls;
}

function changesFixture() {
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const stores = { portals: new InMemoryPortalStore(), remoteUsers, events: new InMemoryBridgeEventStore() };
  const matrixRooms = new FakeMatrixRoomService();
  const chat = { ownerMatrixUserId: "@alice:localhost", loginId: "alice-login", senderThreemaIdentity: "SENDER01" };
  let count = 0;
  const start = () => {
    const router = new ThreemaIncomingTextRouter({ ...stores, matrixRooms, avatarWaitMs: 50 });
    return {
      direct: (more: object) => {
        const id = { threemaMessageId: `${++count}`, threemaConversationId: "contact-SENDER01" };
        return router.routeIncomingText({ ...chat, ...id, text: "x", ...more });
      },
      group: async (more: object) => {
        const id = { threemaMessageId: `${++count}`, threemaConversationId: "group-SENDER01-aabb" };
        await router.routeIncomingGroupText({ ...chat, ...id, groupName: "Team", text: "x", ...more });
        await flushMicrotasks();
      }
    };
  };
  return { ...start(), start, matrixRooms, remoteUsers };
}

const PICTURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

for (const [answer, error, repeats] of [
  ["gets no answer", away, true],
  ["is refused", refusal, false]
] as const) {
  void test(`a contact's picture that ${answer} is ${repeats ? "" : "not "}sent again with the next message`, async () => {
    const { direct, start, matrixRooms } = changesFixture();
    const calls = failFirst(matrixRooms, "ensureGhostAvatar", error);
    await direct({ senderAvatarBytes: PICTURE });
    await direct({ senderAvatarBytes: PICTURE });
    await direct({ senderAvatarBytes: PICTURE });
    assert.equal(calls.count, repeats ? 2 : 1);
    await start().direct({ senderAvatarBytes: PICTURE });
    assert.equal(calls.count, 2, "after a restart, only the refused one is tried again");
  });

  for (const [change, method, before, after] of [
    ["name", "setRoomName", {}, { groupName: "New" }],
    ["picture", "setRoomAvatar", {}, { groupAvatarBytes: PICTURE }],
    ["removed picture", "clearRoomAvatar", { groupAvatarBytes: PICTURE }, {}],
    [
      "new member",
      "inviteGhostToRoom",
      { groupMembers: [{ identity: "MEMBER01" }] },
      { groupMembers: [{ identity: "MEMBER01" }, { identity: "MEMBER02" }] }
    ],
    [
      "removed member",
      "kickGhostFromRoom",
      { groupMembers: [{ identity: "MEMBER01" }, { identity: "MEMBER02" }] },
      { groupMembers: [{ identity: "MEMBER01" }] }
    ]
  ] as const) {
    void test(`a group's ${change} that ${answer} is ${repeats ? "" : "not "}sent again with the next message`, async () => {
      const { group, matrixRooms } = changesFixture();
      await group(before);
      const calls = failFirst(matrixRooms, method, error);
      await group(after);
      await group(after);
      await group(after);
      assert.equal(calls.count, repeats ? 2 : 1);
    });
  }
}

void test("a removed group picture is cleared later if the current one could not be read", async () => {
  const { group, start, matrixRooms } = changesFixture();
  await group({ groupAvatarBytes: PICTURE });
  failFirst(matrixRooms, "getRoomAvatarHash", away);
  const restarted = start();
  await restarted.group({});
  assert.equal(matrixRooms.clearedRoomAvatars.length, 0);
  await restarted.group({});
  assert.equal(matrixRooms.clearedRoomAvatars.length, 1);
});

void test("a contact's new name is set in the room later if there was no answer", async () => {
  const { direct, matrixRooms } = changesFixture();
  await direct({ senderName: "Old" });
  const calls = failFirst(matrixRooms, "setRoomName", away);
  for (let i = 0; i < 3; i++) await direct({ senderName: "New" });
  assert.equal(calls.count, 2);
});

void test("a message does not wait for ever for the picture of its sender", { timeout: 5_000 }, async () => {
  const { direct, matrixRooms } = changesFixture();
  matrixRooms.ensureGhostAvatar = () => new Promise(() => {});
  const sent = direct({ senderAvatarBytes: PICTURE });
  await flushMicrotasks();
  assert.equal(matrixRooms.sentTexts.length, 0, "the picture comes first");
  await sent;
  await direct({ senderAvatarBytes: PICTURE });
  assert.equal(matrixRooms.sentTexts.length, 2);
});

// --- Group membership / name / avatar sync tests ---

void test("group room creation invites all initial members", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const router = new ThreemaIncomingTextRouter({
    events: new InMemoryBridgeEventStore(),
    matrixRooms,
    portals,
    remoteUsers
  });

  await router.routeIncomingGroupText({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaMessageId: "msg-1",
    threemaConversationId: "group-ECHOECHO-aabb",
    senderThreemaIdentity: "SENDER01",
    groupName: "Team",
    text: "hi",
    groupMembers: [
      { identity: "MEMBER01", name: "Member One" },
      { identity: "MEMBER02", name: "Member Two" }
    ]
  });

  const created = matrixRooms.ensuredGroupRooms[0];
  assert.ok(created?.initialMemberGhostUserIds?.includes("@threema_member01:localhost"), "MEMBER01 invited");
  assert.ok(created?.initialMemberGhostUserIds?.includes("@threema_member02:localhost"), "MEMBER02 invited");
});

void test("group member join on subsequent message triggers inviteGhostToRoom", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const router = new ThreemaIncomingTextRouter({
    events: new InMemoryBridgeEventStore(),
    matrixRooms,
    portals,
    remoteUsers
  });

  const base = {
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "group-ECHOECHO-aabb",
    senderThreemaIdentity: "SENDER01",
    groupName: "Team"
  };

  // Sender (SENDER01) is itself a group member and should appear in groupMembers.
  await router.routeIncomingGroupText({
    ...base,
    threemaMessageId: "msg-1",
    text: "first",
    groupMembers: [
      { identity: "SENDER01", name: "Sender" },
      { identity: "MEMBER01", name: "One" }
    ]
  });

  await flushMicrotasks();
  matrixRooms.invitedGhosts.length = 0; // reset after room creation

  await router.routeIncomingGroupText({
    ...base,
    threemaMessageId: "msg-2",
    text: "second",
    groupMembers: [
      { identity: "SENDER01", name: "Sender" },
      { identity: "MEMBER01", name: "One" },
      { identity: "MEMBER02", name: "Two" }
    ]
  });
  await flushMicrotasks();

  assert.equal(matrixRooms.invitedGhosts.length, 1, "one new invite");
  assert.equal(matrixRooms.invitedGhosts[0]?.ghostMatrixUserId, "@threema_member02:localhost");
});

void test("group member leave on subsequent message triggers kickGhostFromRoom", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const router = new ThreemaIncomingTextRouter({
    events: new InMemoryBridgeEventStore(),
    matrixRooms,
    portals,
    remoteUsers
  });

  const base = {
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "group-ECHOECHO-aabb",
    senderThreemaIdentity: "SENDER01",
    groupName: "Team"
  };

  // Sender (SENDER01) is itself a group member and should appear in groupMembers.
  await router.routeIncomingGroupText({
    ...base,
    threemaMessageId: "msg-1",
    text: "first",
    groupMembers: [
      { identity: "SENDER01", name: "Sender" },
      { identity: "MEMBER01", name: "One" },
      { identity: "MEMBER02", name: "Two" }
    ]
  });

  await flushMicrotasks(); // wait for msg-1 background sync to seed #knownGroupMembers

  await router.routeIncomingGroupText({
    ...base,
    threemaMessageId: "msg-2",
    text: "second",
    groupMembers: [
      { identity: "SENDER01", name: "Sender" },
      { identity: "MEMBER01", name: "One" }
    ]
  });
  await flushMicrotasks();

  assert.equal(matrixRooms.kickedGhosts.length, 1, "one kick");
  assert.equal(matrixRooms.kickedGhosts[0]?.ghostMatrixUserId, "@threema_member02:localhost");
});

void test("group name change is synced on subsequent message", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const router = new ThreemaIncomingTextRouter({
    events: new InMemoryBridgeEventStore(),
    matrixRooms,
    portals,
    remoteUsers
  });

  const base = {
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "group-ECHOECHO-aabb",
    senderThreemaIdentity: "SENDER01"
  };

  await router.routeIncomingGroupText({ ...base, threemaMessageId: "msg-1", groupName: "Old Name", text: "a" });
  await router.routeIncomingGroupText({ ...base, threemaMessageId: "msg-2", groupName: "New Name", text: "b" });
  await flushMicrotasks();

  assert.equal(matrixRooms.renamedRooms.length, 1, "room renamed once");
  assert.equal(matrixRooms.renamedRooms[0]?.name, "New Name");
});

void test("group avatar is set on first message with groupAvatarBytes", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const router = new ThreemaIncomingTextRouter({
    events: new InMemoryBridgeEventStore(),
    matrixRooms,
    portals,
    remoteUsers
  });

  const avatarBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]); // PNG magic

  await router.routeIncomingGroupText({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaMessageId: "msg-1",
    threemaConversationId: "group-ECHOECHO-aabb",
    senderThreemaIdentity: "SENDER01",
    groupName: "Team",
    text: "hi",
    groupAvatarBytes: avatarBytes
  });
  await flushMicrotasks();

  assert.equal(matrixRooms.setRoomAvatars.length, 1, "avatar set once");
});

void test("group avatar is not re-uploaded when bytes are unchanged", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const router = new ThreemaIncomingTextRouter({
    events: new InMemoryBridgeEventStore(),
    matrixRooms,
    portals,
    remoteUsers
  });

  const avatarBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

  for (const id of ["msg-1", "msg-2", "msg-3"]) {
    await router.routeIncomingGroupText({
      ownerMatrixUserId: "@alice:localhost",
      loginId: "alice-login",
      threemaMessageId: id,
      threemaConversationId: "group-ECHOECHO-aabb",
      senderThreemaIdentity: "SENDER01",
      groupName: "Team",
      text: "hi",
      groupAvatarBytes: avatarBytes
    });
  }
  await flushMicrotasks();

  assert.equal(matrixRooms.setRoomAvatars.length, 1, "avatar uploaded only once");
});

void test("group avatar is not re-uploaded after a bridge restart when bytes are unchanged", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const avatarBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const event = {
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "group-ECHOECHO-aabb",
    senderThreemaIdentity: "SENDER01",
    groupName: "Team",
    text: "hi",
    groupAvatarBytes: avatarBytes
  };

  const routerBeforeRestart = new ThreemaIncomingTextRouter({
    events: new InMemoryBridgeEventStore(),
    matrixRooms,
    portals,
    remoteUsers
  });
  await routerBeforeRestart.routeIncomingGroupText({ ...event, threemaMessageId: "msg-1" });
  await flushMicrotasks();
  assert.equal(matrixRooms.setRoomAvatars.length, 1, "avatar uploaded once before restart");

  // A new router instance has an empty in-memory hash cache — the hash persisted in the
  // m.room.avatar content must prevent a redundant re-upload.
  const routerAfterRestart = new ThreemaIncomingTextRouter({
    events: new InMemoryBridgeEventStore(),
    matrixRooms,
    portals,
    remoteUsers
  });
  await routerAfterRestart.routeIncomingGroupText({ ...event, threemaMessageId: "msg-2" });
  await flushMicrotasks();
  assert.equal(matrixRooms.setRoomAvatars.length, 1, "no re-upload after restart");

  // A genuinely new avatar must still go through.
  await routerAfterRestart.routeIncomingGroupText({
    ...event,
    threemaMessageId: "msg-3",
    groupAvatarBytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0])
  });
  await flushMicrotasks();
  assert.equal(matrixRooms.setRoomAvatars.length, 2, "changed avatar still uploads");
});

void test("group avatar is cleared when removed in Threema, and only once", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const router = new ThreemaIncomingTextRouter({
    events: new InMemoryBridgeEventStore(),
    matrixRooms,
    portals,
    remoteUsers
  });
  const event = {
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "group-ECHOECHO-aabb",
    senderThreemaIdentity: "SENDER01",
    groupName: "Team",
    text: "hi"
  };

  // No avatar was ever set — a group without avatar must not trigger a clear.
  await router.routeIncomingGroupText({ ...event, threemaMessageId: "msg-1" });
  await flushMicrotasks();
  assert.equal(matrixRooms.clearedRoomAvatars.length, 0, "no clear for never-set avatar");

  await router.routeIncomingGroupText({
    ...event,
    threemaMessageId: "msg-2",
    groupAvatarBytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47])
  });
  await flushMicrotasks();
  assert.equal(matrixRooms.setRoomAvatars.length, 1, "avatar uploaded");

  // Avatar deleted in Threema → next messages carry no bytes → cleared exactly once.
  await router.routeIncomingGroupText({ ...event, threemaMessageId: "msg-3" });
  await router.routeIncomingGroupText({ ...event, threemaMessageId: "msg-4" });
  await flushMicrotasks();
  assert.equal(matrixRooms.clearedRoomAvatars.length, 1, "avatar cleared exactly once");

  // A router restart must not clear again (sentinel persisted in room state).
  const routerAfterRestart = new ThreemaIncomingTextRouter({
    events: new InMemoryBridgeEventStore(),
    matrixRooms,
    portals,
    remoteUsers
  });
  await routerAfterRestart.routeIncomingGroupText({ ...event, threemaMessageId: "msg-5" });
  await flushMicrotasks();
  assert.equal(matrixRooms.clearedRoomAvatars.length, 1, "no re-clear after restart");

  // Re-adding an avatar afterwards uploads again.
  await routerAfterRestart.routeIncomingGroupText({
    ...event,
    threemaMessageId: "msg-6",
    groupAvatarBytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0])
  });
  await flushMicrotasks();
  assert.equal(matrixRooms.setRoomAvatars.length, 2, "re-added avatar uploads again");
});

void test("incoming Threema quote → Matrix rich reply when the quoted original is mapped", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const events = new InMemoryBridgeEventStore();
  const router = new ThreemaIncomingTextRouter({ events, matrixRooms, portals, remoteUsers });

  // Seed the original Threema→Matrix message mapping the reply quotes.
  await events.recordEvent({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    direction: "threema-to-matrix",
    matrixEventId: "$original-matrix-event",
    threemaMessageId: "threema-original"
  });

  await router.routeIncomingText({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaMessageId: "threema-reply",
    threemaConversationId: "ECHOECHO",
    senderThreemaIdentity: "ECHOECHO",
    text: "the reply",
    quotedThreemaMessageId: "threema-original"
  });

  assert.equal(matrixRooms.sentTexts.length, 1);
  assert.equal(matrixRooms.sentTexts[0]?.text, "the reply");
  assert.equal(matrixRooms.sentTexts[0]?.inReplyToEventId, "$original-matrix-event");
});

void test("incoming Threema quote degrades to a plain message when the original is unmapped", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const events = new InMemoryBridgeEventStore();
  const router = new ThreemaIncomingTextRouter({ events, matrixRooms, portals, remoteUsers });

  await router.routeIncomingText({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaMessageId: "threema-reply",
    threemaConversationId: "ECHOECHO",
    senderThreemaIdentity: "ECHOECHO",
    text: "the reply",
    quotedThreemaMessageId: "threema-unknown-history"
  });

  assert.equal(matrixRooms.sentTexts.length, 1);
  assert.equal(matrixRooms.sentTexts[0]?.inReplyToEventId, undefined);
});

void test("two owners sharing one ghost do not rewrite each other's DM room name", async () => {
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const matrixRooms = new FakeMatrixRoomService();
  const events = new InMemoryBridgeEventStore();
  const router = new ThreemaIncomingTextRouter({ events, matrixRooms, portals, remoteUsers });

  // One owner has the contact saved, the other only knows the nickname — the same shared ghost, one portal each.
  const fromAlice = (n: number) => ({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaMessageId: `alice-${n}`,
    threemaConversationId: "ECHOECHO",
    senderThreemaIdentity: "ECHOECHO",
    senderName: "Echo Echo",
    text: "hi"
  });
  const fromBob = (n: number) => ({
    ownerMatrixUserId: "@bob:localhost",
    loginId: "bob-login",
    threemaMessageId: `bob-${n}`,
    threemaConversationId: "ECHOECHO",
    senderThreemaIdentity: "ECHOECHO",
    senderName: "~echo",
    text: "hi"
  });

  // First message per owner creates the portal (no rename); then the owners alternate.
  await router.routeIncomingText(fromAlice(1));
  await router.routeIncomingText(fromBob(1));
  await router.routeIncomingText(fromAlice(2));
  await router.routeIncomingText(fromBob(2));

  assert.deepEqual(
    matrixRooms.renamedRooms,
    [],
    "alternating owners must not re-set a room name that is already correct"
  );

  // A genuine rename still propagates, to the renaming owner's own room only.
  await router.routeIncomingText({ ...fromAlice(3), senderName: "Echo Renamed" });

  assert.deepEqual(
    matrixRooms.renamedRooms.map((r) => [r.roomId, r.name]),
    [["!room-1:localhost", "Echo Renamed"]]
  );
});
