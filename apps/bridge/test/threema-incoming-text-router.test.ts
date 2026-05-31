import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatGhostDisplayName,
  ThreemaIncomingTextRouter,
  type EnsureDirectRoomOptions,
  type EnsureGroupRoomOptions,
  type MatrixRoomService,
  type SendMediaAsGhostOptions,
  type SendTextAsGhostOptions
} from "../src/matrix/ThreemaIncomingTextRouter.js";
import { InMemoryBridgeEventStore } from "../src/storage/events.js";
import { InMemoryPortalStore } from "../src/storage/portals.js";
import { InMemoryRemoteUserStore } from "../src/storage/remote-users.js";

class FakeMatrixRoomService implements MatrixRoomService {
  public readonly ensuredRooms: EnsureDirectRoomOptions[] = [];
  public readonly ensuredGroupRooms: EnsureGroupRoomOptions[] = [];
  public readonly sentTexts: SendTextAsGhostOptions[] = [];
  public readonly sentMedia: SendMediaAsGhostOptions[] = [];
  public readonly ensuredProfiles: Array<{ ghostUserId: string; displayName: string }> = [];

  public async ensureDirectRoom(options: EnsureDirectRoomOptions): Promise<string> {
    this.ensuredRooms.push(options);
    return `!room-${this.ensuredRooms.length}:localhost`;
  }

  public async ensureGroupRoom(options: EnsureGroupRoomOptions): Promise<string> {
    this.ensuredGroupRooms.push(options);
    return `!group-${this.ensuredGroupRooms.length}:localhost`;
  }

  public async sendTextAsGhost(options: SendTextAsGhostOptions): Promise<{ readonly matrixEventId: string }> {
    this.sentTexts.push(options);
    return { matrixEventId: `$matrix-${this.sentTexts.length}` };
  }

  public async uploadAndSendMediaAsGhost(options: SendMediaAsGhostOptions): Promise<{ readonly matrixEventId: string }> {
    this.sentMedia.push(options);
    return { matrixEventId: `$media-${this.sentMedia.length}` };
  }

  public async ensureGhostProfile(ghostUserId: string, displayName: string): Promise<void> {
    this.ensuredProfiles.push({ ghostUserId, displayName });
  }
}

test("creates ghost user and portal, sends incoming Threema text to the correct Matrix room", async () => {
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
      ownerMatrixUserId: "@alice:localhost",
      ghostMatrixUserId: "@threema_echoecho:localhost",
      suggestedName: "ECHOECHO"
    }
  ]);
  assert.deepEqual(matrixRooms.sentTexts, [
    {
      roomId: "!room-1:localhost",
      ghostMatrixUserId: "@threema_echoecho:localhost",
      text: "hello matrix"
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

test("reuses an existing portal for subsequent incoming messages", async () => {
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
});

test("keeps incoming routes isolated by owning Matrix user and login", async () => {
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

test("sets ghost display name from senderName and uses it as room name", async () => {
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
      ownerMatrixUserId: "@alice:localhost",
      ghostMatrixUserId: "@threema_echoecho:localhost",
      suggestedName: "Echo Echo (Threema)"
    }
  ]);
  assert.deepEqual(matrixRooms.ensuredProfiles, [
    { ghostUserId: "@threema_echoecho:localhost", displayName: "Echo Echo (Threema)" }
  ]);
});

test("updates ghost display name on subsequent messages without re-creating the room", async () => {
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
});

test("routes incoming Threema image to Matrix as m.image via uploadAndSendMediaAsGhost", async () => {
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
    }
  });
});

test("reuses portal for media messages after text messages", async () => {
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

test("formatGhostDisplayName: uses name when available", () => {
  assert.equal(formatGhostDisplayName("{{.Name}} (Threema)", "Alice", "AAAAAAAA"), "Alice (Threema)");
});

test("formatGhostDisplayName: falls back to identity when name is undefined", () => {
  assert.equal(formatGhostDisplayName("{{.Name}} (Threema)", undefined, "AAAAAAAA"), "AAAAAAAA (Threema)");
});

test("formatGhostDisplayName: supports {{.Identity}} placeholder", () => {
  assert.equal(formatGhostDisplayName("{{.Name}} [{{.Identity}}]", "Alice", "AAAAAAAA"), "Alice [AAAAAAAA]");
});

test("formatGhostDisplayName: default template {{.Name}} returns name as-is", () => {
  assert.equal(formatGhostDisplayName("{{.Name}}", "Alice", "AAAAAAAA"), "Alice");
});

test("formatGhostDisplayName: identity-only template ignores name", () => {
  assert.equal(formatGhostDisplayName("{{.Identity}}", "Alice", "AAAAAAAA"), "AAAAAAAA");
});

// --- Group message routing tests ---

test("routes incoming Threema group text to a Matrix group room", async () => {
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
    ownerMatrixUserId: "@alice:localhost",
    ghostMatrixUserId: "@threema_sender01:localhost",
    roomName: "Team Chat"
  });
  assert.equal(matrixRooms.sentTexts[0]?.text, "Hey everyone!");
});

test("reuses group portal room for subsequent group messages", async () => {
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

test("routes incoming Threema group media to Matrix group room", async () => {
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
