// AUTO-EXTRACTED HEADLESS RUNTIME SOURCE (QUA-05 / ARC-02).
//
// This file is the *source text* of the headless Threema backend runtime. It is NOT compiled
// as part of the bridge's TypeScript program (it imports the vendor "~/common/*" graph, which
// only resolves inside the esbuild bundle, not against the bridge tsconfig). HeadlessBackendRuntimeLoader
// reads it as text and feeds it to esbuild via a virtual entry module; the factory-source
// sentinel comment below (HEADLESS_FACTORY_SOURCE) is replaced with the factory runtime source
// at build time. It is therefore excluded from tsconfig/eslint/prettier and copied verbatim into dist.
//
// Edit with care: a syntax error here surfaces only when the runtime is bundled at startup.

    import { MessageChannel as NodeMessageChannel } from "node:worker_threads";
    import { readFileSync } from "node:fs";
    import { get as httpsGet } from "node:https";
    import { Backend } from "~/common/dom/backend";
    import { createEndpointService } from "~/common/dom/utils/endpoint";
    import { ConnectionClosed } from "~/common/error";
    import { FileStorageError } from "~/common/file-storage";
    import { TRANSFER_HANDLER } from "~/common/index";
    import { OutgoingConversationMessageTask } from "~/common/network/protocol/task/csp/outgoing-conversation-message";
    import { OutgoingDeleteMessageTask } from "~/common/network/protocol/task/csp/outgoing-delete-message";
    import { OutgoingEditMessageTask } from "~/common/network/protocol/task/csp/outgoing-edit-message";
    import { OutgoingMessageReactionTask } from "~/common/network/protocol/task/csp/outgoing-message-reaction";
    import { PROXY_HANDLER } from "~/common/utils/endpoint";

    if (globalThis.MessageChannel === undefined) {
      globalThis.MessageChannel = NodeMessageChannel;
    }

    // Optional log sink injected by the loader (options.onLog). When set, runtime log lines
    // are forwarded to the host's Pino logger instead of console.*; when unset, fall back to
    // console.* so standalone/test usage is unchanged.
    let __onLog = undefined;
    function hlog(level, ...args) {
      // Capture the Device Group ID from the "Backend created ... DGID = <hex>"
      // line for direct blob downloads. This must scan here (not via a console.info
      // override) because the runtime's logger routes through hlog -> onLog (Pino),
      // so the message never reaches the global console.
      if (!globalThis.__bridgeDgidHex) {
        for (const arg of args) {
          if (typeof arg === "string" && arg.includes("DGID = ")) {
            const dgidMatch = arg.match(/DGID = ([0-9a-f]{64})/);
            if (dgidMatch) {
              globalThis.__bridgeDgidHex = dgidMatch[1];
            }
          }
        }
      }
      if (__onLog) {
        try {
          __onLog(level, args);
          return;
        } catch {}
      }
      console[level](...args);
    }

    // De-duplicates inbound dispatches across the notification hook and the message-store
    // observer (a direct message fires both). Per process; one backend per process.
    const __dispatchedInboundIds = new Set();
    function __dispatchInbound(options, payload) {
      const id = payload?.messageId;
      if (id !== undefined && id !== null) {
        if (__dispatchedInboundIds.has(id)) return;
        __dispatchedInboundIds.add(id);
      }
      options.onIncomingMessage(payload);
    }

    /* __HEADLESS_FACTORY_SOURCE__ */

    let wasmPackagesInitialized = false;

    function createLoggerFactory() {
      return {
        logger(tag, style) {
          const prefix = style === undefined ? [tag] : [tag, style];
          const format = (data) => [tag, ...data];
          return {
            prefix,
            trace: (...data) => hlog("trace", ...format(data)),
            debug: (...data) => hlog("debug", ...format(data)),
            info: (...data) => hlog("info", ...format(data)),
            warn: (...data) => hlog("warn", ...format(data)),
            error: (...data) => hlog("error", ...format(data)),
            assert: (condition, ...data) => {
              if (!condition) {
                throw new Error(`Assertion failed: ${format(data).join(" ")}`);
              }
            },
          };
        },
      };
    }

    function createUnsupportedFrontendService(serviceName) {
      const target = { [TRANSFER_HANDLER]: PROXY_HANDLER };
      return new Proxy(target, {
        get(target_, property) {
          if (property in target_) {
            return target_[property];
          }
          if (property === "then" || typeof property === "symbol") {
            return undefined;
          }
          // For the electron service, allow non-critical cleanup calls as no-ops
          if (serviceName === "electron") {
            return (...args) => {
              hlog("debug", `[headless] ${serviceName}.${String(property)} called (no-op)`);
              return undefined;
            };
          }
          return () => {
            throw new Error(`${serviceName}.${String(property)} is not available in the headless backend host`);
          };
        },
      });
    }

    // Upstream shows a dialog when Threema refuses a session for good. The parent process recognizes the
    // message (parseSessionRefusal). Other dialogs stay unavailable.
    function createSystemDialogService(onConnectionError) {
      const service = createUnsupportedFrontendService("systemDialog");
      return {
        [TRANSFER_HANDLER]: PROXY_HANDLER,
        open(dialog) {
          const reason = dialog.type === "connection-error" ? dialog.context.error : dialog.type;
          const refused = [
            "client-was-dropped", "device-slot-state-mismatch", "client-update-required",
            "mediator-update-required", "unrecoverable-state", "device-cookie-mismatch",
          ].includes(reason);
          if (!refused || !onConnectionError) return service.open(dialog);
          onConnectionError(new Error(`Threema refused the session: ${reason}`));
          // Nobody can close the dialog, so upstream does not try again.
          return { closed: new Promise(() => {}), setProgress() {}, [TRANSFER_HANDLER]: PROXY_HANDLER };
        },
      };
    }

    function exposeFrontendEndpoint(endpoint, logging, label, service = createUnsupportedFrontendService(label)) {
      const { local, remote } = endpoint.createEndpointPair();
      endpoint.exposeProxy(service, local, logging.logger(`headless.${label}`));
      return endpoint.transfer(remote, [remote]);
    }

    function withTimeout(promise, ms) {
      let timer;
      return Promise.race([
        promise,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("blob fetch timed out")), ms); })
      ]).finally(() => clearTimeout(timer));
    }

    // Direct blob download: fetches encrypted blob from Threema blob server, decrypts with NaCl secretbox.
    // Used as fallback when the internal blob download mechanism hangs in headless mode.
    async function directBlobDownload(view, deviceIds) {
      const blobId = view.blobId;
      const encryptionKey = view.encryptionKey;
      if (!blobId || !encryptionKey) {
        hlog("warn", "[headless] directBlobDownload: missing blobId or encryptionKey");
        return undefined;
      }

      // Convert blobId (Uint8Array, 16 bytes) to hex string
      const blobIdHex = Array.from(blobId).map(b => b.toString(16).padStart(2, "0")).join("");

      // Get DGID hex from deviceIds - we need the full dgpk public key for the URL prefix
      // deviceIds only has d2mDeviceId (BigInt) and cspDeviceId (BigInt)
      // We need the DGID (dgpk.public) which is stored differently.
      // Fall back to getting it from the captured backend's logged output or use a stored value.
      if (!globalThis.__bridgeDgidHex || !globalThis.__bridgeD2mDeviceIdHex) {
        hlog("warn", "[headless] directBlobDownload: device group info not captured");
        return undefined;
      }
      const dgidHex = globalThis.__bridgeDgidHex;
      const d2mDeviceIdHex = globalThis.__bridgeD2mDeviceIdHex;

      // Build blob mirror URL: https://blob-mirror-{prefix4}.threema.ch/{prefix8}/{blobId}
      const prefix4 = dgidHex.slice(0, 1);
      const prefix8 = dgidHex.slice(0, 2);
      const isLive = import.meta.env.BUILD_ENVIRONMENT === "live";
      const domain = isLive ? "threema.ch" : "test.threema.ch";
      const url = `https://blob-mirror-${prefix4}.${domain}/${prefix8}/${blobIdHex}?deviceId=${d2mDeviceIdHex}&deviceGroupId=${dgidHex}&scope=public`;

      hlog("info", "[headless] directBlobDownload: fetching", url.replace(blobIdHex, blobIdHex.slice(0, 8) + "..."));

      try {
        // Use Node.js https module directly to avoid any fetch interception in the bundled runtime
        const blobBytes = await new Promise((resolve, reject) => {
          const timeoutId = setTimeout(() => reject(new Error("blob download timed out")), 30000);
          httpsGet(url, (res) => {
            if (res.statusCode !== 200) {
              clearTimeout(timeoutId);
              res.resume();
              reject(new Error(`HTTP ${res.statusCode}`));
              return;
            }
            const chunks = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("end", () => {
              clearTimeout(timeoutId);
              resolve(Buffer.concat(chunks));
            });
            res.on("error", (err) => {
              clearTimeout(timeoutId);
              reject(err);
            });
          }).on("error", (err) => {
            clearTimeout(timeoutId);
            reject(err);
          });
        });

        const encryptedData = new Uint8Array(blobBytes);

        // Decrypt with NaCl secretbox (XSalsa20-Poly1305)
        // Nonce for file blobs: 24 bytes, all zeros except last byte = 1
        const nonce = new Uint8Array(24);
        nonce[23] = 1;
        // encryptionKey is a SecretKey wrapper with .unwrap() method
        let keyBytes;
        if (encryptionKey.unwrap) {
          keyBytes = new Uint8Array(encryptionKey.unwrap());
        } else if (encryptionKey instanceof Uint8Array) {
          keyBytes = encryptionKey;
        } else {
          keyBytes = new Uint8Array(encryptionKey);
        }

        hlog("info", "[headless] directBlobDownload: encrypted size:", encryptedData.byteLength, "key available:", keyBytes.byteLength === 32);

        // Use tweetnacl for decryption (available via require in bundled runtime)
        const nacl = require("tweetnacl");
        const decrypted = nacl.secretbox.open(encryptedData, nonce, keyBytes);
        if (!decrypted) {
          hlog("warn", "[headless] directBlobDownload: decryption failed");
          return undefined;
        }

        hlog("info", "[headless] directBlobDownload: success,", decrypted.byteLength, "bytes");
        return Buffer.from(decrypted);
      } catch (err) {
        hlog("warn", "[headless] directBlobDownload: error:", err?.message ?? err);
        return undefined;
      }
    }

    // An own file from Matrix has no blob ID until it is uploaded. There is nothing to download, and as it is the
    // echo of what the bridge sent, nothing to deliver.
    function isUploading(view) {
      return view.direction === 1 && view.blobId === undefined;
    }

    // Wait for the message store's view.state to transition to 'synced' (blob downloaded),
    // then call blob() which will just read from the filesystem.
    // Falls back to direct HTTP blob download if the internal mechanism hangs.
    async function waitForBlobAndFetch(messageStore, maxWaitMs = 15000) {
      const startTime = Date.now();
      const pollInterval = 500;

      while (Date.now() - startTime < maxWaitMs) {
        const msg = messageStore.get();
        const view = msg.view;
        const state = view.state;

        if (state === "synced" && view.fileData !== undefined) {
          // Blob is on disk, blob() should return immediately
          try {
            const { bytes, mediaType } = await withTimeout(msg.controller.blob(), 5000);
            if (bytes && bytes.byteLength > 0) {
              return {
                type: msg.type,
                mimeType: mediaType ?? view.mediaType ?? "application/octet-stream",
                fileName: view.fileName,
                caption: view.caption,
                bytes: Buffer.from(bytes),
              };
            }
          } catch (err) {
            hlog("warn", "[headless] blob() failed after state=synced:", err?.message ?? err);
            break;
          }
        }

        if (state === "failed") {
          hlog("warn", "[headless] blob download permanently failed for message");
          return undefined;
        }

        await new Promise((resolve) => setTimeout(resolve, pollInterval));
      }

      // Fallback: direct blob download
      const msg = messageStore.get();
      const view = msg.view;
      if (isUploading(view)) return undefined;
      hlog("info", "[headless] blob state after wait:", view.state, "- attempting direct download");
      const bytes = await directBlobDownload(view, null);
      if (bytes) {
        return {
          type: msg.type,
          mimeType: view.mediaType ?? "application/octet-stream",
          fileName: view.fileName,
          caption: view.caption,
          bytes,
        };
      }
      return undefined;
    }

    // IDs of the messages whose files are being downloaded, and of those whose download failed after fetchMedia had
    // answered "downloading".
    const __runningDownloads = new Set();
    const __failedDownloads = new Set();

    // The file of a message, undefined if it cannot be read, or "downloading" if it is not there after maxWaitMs.
    // Another call for a running download does not wait. blob() starts upstream's download or joins it. That may
    // take any time, but ends if no data comes for 60 s (see createVendorBlobFetchHardeningPlugin).
    async function fetchMedia(messageStore, maxWaitMs) {
      const { controller, view } = messageStore.get();
      const messageId = view.id.toString();
      if (__runningDownloads.has(messageId)) return "downloading";
      if (__failedDownloads.delete(messageId)) return undefined;
      let answered = false;
      const download = controller.blob().then(() => {}, (err) => {
        hlog("warn", "[headless] blob download failed for message", messageId, err?.message ?? err);
        if (answered) __failedDownloads.add(messageId);
      }).finally(() => __runningDownloads.delete(messageId));
      __runningDownloads.add(messageId);
      await (maxWaitMs === undefined ? download : withTimeout(download, maxWaitMs).catch(() => {}));
      if (__runningDownloads.has(messageId)) {
        answered = true;
        return "downloading";
      }
      // Upstream deactivates the model of a deleted message, so its download fails, but the direct one would work.
      if (!controller.lifetimeGuard.active.get()) return undefined;
      const media = await waitForBlobAndFetch(messageStore, 5000);
      return controller.lifetimeGuard.active.get() ? media : undefined;
    }

    // The text message a notification is about. Undefined for outbound messages, which must not go back to
    // Matrix, and for files, which only the message-store observer handles, as they may arrive late.
    function findInboundText(handle, conversationTag, messageIdStr) {
      const contact = handle.model.contacts.getByIdentity(conversationTag.slice(8));
      if (!contact) return undefined;
      const conversation = handle.model.conversations.getForReceiver({ type: contact.type, uid: contact.ctx });
      const message = conversation?.get().controller.getMessage(BigInt(messageIdStr))?.get();
      if (!message || message.view?.direction === 1 || BACKFILL_MEDIA_TYPES.includes(message.type)) return undefined;
      return message;
    }

    // Decode a 16-char little-endian hex string to a BigInt (GroupId).
    function hexLeToU64(hex) {
      const bytes = new Uint8Array(hex.match(/../g).map((b) => parseInt(b, 16)));
      return new DataView(bytes.buffer).getBigUint64(0, true);
    }

    async function fetchGroupMessageInfo(handle, tag, messageIdStr, ownIdentity) {
      // tag format: "group-CREATOR-HEXLE_GROUPID" (creator is 8-char Threema identity)
      const rest = tag.slice(6); // skip "group-"
      const dashPos = rest.indexOf("-");
      if (dashPos === -1) return undefined;

      const creatorIdentity = rest.slice(0, dashPos);
      const hexGroupId = rest.slice(dashPos + 1);

      let groupId;
      try {
        groupId = hexLeToU64(hexGroupId);
      } catch {
        return undefined;
      }

      const group = handle.model.groups.getByGroupIdAndCreator(groupId, creatorIdentity);
      if (!group) return undefined;

      const groupName = group.get().view.displayName;
      // ReceiverType.GROUP = 2
      const receiverLookup = { type: 2, uid: group.ctx };
      const conversation = handle.model.conversations.getForReceiver(receiverLookup);
      if (!conversation) return undefined;

      const messageId = BigInt(messageIdStr);
      const messageStore = conversation.get().controller.getMessage(messageId);
      if (!messageStore) return undefined;

      const message = messageStore.get();

      // Skip outbound messages (direction 1) — these are messages WE sent via sendGroupMediaMessage/sendGroupTextMessage.
      // Without this check, sent messages would be reflected back as "incoming" and create an echo loop.
      if (message.view?.direction === 1) return undefined;
      // Files are left to the message-store observer, as they may arrive late.
      if (BACKFILL_MEDIA_TYPES.includes(message.type)) return undefined;

      let senderIdentity;
      try {
        senderIdentity = message.controller.sender().get().view.identity;
      } catch {
        return undefined;
      }

      // Collect all group members (creator + members set), excluding own identity.
      const members = [];
      try {
        const groupView = group.get().view;
        const allMemberStores = new Set();
        if (groupView.creator) allMemberStores.add(groupView.creator);
        for (const ms of (groupView.members ?? [])) allMemberStores.add(ms);
        for (const memberStore of allMemberStores) {
          try {
            const m = memberStore.get();
            const identity = m.view.identity;
            if (identity && identity !== ownIdentity) {
              members.push({ identity, name: m.view.displayName ?? undefined });
            }
          } catch {}
        }
      } catch {}

      // Group avatar (admin-defined profile picture).
      let groupAvatarBytes;
      try { groupAvatarBytes = group?.get()?.controller?.profilePicture?.get()?.view?.picture ?? undefined; } catch {}

      return { senderIdentity, groupName, members, groupAvatarBytes, receivedAt: message.view.receivedAt };
    }

    const BACKFILL_MEDIA_TYPES = ["file", "image", "video", "audio"];

    // Upstream keeps the tasks that send messages only in memory. A message that was still waiting when the last
    // process ended is in the database without sentAt, and upstream never sends it. The parent decides which ones are
    // sent again: messages from the phone have no sentAt either until the phone reports it. Until the parent has
    // decided about all of them, new messages wait behind them, see guardOutgoingTasks.
    function createUnsentMessages(handle, guard, onLost) {
      const services = handle.connectionManager._services;
      const deletions = new Map(); // they wait for a connection
      const leftOver = new Set(); // IDs from before this session. Without a time, as the clock can jump back
      let heldBack; // IDs of those that the parent has not decided about
      const heldEdits = new Map(); // edits that came meanwhile: ID -> { conversation, newText }
      const failed = new Set(); // IDs of those that could not be prepared, so they count as given up

      // False if something could not be read.
      function forEachMessage(visit) {
        let complete = true;
        for (const conversation of handle.model.conversations.getAll().get()) {
          try {
            const { controller } = conversation.get();
            const conversationTag = controller.receiver().get().controller.notificationTag;
            if (!conversationTag) continue;
            for (const msgStore of controller.getAllMessages().get()) {
              try {
                visit(msgStore.get(), conversationTag);
              } catch (err) {
                complete = false;
                hlog("warn", "[headless] could not look at a message for the unsent ones:", err?.message ?? err);
              }
            }
          } catch (err) {
            complete = false;
            hlog("warn", "[headless] could not look for unsent messages in a conversation:", err?.message ?? err);
          }
        }
        return complete;
      }

      const isUnsent = ({ ctx, type, view }) =>
        ctx === 1 && type !== "deleted" && view.sentAt === undefined; // MessageDirection.OUTBOUND

      const wasComplete = forEachMessage((message) => {
        if (isUnsent(message)) leftOver.add(message.view.id.toString());
      });
      heldBack = new Set(leftOver);
      guard.setHeldBack(heldBack.size > 0);

      function isLeftOver(message) {
        const { id } = message.view;
        if (!isUnsent(message) || guard.isSending(id)) return false;
        if (!leftOver.has(id.toString()) && !guard.getLost(id)) return false; // from the phone, just now
        const arrivedAt = message.view.deliveredAt ?? message.view.readAt;
        if (arrivedAt === undefined) return true;
        message.controller.sent(arrivedAt); // the last session ended before it saved that; edits and deletions need it
        return false;
      }

      // In the order in which they were saved, across all conversations.
      function list() {
        const unsent = [];
        const isComplete = forEachMessage((message, conversationTag) => {
          if (!isLeftOver(message)) return;
          const { id, createdAt } = message.view;
          const messageId = id.toString();
          const lost = guard.getLost(id) ?? (failed.has(messageId) ? { written: true } : undefined);
          const item = {
            conversationTag,
            messageId,
            createdAt,
            ...(lost && { givenUp: { mayHaveArrived: lost.written } }),
            ...(deletions.has(messageId) && { isBeingDeleted: true }),
          };
          unsent.push({ item, uid: message.controller.uid });
        });
        const messages = unsent.sort((a, b) => (a.uid < b.uid ? -1 : 1)).map(({ item }) => item);
        return { messages, complete: wasComplete && isComplete };
      }

      // True if the message is held back. The parent reads its newest text anyway, before it is sent again.
      function holdEdit(conversation, messageId, newText) {
        if (!heldBack.has(messageId)) return false;
        heldEdits.set(messageId, { conversation, newText });
        return true;
      }

      function edit(message, newText) {
        message.controller.editMessage.fromLocal({ newText, lastEditedAt: new Date() }).catch((err) => {
          hlog("warn", "[headless] could not send the edit of a message that was unsent:", err?.message ?? err);
        });
      }

      // With the same message ID, so that a recipient who has the message already drops it. `messages` in their order;
      // `heldBackIds` are those that the parent decides about later.
      function sendAgain(getConversation, messages, heldBackIds) {
        heldBack = new Set(heldBackIds);
        for (const { conversationTag, messageId, newText } of messages) {
          try {
            const { controller } = getConversation(conversationTag).get();
            const msgStore = controller.getMessage(BigInt(messageId));
            const message = msgStore?.get();
            if (message === undefined || !isLeftOver(message) || deletions.has(messageId)) continue;
            const text = heldEdits.get(messageId)?.newText ?? newText;
            if (text !== undefined) message.controller.editMessage.direct({ newText: text, lastEditedAt: new Date() });
            guard.sendAgain(new OutgoingConversationMessageTask(services, controller.receiver().get(), msgStore));
            if (text !== undefined) edit(message, text); // for recipients who have the old text already
          } catch (err) {
            hlog("warn", `[headless] could not send message ${messageId} again:`, err?.message ?? err);
            if (!guard.isSending(BigInt(messageId))) failed.add(messageId);
          }
        }
        if (failed.size > 0) onLost();
        for (const [messageId, { conversation, newText }] of heldEdits) {
          if (heldBack.has(messageId)) continue;
          heldEdits.delete(messageId);
          const message = conversation.get().controller.getMessage(BigInt(messageId))?.get();
          // Confirmed after all.
          if (message?.ctx === 1 && message.type !== "deleted" && message.view.sentAt !== undefined) edit(message, newText);
        }
        guard.setHeldBack(heldBack.size > 0);
      }

      // Upstream's own deletion fails for an unsent message, and keeps the chat locked until Threema has confirmed it,
      // which also blocks incoming messages. Whether a recipient has an unsent message is not known (it can be some
      // members of a group), so the deletion is sent anyway.
      async function deleteOwnMessage(conversation, messageId) {
        const { controller } = conversation.get();
        const msgStore = controller.getMessage(BigInt(messageId));
        const message = msgStore?.get();
        if (message?.type === "deleted") return;
        const deletedAt = new Date();
        if (message?.ctx !== 1) {
          await controller.markMessageAsDeleted.fromLocal(BigInt(messageId), deletedAt); // refuses it
          return;
        }
        if (!deletions.has(messageId)) {
          const sentMessage = { get: () => ({ view: { id: BigInt(messageId), sentAt: deletedAt } }) };
          const task = new OutgoingDeleteMessageTask(services, controller.receiver().get(), sentMessage, deletedAt);
          const mark = () => controller.markMessageAsDeleted.fromSync(undefined, BigInt(messageId), deletedAt);
          const deleted = services.taskManager.schedule(task).then(mark);
          deletions.set(messageId, deleted.finally(() => deletions.delete(messageId)));
        }
        await deletions.get(messageId);
      }

      return { isLeftOver, list, deleteOwnMessage, holdEdit, sendAgain };
    }

    // Upstream runs its queue one by one, and a task that fails ends the connection and stays first in the queue. So one
    // message that always fails would block everything, in both directions. Here, messages, edits, reactions and
    // deletions leave the queue when they fail, wait outside of it, and are given up after some attempts.
    //
    // - Fails before it wrote anything (for example the upload of a file): it leaves, and the connection stays.
    // - The connection ends while it runs: it stays first, as in upstream. If it had written something each time, it
    //   leaves after three connections, as it may be the reason. Then it is tried alone, on a stable connection.
    // - Fails after it wrote something: it leaves, and upstream ends the connection. The error must not be a
    //   ConnectionClosed: upstream would wait for the server's answer, and still count as connected. `endsConnection`
    //   keeps the worker if a message from another device is being handled, see patchConnectionEnd.
    //
    // What belongs to the same message keeps its order. `onLost` is called for each message that is given up.
    //
    // Messages of an earlier session that are sent again (`sendAgain`) wait until the backlog is processed, which can
    // contain their confirmation. While they wait, or the parent has not decided about all of them (`setHeldBack`), new
    // messages wait behind them, but at most `gateMs` with a connection. They are saved already, so a stop does not
    // lose them. `onCheckNeeded`: a new message waits for the parent. `onSendingAgain` resolves once the attempt is saved.
    function guardOutgoingTasks(
      manager,
      { onLost, onCheckNeeded, onSendingAgain, backlogProcessed },
      {
        pausesMs = [10, 30, 60, 120, 300, 600].map((s) => s * 1000),
        maxWaitMs = 3600_000,
        stableMs = 60_000,
        tickMs = 1000,
        gateMs = 3000,
        backlogMs = 45_000,
        saveMs = 5000,
      } = {},
    ) {
      const MAX_CUTS = 3;
      const CHAT_SERVER_ENDED = [4000, 4001, 4009]; // CloseCode.CSP_*
      const { taskManager } = manager._services;
      const jobs = new Set(); // in the order in which they came; those without `item` wait outside of the queue
      const again = []; // jobs of an earlier session that wait for the backlog
      const gated = []; // new jobs that wait behind those
      const lost = new Map(); // messages that are not sent any more: ID -> { written }
      let isHeldBack = false;
      let isBacklogProcessed = false;
      let isFrozen = false;
      let canSaveAttempts = true;
      let againWaitedMs = 0;
      let gatedWaitedMs = 0;
      let timer;
      let connectedAt;
      let isConnecting = false;
      let reachedServerAt = Date.now();

      manager.state.subscribe((state) => {
        isConnecting = state === 0 || state === 4; // CONNECTING, DISCONNECTED
        connectedAt = state === 3 ? Date.now() : undefined; // CONNECTED
        gatedWaitedMs = 0; // each connection gets the backlog anew
        if (!isConnecting) reachedServerAt = Date.now();
      });
      backlogProcessed.then(() => {
        isBacklogProcessed = true;
        openGate();
      });

      function describeTask(task) {
        if (task instanceof OutgoingConversationMessageTask) return ["message", task._messageModelStore.get().view.id];
        if (task instanceof OutgoingDeleteMessageTask) return ["deletion", task._messageModelStore.get().view.id];
        if (task instanceof OutgoingEditMessageTask) return ["edit", task._messageId];
        if (task instanceof OutgoingMessageReactionTask) return ["reaction", task._reactedMessageId];
        return undefined;
      }

      function olderJobs(job) {
        const all = [...jobs];
        return all.slice(0, all.indexOf(job)).filter(({ messageId }) => messageId === job.messageId);
      }

      function finish(job, result) {
        jobs.delete(job);
        for (const list of [again, gated]) if (list.includes(job)) list.splice(list.indexOf(job), 1);
        job.resolve(result);
      }

      // For an edit or reaction of a message that is not sent (again). Its text must fit the notice about the message.
      function refusalOf(messageId) {
        const what = lost.get(messageId)?.written === false ? "sent" : "confirmed";
        const err = new Error(`Message was never ${what}, so it cannot be changed: ${messageId}`);
        return Object.assign(err, { name: "MessageNotSentError" });
      }

      function giveUp(job, err) {
        jobs.delete(job);
        hlog("warn", `[headless] giving up the ${job.kind} of message ${job.messageId}:`, err?.message ?? err);
        job.reject(err);
        if (job.kind !== "message") return;
        lost.set(job.messageId, { written: job.written });
        for (const other of [...jobs]) {
          if (other.messageId !== job.messageId || other.kind === "deletion") continue;
          jobs.delete(other);
          other.reject(refusalOf(job.messageId));
        }
        onLost();
      }

      // The user deleted the message.
      function cancel(others) {
        for (const other of others) {
          if (other.kind === "message") lost.set(other.messageId, { written: other.written });
          finish(other);
        }
      }
      // True if no recipient can have the message.
      const isUnknownToAll = (messageId) => lost.get(messageId)?.written === false;

      function wait(job, item, pauseMs = 0) {
        item.left = true; // upstream's queue may still have it for the next connection
        job.item = undefined;
        job.dueAt = Date.now() + pauseMs;
        startTimer();
      }

      function retryLater(job, item, err, { isCounted = true, endsConnection = false } = {}) {
        if (endsConnection && !job.endsConnection) {
          job.endsConnection = true;
          job.attempts = Math.max(job.attempts, 2); // start with a longer pause
        }
        // An edit has no file. If it fails like this, its message is from the phone, which has not reported it as sent.
        const isTooEarly = job.kind === "edit" && !job.written;
        const pauseMs = isTooEarly && job.attempts >= 3 ? undefined : pausesMs[job.attempts];
        const isGone = err instanceof FileStorageError && err.type === "not-found";
        if (isGone || pauseMs === undefined) {
          item.left = true;
          giveUp(job, err);
          return;
        }
        if (isCounted) job.attempts += 1;
        job.lastError = err;
        wait(job, item, pauseMs);
        hlog(
          "warn",
          `[headless] could not send the ${job.kind} of message ${job.messageId}, next attempt in ${pauseMs / 1000} s:`,
          err?.message ?? err,
        );
      }

      // The user deleted the message, or Threema has it: a confirmation can come late.
      function isDone(job) {
        if (job.kind !== "message") return false;
        const message = job.task._receiverModel.controller.conversation().get().controller.getMessage(job.messageId)?.get();
        if (message === undefined || message.type === "deleted" || message.view.sentAt !== undefined) return true;
        const arrivedAt = message.view.deliveredAt ?? message.view.readAt;
        if (arrivedAt === undefined) return false;
        message.controller.sent(arrivedAt);
        return true;
      }

      async function run(job, item, handle) {
        if (item.left || !jobs.has(job)) return;
        if (job.kind === "deletion") {
          cancel(olderJobs(job));
          if (isUnknownToAll(job.messageId)) {
            finish(job);
            return;
          }
        } else if (olderJobs(job).length > 0) {
          wait(job, item);
          return;
        }

        // Once per session, and not before the login: without a connection, nothing was tried.
        const saveAttempt = async () => {
          await handle.controller.csp.authenticated;
          if (!job.isAttemptSaved) {
            job.isAttemptSaved = true;
            const saved = onSendingAgain(job.messageId).then(
              () => true,
              () => false,
            );
            // Not for each message, as that would block both directions.
            if (canSaveAttempts) {
              const timeout = new Promise((resolve) => setTimeout(resolve, saveMs, false).unref());
              canSaveAttempts = await Promise.race([saved, timeout]);
              if (!canSaveAttempts) hlog("warn", "[headless] could not save that a message is sent again");
            }
          }
          if (handle.abort.aborted) throw new ConnectionClosed("abort", "The connection ended");
        };

        let written = false;
        let wroteToChatServer = false;
        let unsubscribe = () => {};
        const onEnd = ({ code }) => {
          if (item.left || !jobs.has(job)) return;
          if (!wroteToChatServer && CHAT_SERVER_ENDED.includes(code)) return; // that was not this task
          job.cuts += 1;
          if (!job.endsConnection && job.cuts < MAX_CUTS) return;
          retryLater(job, item, new Error("The connection ended before Threema confirmed it"), { endsConnection: true });
        };
        // Upstream sends everything through `_write`, also what `reflect` and `transaction` send.
        const watched = Object.create(handle, {
          _write: {
            value: async (message) => {
              const isForChatServer = message.type === 0; // D2mPayloadType.PROXY
              await (isForChatServer ? handle.controller.csp : handle.controller.d2m).authenticated;
              if (!handle.abort.aborted) {
                job.written = true;
                wroteToChatServer ||= isForChatServer;
                if (!written) {
                  written = true;
                  unsubscribe = handle.abort.subscribe(onEnd);
                }
              }
              await handle._write(message);
            },
          },
        });

        try {
          if (job.isAgain && !isDone(job)) await saveAttempt();
          if (isDone(job)) finish(job);
          else finish(job, await job.task.run(watched));
          unsubscribe(); // not after an error: the end of the connection may be reported later than the error
        } catch (err) {
          const isConnectionError =
            handle.abort.aborted || err instanceof ConnectionClosed || err?.recoverability?.type === "unrecoverable";
          if (isConnectionError) throw err;
          if (jobs.has(job)) {
            retryLater(job, item, err, { isCounted: written || connectedAt !== undefined, endsConnection: written });
          }
          if (written) throw Object.assign(new Error(`The ${job.kind} failed: ${err?.message ?? err}`), { endsConnection: true });
        }
      }

      function enqueue(job) {
        const item = { left: false };
        const task = Object.create(job.task);
        task.run = async (handle) => {
          await run(job, item, handle);
          // The next connection already has a copy of the queue, so nothing may count as done here.
          if (handle.abort.aborted) throw new ConnectionClosed("abort", "The connection ended");
        };
        try {
          schedule(task).catch(() => {});
        } catch {
          return false; // between two connections, upstream takes no tasks
        }
        job.item = item;
        job.isNew = false;
        return true;
      }

      function isReady(job, now) {
        if (job.isNew) return true;
        if (connectedAt === undefined || now < job.dueAt || olderJobs(job).length > 0) return false;
        if (!job.endsConnection) return true;
        return now - connectedAt >= stableMs && ![...jobs].some((other) => other.item && other.endsConnection);
      }

      function startTimer() {
        timer ??= setTimeout(tick, tickMs).unref();
      }

      // ponytail: looks at everything that waits once a second, which is little and rare.
      function tick() {
        timer = undefined;
        if (isFrozen) return;
        const now = Date.now();
        if (!isConnecting) reachedServerAt = now;
        if (connectedAt !== undefined) {
          againWaitedMs = again.length > 0 ? againWaitedMs + tickMs : 0;
          gatedWaitedMs = gated.length > 0 ? gatedWaitedMs + tickMs : 0;
          openGate();
        }
        const isOnline = now - reachedServerAt < 60_000;
        for (const job of [...jobs]) {
          if (job.item || !jobs.has(job)) continue;
          if (isOnline) job.waitedMs += tickMs;
          if (job.waitedMs > maxWaitMs) giveUp(job, job.lastError ?? new Error("It waited for too long"));
          else if (isReady(job, now) && !enqueue(job) && job.isNew) break; // the newer ones stay behind it
        }
        if (again.length > 0 || gated.length > 0 || [...jobs].some((job) => !job.item)) startTimer();
      }

      function add(job) {
        const mustWait = [...jobs].some((other) => other.isNew);
        jobs.add(job);
        if (mustWait || !enqueue(job)) startTimer();
      }

      function openGate() {
        if (isFrozen) return;
        const isTimeUp = gatedWaitedMs >= gateMs;
        if (isBacklogProcessed || isTimeUp || againWaitedMs >= backlogMs) again.splice(0).forEach(add);
        if (isTimeUp || (!isHeldBack && again.length === 0)) {
          gated.splice(0).forEach(add);
          gatedWaitedMs = 0;
        }
      }

      // Where a new job waits, if it must not go to the queue yet.
      function findGate(kind, messageId) {
        const list = [again, gated].find((waiting) => waiting.some((job) => job.messageId === messageId));
        if (list !== undefined || kind !== "message") return list;
        return isHeldBack || again.length > 0 || gated.length > 0 ? gated : undefined;
      }

      function createJob([kind, messageId], task) {
        const { promise, resolve, reject } = Promise.withResolvers();
        promise.catch(() => {});
        return {
          kind, messageId, task, promise, resolve, reject, isNew: true, attempts: 0, cuts: 0, waitedMs: 0, written: false,
        };
      }

      const schedule = taskManager.schedule.bind(taskManager);
      taskManager.schedule = (task) => {
        const known = describeTask(task);
        if (known === undefined) return schedule(task);
        const [kind, messageId] = known;
        if (kind === "deletion") {
          // A message that is still in the queue is sent first, as in upstream.
          cancel(
            [...jobs, ...again, ...gated].filter(
              (job) => job.messageId === messageId && !(job.kind === "message" && job.item),
            ),
          );
          if (isUnknownToAll(messageId)) return new Promise((resolve) => setTimeout(resolve, 0));
        }
        const job = createJob(known, task);
        const gate = findGate(kind, messageId);
        if (gate === undefined) {
          add(job);
        } else {
          gate.push(job);
          startTimer();
          if (isHeldBack && gated.length === 1 && gated[0] === job) onCheckNeeded();
        }
        return job.promise;
      };

      return {
        getLost: (messageId) => lost.get(messageId),
        refusalOf,
        isSending: (messageId) =>
          [...jobs, ...again, ...gated].some((job) => job.kind === "message" && job.messageId === messageId),
        setHeldBack(value) {
          isHeldBack = value;
          openGate();
        },
        sendAgain(task) {
          // Some recipients may have it already, so a deletion must be sent and a notice must not say it was not sent.
          again.push(Object.assign(createJob(describeTask(task), task), { isAgain: true, written: true }));
          startTimer();
        },
        // For a stop: what waits stays for the next start, so that nothing overtakes it now.
        freeze() {
          isFrozen = true;
        },
      };
    }

    // For a stop: resolves once all tasks (messages, edits, deletions, ...) are done, or if that is not possible
    // in time. The next start sends the messages of the rest again.
    function createSendingTracker(manager) {
      const { taskManager } = manager._services;
      let open = 0;
      let onIdle = () => {};
      const schedule = taskManager.schedule.bind(taskManager);
      taskManager.schedule = (task) => {
        const result = schedule(task);
        open += 1;
        const done = () => {
          open -= 1;
          if (open === 0) onIdle();
        };
        result.then(done, done);
        return result;
      };

      return async function finishSending(limitMs = 10_000) {
        if (open === 0) return;
        let timer;
        let unsubscribe = () => {};
        await new Promise((resolve) => {
          onIdle = resolve;
          timer = setTimeout(resolve, limitMs);
          unsubscribe = manager.state.subscribe((state) => {
            if (state !== 3) resolve(); // not CONNECTED
          });
        });
        clearTimeout(timer);
        unsubscribe();
        if (open > 0) hlog("warn", `[headless] stopping with ${open} task(s) that Threema has not confirmed`);
      };
    }

    // List the messages after sinceMs across ALL conversations, those of contacts and own ones, oldest first. Only
    // ids: contents are fetched one by one (fetchBackfillMessage), so neither the number of messages
    // nor their media size needs a cap. `complete` is false if something could not be read, so that
    // the parent does not take the list for everything there is.
    function listBackfillCandidates(handle, sinceMs) {
      const candidates = [];
      let complete = true;
      const unreadable = (what, err) => {
        complete = false;
        hlog("warn", `[headless] backfill: could not read a ${what}:`, err?.message ?? err);
      };
      for (const convStore of handle.model.conversations.getAll().get()) {
        try {
          const { controller } = convStore.get();
          const receiver = controller.receiver().get();
          if (receiver.type !== 0 && receiver.type !== 2) continue; // 0=CONTACT, 2=GROUP
          const conversationTag = receiver.controller.notificationTag;
          if (!conversationTag) continue;
          for (const msgStore of controller.getAllMessages().get()) {
            try {
              const { type, view } = msgStore.get();
              if (type !== "text" && !BACKFILL_MEDIA_TYPES.includes(type)) continue;
              const messageId = view.id.toString();
              if (view.direction === 1) {
                // The time changes once the message is reported as sent. It must not drop out of the list then.
                if (Math.max(view.ordinal, view.createdAt.getTime()) <= sinceMs) continue;
                candidates.push({ conversationTag, messageId, ...describeOwn(view) });
                continue;
              }
              if (!view.receivedAt || view.receivedAt.getTime() <= sinceMs) continue;
              candidates.push({ conversationTag, messageId, receivedAt: view.receivedAt });
            } catch (err) {
              unreadable("message", err);
            }
          }
        } catch (err) {
          unreadable("conversation", err);
        }
      }
      candidates.sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime());
      return { candidates, complete };
    }

    // Upstream orders a chat by the ordinal: receivedAt for a contact's message, sentAt or else createdAt for an own one.
    function describeOwn(view) {
      return { receivedAt: new Date(view.ordinal), own: { createdAt: view.createdAt } };
    }

    // Fetch one listed message. Throws if it cannot be read; the caller turns that into "failed".
    async function fetchBackfillMessage(handle, conversation, messageId) {
      const { controller } = conversation.get();
      const receiver = controller.receiver().get();
      const conversationTag = receiver.controller.notificationTag;
      const msgStore = controller.getMessage(BigInt(messageId));
      if (!msgStore) throw new Error("message no longer exists");
      const msg = msgStore.get();
      let senderIdentity, senderName, senderAvatarBytes, groupName, groupMembers, groupAvatarBytes;
      if (receiver.type === 0) {
        senderIdentity = receiver.view.identity;
        senderName = receiver.view.displayName;
        senderAvatarBytes = receiver.controller?.profilePicture?.get()?.view?.picture ?? undefined;
      } else {
        groupName = receiver.view.displayName;
        if (msg.view.direction !== 1) {
          const sender = msg.controller.sender().get();
          senderIdentity = sender.view.identity;
          senderName = sender.view.displayName;
          senderAvatarBytes = sender.controller?.profilePicture?.get()?.view?.picture ?? undefined;
        }
        // Collect group members (creator + members set), excluding own identity.
        try {
          const selfIdentity = (() => { try { return handle.model.user.identity; } catch { return undefined; } })();
          const groupView = receiver.view;
          const allMemberStores = new Set();
          if (groupView.creator) allMemberStores.add(groupView.creator);
          for (const ms of (groupView.members ?? [])) allMemberStores.add(ms);
          groupMembers = [];
          for (const memberStore of allMemberStores) {
            try {
              const m = memberStore.get();
              const identity = m.view.identity;
              if (identity && identity !== selfIdentity) {
                groupMembers.push({ identity, name: m.view.displayName ?? undefined });
              }
            } catch {}
          }
        } catch {}
        try { groupAvatarBytes = receiver.controller?.profilePicture?.get()?.view?.picture ?? undefined; } catch {}
      }
      const message = { conversationTag, messageId, senderIdentity, senderName, senderAvatarBytes, groupName, groupMembers, groupAvatarBytes, ...(msg.view.direction === 1 ? describeOwn(msg.view) : { receivedAt: msg.view.receivedAt }) };
      if (msg.type === "text") {
        return { status: "ok", message: { ...message, body: msg.view.text, quotedMessageId: msg.view.quotedMessageId?.toString() } };
      }
      if (!BACKFILL_MEDIA_TYPES.includes(msg.type)) throw new Error(`message is now of type ${msg.type}`);
      // Upstream downloads a blob only once, on arrival. This tries again; if the server no longer has it
      // (404), it also makes upstream mark the message as "failed" for good.
      const media = await fetchMedia(msgStore, 10000);
      if (media === "downloading") return { status: "downloading" };
      if (media) return { status: "ok", message: { ...message, media } };
      if (!msg.controller.lifetimeGuard.active.get()) {
        return { status: "failed", reason: "message was deleted during the download" };
      }
      if (msgStore.get().view.state === "failed") {
        return { status: "media-gone", message: { ...message, body: msg.view.caption }, mediaType: msg.type };
      }
      return { status: "failed", reason: "media could not be downloaded" };
    }

    // Observe the message store for NEW inbound messages. Unlike the notification hook (which
    // only fires for messages received directly while this device is the connection leader),
    // this catches REFLECTED messages too (synced from the phone-leader), which is the normal
    // case for a secondary-device bridge.
    //
    // Reactive: subscribes to each conversation's getAllMessages().delta (ADDED), and to the
    // conversations-set delta for conversations created later. CRITICAL OWNERSHIP DETAIL:
    // getAllMessages() returns a fresh LocalSetBasedSetStore that keeps its own source subscription
    // alive only while strongly referenced — it tears it down via a FinalizationRegistry on GC
    // (common/utils/store/set-store.ts:127-146). So every such store is retained in retainedStores
    // for the session lifetime; dropping the reference would silently stop updates. Released on
    // disconnect. No full-history scan: delta only delivers new additions, and the offline gap is
    // handled separately by backfill (which anchors on the last bridged event in the bridge DB). A
    // receivedAt floor drops the post-connect reflection sync of older history; cross-process dedup
    // is the bridge event store, intra-process dedup is __dispatchInbound.
    function startInboundMessageObserver(handle, options, startedAt) {
      const wantsMessages = !!options?.onIncomingMessage;
      // Own (outbound) phone-sent messages, for double-puppet mirroring (WP8/#60). Also fires for
      // the reflection of bridge-sent Matrix→Threema messages — the adapter's pending-echo tracker
      // and the router's events-store backstop both filter those out downstream.
      const wantsOwnMessages = !!options?.onOwnMessage;
      const wantsReactions = !!options?.onIncomingReaction || !!options?.onOwnReaction;
      const wantsReadReceipts = !!options?.onIncomingReadReceipt;
      const wantsOwnReadReceipts = !!options?.onOwnReadReceipt;
      const wantsEdits = !!options?.onIncomingEdit;
      const wantsDeletes = !!options?.onIncomingDelete;
      const wantsStateChanges = wantsReactions || wantsReadReceipts || wantsOwnReadReceipts || wantsEdits || wantsDeletes;
      if (!wantsMessages && !wantsOwnMessages && !wantsStateChanges) return () => {};
      const DELTA_ADDED = 0; // DeltaUpdateType.ADDED
      const GRACE_MS = 10000;
      // Only watch reactions/read-state on reasonably recent messages so we don't subscribe to the
      // entire message history of every conversation. Reactions/reads on older messages won't bridge
      // (documented v1 limitation).
      const WATCH_WINDOW_MS = 7 * 24 * 3600 * 1000;
      const retainedStores = []; // strong refs so the set/message stores are not GC'd (see above)
      const unsubscribers = [];
      const subscribedConvTags = new Set();
      let disposed = false;

      // Own Threema identity — used to drop self-reactions (made by the bridge user on phone or via
      // the bridge itself), which also prevents the Matrix→Threema reaction echo.
      let ownIdentity;
      try { ownIdentity = handle.model.user.identity; } catch {}

      // Per-message dedup state for reaction/read/edit/delete observation.
      const watchedMessageIds = new Set();            // messageId -> subscribed
      const seenReactionKeys = new Map();             // messageId -> Set("senderIdentity|emoji")
      const reportedReadMessageIds = new Set();       // outbound messageIds already reported read
      const reportedOwnReadMessageIds = new Set();    // inbound messageIds already reported read-by-owner
      const seenEditTimestamps = new Map();           // messageId -> lastEditedAt epoch ms
      const reportedDeletedMessageIds = new Set();    // inbound messageIds already reported deleted

      // Subscribe to a single message store to observe reaction additions/removals and (for outbound
      // messages) the readAt transition. The first subscriber callback is treated as a baseline that
      // seeds current state without emitting, so existing reactions/reads are not re-bridged on
      // (re)start; only subsequent changes are emitted.
      function watchMessage(conversationTag, receiverType, msgStore) {
        if (disposed || !wantsStateChanges) return;
        let msg;
        try { msg = msgStore.get(); } catch { return; }
        const messageId = msg?.view?.id?.toString();
        if (!messageId || watchedMessageIds.has(messageId)) return;
        const ts = msg.view.createdAt?.getTime?.() ?? msg.view.receivedAt?.getTime?.() ?? 0;
        if (ts < startedAt - WATCH_WINDOW_MS) return; // too old — skip to cap subscriptions
        watchedMessageIds.add(messageId);
        retainedStores.push(msgStore); // retain — see ownership note above
        let initialized = false;
        try {
          const unsub = msgStore.subscribe((m) => {
            try { handleMessageStateChange(conversationTag, receiverType, m, messageId, !initialized); }
            catch (err) { hlog("warn", "[headless] reaction/read observe error:", err?.message ?? err); }
            finally { initialized = true; }
          });
          unsubscribers.push(unsub);
        } catch (err) {
          hlog("warn", "[headless] failed to watch message", messageId, err?.message ?? err);
        }
      }

      function handleMessageStateChange(conversationTag, receiverType, m, messageId, isBaseline) {
        const view = m?.view;
        if (!view) return;
        // --- Reactions ---
        if (wantsReactions) {
          const currentKeys = new Set();
          for (const r of (view.reactions ?? [])) {
            if (r?.senderIdentity && r?.reaction) currentKeys.add(`${r.senderIdentity}|${r.reaction}`);
          }
          const prevKeys = seenReactionKeys.get(messageId) ?? new Set();
          if (!isBaseline) {
            for (const key of currentKeys) {
              if (!prevKeys.has(key)) emitReaction(conversationTag, messageId, key, "apply");
            }
            for (const key of prevKeys) {
              if (!currentKeys.has(key)) emitReaction(conversationTag, messageId, key, "withdraw");
            }
          }
          seenReactionKeys.set(messageId, currentKeys);
        }
        // --- Outbound read receipt (remote read a message we sent) — 1:1 only ---
        if (wantsReadReceipts && view.direction === 1 && receiverType === 0) {
          if (view.readAt !== undefined && !reportedReadMessageIds.has(messageId)) {
            reportedReadMessageIds.add(messageId);
            if (!isBaseline) {
              options.onIncomingReadReceipt({ conversationTag, messageId });
            }
          }
        }
        // --- Own read receipt (the user read an inbound message, e.g. on the phone) — #22 ---
        // Groups included (no receiverType restriction: the owner's read state is theirs alone).
        // ASSUMPTION (not yet verified live, see plan WP2): the phone's read state reflects to
        // this device as view.readAt on inbound message models. If only conversation-level state
        // reflects, watch the conversation store's unread/read state instead.
        // No read-echo tracking here: a bridge markRead that is re-observed is mirrored once more,
        // and handleReadReceipt ignores the echo of a mirrored Matrix receipt.
        if (wantsOwnReadReceipts && view.direction !== 1) {
          if (view.readAt !== undefined && !reportedOwnReadMessageIds.has(messageId)) {
            reportedOwnReadMessageIds.add(messageId);
            if (!isBaseline) {
              options.onOwnReadReceipt({ conversationTag, messageId });
            }
          }
        }
        // --- Inbound edit/delete (remote changed a message they sent to us) ---
        // Only inbound messages: an outbound message mutating here is the bridge applying a
        // Matrix→Threema edit/delete, which must not echo back to Matrix.
        if ((wantsEdits || wantsDeletes) && view.direction !== 1) {
          const senderIdentity = resolveStateChangeSender(conversationTag, receiverType, m);
          if (senderIdentity !== undefined) {
            // Delete: message became a "deleted" model (or carries deletedAt). Report once.
            const isDeleted = m.type === "deleted" || view.deletedAt !== undefined;
            if (wantsDeletes && isDeleted) {
              if (!reportedDeletedMessageIds.has(messageId)) {
                reportedDeletedMessageIds.add(messageId);
                if (!isBaseline) {
                  options.onIncomingDelete({ conversationTag, targetMessageId: messageId, senderIdentity });
                }
              }
            } else if (wantsEdits) {
              // Edit: lastEditedAt advanced. Seed on baseline; emit on later changes only.
              const editedAt = view.lastEditedAt?.getTime?.();
              if (editedAt !== undefined) {
                const previous = seenEditTimestamps.get(messageId);
                seenEditTimestamps.set(messageId, editedAt);
                if (!isBaseline && previous !== editedAt) {
                  const isMedia = ["file", "image", "video", "audio"].includes(m.type);
                  options.onIncomingEdit({
                    conversationTag,
                    targetMessageId: messageId,
                    senderIdentity,
                    newText: (isMedia ? view.caption : view.text) ?? "",
                    media: isMedia ? { fileName: view.fileName } : undefined
                  });
                }
              }
            }
          }
        }
      }

      // Emit an inbound delete when a "deleted" model is (re-)added to the conversation set. Only
      // inbound messages: an outbound deleted model is the bridge applying a Matrix→Threema delete,
      // which must not echo back. Deduped per message id (shared with the state-change path).
      function maybeEmitDelete(conversationTag, receiverType, msgStore) {
        if (!wantsDeletes) return;
        let m, view;
        try { m = msgStore.get(); view = m?.view; } catch { return; }
        if (!view) return;
        if (m.type !== "deleted" && view.deletedAt === undefined) return;
        if (view.direction === 1) return; // outbound — bridge's own delete
        const messageId = view.id?.toString();
        if (!messageId || reportedDeletedMessageIds.has(messageId)) return;
        const senderIdentity = resolveStateChangeSender(conversationTag, receiverType, m);
        if (senderIdentity === undefined) return;
        reportedDeletedMessageIds.add(messageId);
        options.onIncomingDelete({ conversationTag, targetMessageId: messageId, senderIdentity });
      }

      // Resolve the identity of a watched message's sender: the contact for 1:1, the message
      // sender for groups.
      function resolveStateChangeSender(conversationTag, receiverType, m) {
        if (receiverType === 0) {
          return conversationTag.startsWith("contact-") ? conversationTag.slice(8) : conversationTag;
        }
        try {
          return m.controller.sender().get().view.identity;
        } catch {
          return undefined;
        }
      }

      function emitReaction(conversationTag, messageId, key, action) {
        const sep = key.indexOf("|");
        const senderIdentity = key.slice(0, sep);
        const emoji = key.slice(sep + 1);
        if (senderIdentity === ownIdentity) {
          // Own reaction: made on the phone OR the reflection of a bridge-sent reaction. Forward
          // to the own-reaction pipe (double puppeting, #23) — the adapter's pending-echo tracker
          // swallows the bridge echoes and forwards only genuine phone reactions. Baseline seeding
          // in watchMessage already prevents restart replay.
          options.onOwnReaction?.({ conversationTag, targetMessageId: messageId, senderIdentity, emoji, action });
          return;
        }
        options.onIncomingReaction?.({ conversationTag, targetMessageId: messageId, senderIdentity, emoji, action });
      }

      async function handleNewMessage(conversationTag, receiverStore, receiverType, msgStore, isAdded) {
        let receiver;
        try { receiver = receiverStore.get ? receiverStore.get() : receiverStore; } catch { return; }
        let msg;
        try { msg = msgStore.get(); } catch { return; }
        // Outbound: either the bridge's own Matrix→Threema send reflecting back (must not echo to
        // Matrix — the adapter/router filter those downstream), or a message typed on the phone
        // (double-puppet mirroring, WP8/#60). Only pursue outbound at all when onOwnMessage is wired.
        const isOwn = msg?.view?.direction === 1;
        if (isOwn && !wantsOwnMessages) return;
        // Historical-skip floor: drops the post-connect reflection sync of older history. Inbound
        // messages carry receivedAt; own (outbound) messages don't, so fall back to createdAt.
        const messageTs = msg?.view?.receivedAt ?? msg?.view?.createdAt;
        if (!messageTs) return;
        const isOld = messageTs.getTime() < startedAt - GRACE_MS;
        // An own message that is added now can be old: it was written while the bridge or the phone was offline.
        if (isOld && !(isOwn && isAdded)) return;
        const messageId = msg.view.id.toString();
        let senderIdentity, senderName, senderAvatarBytes, groupName, groupMembers, groupAvatarBytes, body, media;
        if (receiverType === 0) {
          // Contact-conversation receiver is the counterparty regardless of message direction.
          senderIdentity = receiver.view.identity;
          senderName = receiver.view.displayName;
          senderAvatarBytes = receiver.controller?.profilePicture?.get()?.view?.picture ?? undefined;
        } else {
          groupName = receiver.view.displayName;
          if (isOwn) {
            // Own group message: the sender is trivially us. Skip msg.controller.sender() — it is
            // only exercised elsewhere for inbound (direction !== 1) messages, so its behavior on an
            // outbound message is unproven; ownIdentity is already known and risk-free.
            senderIdentity = ownIdentity;
          } else {
            try {
              const sender = msg.controller.sender().get();
              senderIdentity = sender.view.identity;
              senderName = sender.view.displayName;
              senderAvatarBytes = sender.controller?.profilePicture?.get()?.view?.picture ?? undefined;
            } catch { return; }
          }
          // Collect group members (creator + members set), excluding own identity.
          try {
            const groupView = receiver.view;
            const allMemberStores = new Set();
            if (groupView.creator) allMemberStores.add(groupView.creator);
            for (const ms of (groupView.members ?? [])) allMemberStores.add(ms);
            groupMembers = [];
            for (const memberStore of allMemberStores) {
              try {
                const m = memberStore.get();
                const identity = m.view.identity;
                if (identity && identity !== ownIdentity) {
                  groupMembers.push({ identity, name: m.view.displayName ?? undefined });
                }
              } catch {}
            }
          } catch {}
          // Group avatar (profile picture lives on the controller, like for contacts).
          try { groupAvatarBytes = receiver.controller?.profilePicture?.get()?.view?.picture ?? undefined; } catch {}
        }
        const type = msg.type;
        let quotedMessageId;
        if (type === "text") {
          body = msg.view.text;
          // Vendor already stripped the quote prefix: view.text is the comment, view.quotedMessageId
          // (BigInt) is the target. Stringify to the decimal form the bridge stores as threema_message_id.
          quotedMessageId = msg.view.quotedMessageId?.toString();
        } else if (type === "file" || type === "image" || type === "video" || type === "audio") {
          // The download may take minutes. Until it is over, the parent knows that the message is missing, and it
          // asks for it again if it does not arrive.
          if (isOld || msg.view.fileData === undefined) {
            const pending = { senderIdentity, senderName, groupName, conversationTag, messageId, mediaPending: true };
            if (isOwn) options.onOwnMessage({ ...pending, ...describeOwn(msg.view) });
            else options.onIncomingMessage({ ...pending, receivedAt: messageTs });
          }
          // There can be many old ones. The parent asks for them one by one.
          if (isOld) return;
          media = await fetchMedia(msgStore);
          if (!media || media === "downloading") {
            if (!isUploading(msgStore.get().view)) hlog("warn", "[headless] observer: media not available", messageId, "own:", isOwn);
            return;
          }
        } else {
          return; // unsupported message type
        }
        if (isOwn) {
          hlog("debug", "[headless] observer dispatching own message:", conversationTag, messageId, "media:", media !== undefined);
          options.onOwnMessage?.({ senderIdentity, senderName, senderAvatarBytes, groupName, groupMembers, groupAvatarBytes, body, media, conversationTag, messageId, quotedMessageId, ...describeOwn(msg.view) });
          return;
        }
        hlog("debug", "[headless] observer dispatching inbound:", conversationTag, messageId, "media:", media !== undefined);
        __dispatchInbound(options, { senderIdentity, senderName, senderAvatarBytes, groupName, groupMembers, groupAvatarBytes, body, media, conversationTag, messageId, quotedMessageId, receivedAt: messageTs });
      }

      function subscribeConversation(convStore) {
        if (disposed) return;
        let conv, receiverStore, receiver, receiverType, conversationTag, messagesSet;
        try {
          conv = convStore.get();
          receiverStore = conv.controller.receiver();
          receiver = receiverStore.get();
          receiverType = receiver.type; // 0=CONTACT, 2=GROUP
          if (receiverType !== 0 && receiverType !== 2) return;
          conversationTag = receiver.controller.notificationTag;
          if (!conversationTag || subscribedConvTags.has(conversationTag)) return;
          messagesSet = conv.controller.getAllMessages();
        } catch { return; }
        subscribedConvTags.add(conversationTag);
        retainedStores.push(messagesSet); // retain — see ownership note above
        try {
          const unsub = messagesSet.delta.subscribe((delta) => {
            if (disposed || !delta || delta[0] !== DELTA_ADDED) return;
            for (const msgStore of (delta[1] ?? [])) {
              // A delete-for-everyone deactivates the original message store and RE-ADDS a new
              // "deleted" model to the set (so it arrives here as a DELTA_ADDED, not as a mutation
              // on the store we per-message subscribe). Detect it before handleNewMessage, which
              // skips deleted/historical messages.
              maybeEmitDelete(conversationTag, receiverType, msgStore);
              if (wantsMessages || wantsOwnMessages) {
                void handleNewMessage(conversationTag, receiverStore, receiverType, msgStore, true)
                  .catch((err) => hlog("warn", "[headless] observer dispatch error:", err?.message ?? err));
              }
              watchMessage(conversationTag, receiverType, msgStore);
            }
          });
          unsubscribers.push(unsub);
        } catch (err) {
          hlog("warn", "[headless] observer: failed to subscribe conversation", conversationTag, err?.message ?? err);
        }
        // One-time scan of current messages to catch any added between conversation creation and
        // this subscription (e.g. a brand-new conversation's first message). The receivedAt floor
        // and __dispatchInbound dedup keep this from re-bridging history or double-dispatching;
        // watchMessage seeds reaction/read baselines for recent messages without re-emitting.
        try {
          for (const msgStore of messagesSet.get()) {
            if (wantsMessages || wantsOwnMessages) {
              void handleNewMessage(conversationTag, receiverStore, receiverType, msgStore).catch(() => {});
            }
            watchMessage(conversationTag, receiverType, msgStore);
          }
        } catch {}
      }

      let convSet;
      try { convSet = handle.model.conversations.getAll(); } catch (err) {
        hlog("warn", "[headless] observer: no conversations store:", err?.message ?? err);
        return () => {};
      }
      retainedStores.push(convSet); // retain the conversations set too
      try { for (const convStore of convSet.get()) subscribeConversation(convStore); } catch {}
      try {
        const convUnsub = convSet.delta.subscribe((delta) => {
          if (disposed || !delta || delta[0] !== DELTA_ADDED) return;
          for (const convStore of (delta[1] ?? [])) subscribeConversation(convStore);
        });
        unsubscribers.push(convUnsub);
      } catch (err) {
        hlog("warn", "[headless] observer: failed to subscribe conversations delta:", err?.message ?? err);
      }

      hlog("info", "[headless] inbound message-store observer started (reactive)");
      return () => {
        disposed = true;
        for (const unsub of unsubscribers) { try { unsub(); } catch {} }
        retainedStores.length = 0; // release strong refs
      };
    }

    function createNotificationCreator(options, getHandle) {
      return {
        [TRANSFER_HANDLER]: PROXY_HANDLER,
        async create(notification) {
          hlog("debug", "[headless] notification.create:", notification.type, notification.options?.tag, notification.identifier);
          if (notification.type === "new-message" && options?.onIncomingMessage && !process.env.BRIDGE_DISABLE_NOTIFICATION_HOOK) {
            const tag = notification.options?.tag ?? "";
            // tag is "contact-XXXXXXXX" for 1:1 or "group-CREATOR-HEXID" for groups
            const body = notification.options?.body;

            let senderIdentity = undefined;
            let senderName = undefined;
            let groupName = undefined;
            let receivedAt = undefined;

            if (tag.startsWith("contact-")) {
              senderIdentity = tag.slice(8);
              // For 1:1 chats, senderName is only set on group messages; use receiverConversation
              // (the contact's display name) as fallback for 1:1 contacts.
              senderName = notification.receiverConversation;
              const handle = getHandle?.();
              if (!handle || !notification.identifier) return;
              const message = findInboundText(handle, tag, notification.identifier);
              if (!message) return;
              receivedAt = message.view.receivedAt;
            } else if (tag.startsWith("group-") && notification.identifier) {
              // For group messages, senderName is the message sender's display name.
              senderName = notification.senderName;
              const handle = getHandle?.();
              if (handle) {
                const selfIdentity = (() => { try { return handle.model.user.identity; } catch { return undefined; } })();
                const groupInfo = await fetchGroupMessageInfo(handle, tag, notification.identifier, selfIdentity);
                if (groupInfo) {
                  senderIdentity = groupInfo.senderIdentity;
                  groupName = groupInfo.groupName;
                } else {
                  // file, outbound message or unresolvable group — do not dispatch
                  hlog("debug", "[headless] notification not dispatched:", tag, notification.identifier);
                  return;
                }
                __dispatchInbound(options, {
                  senderIdentity,
                  senderName,
                  groupName,
                  groupMembers: groupInfo.members,
                  groupAvatarBytes: groupInfo.groupAvatarBytes,
                  body,
                  conversationTag: tag,
                  messageId: notification.identifier,
                  receivedAt: groupInfo.receivedAt,
                });
                return;
              } else {
                hlog("warn", "[headless] no handle available for group message — message", notification.identifier);
                return;
              }
            }

            hlog("debug", "[headless] dispatching onIncomingMessage:", tag, "body:", body !== undefined);
            __dispatchInbound(options, {
              senderIdentity,
              senderName,
              groupName,
              body,
              conversationTag: tag,
              messageId: notification.identifier,
              receivedAt,
            });
          }
          return undefined;
        },
        update(notification) {
          return undefined;
        },
      };
    }

    function createBackendInit(endpoint, logging, options, getHandle) {
      const { local: notifLocal, remote: notifRemote } = endpoint.createEndpointPair();
      endpoint.exposeProxy(createNotificationCreator(options, getHandle), notifLocal, logging.logger("headless.notification"));
      return endpoint.transfer(
        {
          electronEndpoint: exposeFrontendEndpoint(endpoint, logging, "electron"),
          mediaEndpoint: exposeFrontendEndpoint(endpoint, logging, "media"),
          notificationEndpoint: endpoint.transfer(notifRemote, [notifRemote]),
          systemDialogEndpoint: exposeFrontendEndpoint(endpoint, logging, "systemDialog", createSystemDialogService(options.onConnectionError)),
          webRtcEndpoint: exposeFrontendEndpoint(endpoint, logging, "webRtc"),
          systemInfo: {
            os: "linux",
            arch: process.arch,
            locale: Intl.DateTimeFormat().resolvedOptions().locale,
            isSafeStorageAvailable: false,
          },
        },
        [],
      );
    }

    // Tells when the reflection backlog (what the phone received while we were offline) is in the
    // message store. Upstream's loading state "ready" (ReflectionQueueDry) only means the backlog was
    // fully TRANSMITTED (see md-d2m.proto); its last messages may still be processing. So after
    // "ready", also wait until as many reflected messages were processed as the server announced for
    // this connection. "cancelled" is deliberately not a result: upstream keeps reconnecting and
    // reports "ready" later; the parent bounds the wait with its own timeout.
    function createBacklogTracker() {
      let markProcessed, setManager;
      const processed = new Promise((resolve) => { markProcessed = resolve; });
      const attached = new Promise((resolve) => { setManager = resolve; });
      let loadedStore;
      let loadedBeforeConnection = 0; // the counter runs on across in-process reconnects

      async function handleQueueDry() {
        const manager = await attached;
        if (loadedStore === undefined) {
          hlog("warn", "[headless] processed-reflection counter not available, using ReflectionQueueDry only");
          markProcessed();
          return;
        }
        const target = loadedBeforeConnection + (await manager.reflectionQueueLength());
        loadedStore.subscribe((loaded) => { if (loaded >= target) markProcessed(); });
      }

      return {
        processed,
        attach(manager) {
          // Private upstream field; there is no public access to the counter once "ready" was sent.
          loadedStore = manager._services?.loadingInfo?.loadedStore;
          manager.state.subscribe((state) => {
            // ConnectionState: CONNECTING = 0, DISCONNECTED = 4. Nothing is received in either.
            if (loadedStore !== undefined && (state === 0 || state === 4)) loadedBeforeConnection = loadedStore.get();
          });
          setManager(manager);
        },
        // Must not throw: upstream treats a failed updateState as unreachable and crashes the worker.
        handleLoadingState(state) {
          if (state?.state !== "ready") return;
          handleQueueDry().catch((err) => hlog("warn", "[headless] backlog tracking failed:", err?.message ?? err));
        },
      };
    }

    function createLoadingStateSetup(endpoint, logging, onLoadingState) {
      const { local, remote } = endpoint.createEndpointPair();
      // Upstream wraps `remote` and adds one "message" listener per updateState call until the call is
      // answered, and it makes one call per processed reflected message. So the count follows the size
      // of a backlog burst, not a leak. 1000 leaves room for a large backlog and still reports calls
      // that are never answered.
      remote.setMaxListeners?.(1000);
      const loadingStateSetup = {
        loadingState: {
          store: {
            get currentValue() {
              return { state: "created" };
            },
            subscribe() {
              return () => {};
            },
            [TRANSFER_HANDLER]: PROXY_HANDLER,
          },
          updateState(state) { onLoadingState(state); },
          [TRANSFER_HANDLER]: PROXY_HANDLER,
        },
        [TRANSFER_HANDLER]: PROXY_HANDLER,
      };
      endpoint.exposeProxy(loadingStateSetup, local, logging.logger("headless.loading-state"));
      return endpoint.transfer(remote, [remote]);
    }

    async function initializeWasmPackages(logging) {
      if (wasmPackagesInitialized) {
        return;
      }

      let libthreema;
      try {
        libthreema = await import("@threema/libthreema-wasm");
      } catch (error) {
        if (error?.code === "ERR_MODULE_NOT_FOUND" || error?.code === "MODULE_NOT_FOUND") {
          return;
        }
        throw error;
      }

      if (typeof libthreema.initSync === "function") {
        const moduleUrl = import.meta.resolve("@threema/libthreema-wasm");
        try {
          libthreema.initSync({
            module: readFileSync(new URL("libthreema_bg.wasm", moduleUrl)),
          });
        } catch (e) {
          // WASM module may already be initialized from a previous runtime load
        }
      } else if (typeof libthreema.default === "function") {
        try {
          await libthreema.default();
        } catch (e) {
          // Already initialized
        }
      }

      const log = logging.logger("libthreema");
      try {
        libthreema.init(
          { handle: (info) => log.error("PANIC!", info) },
          {
            debug: (...data) => log.debug(...data),
            info: (...data) => log.info(...data),
            warn: (...data) => log.warn(...data),
            error: (...data) => log.error(...data),
          },
          "debug",
        );
      } catch (e) {
        // Logging already initialized from a previous runtime load in this process
      }
      wasmPackagesInitialized = true;
    }

    function createDeviceLinkingSetup(endpoint, logging, options) {
      const { local, remote } = endpoint.createEndpointPair();
      const linkingState = {
        store: {
          get currentValue() {
            return { state: "initializing" };
          },
          subscribe() {
            return () => {};
          },
          [TRANSFER_HANDLER]: PROXY_HANDLER,
        },
        async updateState(state) {
          await options.onPairingState?.(state);
        },
        [TRANSFER_HANDLER]: PROXY_HANDLER,
      };
      const deviceLinkingSetup = {
        linkingState,
        userPassword: Promise.resolve(options.keyStoragePassword),
        oldProfilePassword: { value: async () => undefined },
        continueWithoutRestoring: Promise.resolve(),
        oppfConfig: new Promise(() => {}),
        [TRANSFER_HANDLER]: PROXY_HANDLER,
      };
      endpoint.exposeProxy(deviceLinkingSetup, local, logging.logger("headless.device-linking"));
      return endpoint.transfer(remote, [remote]);
    }

    export async function loadExistingIdentityWithHeadlessBackend(options) {
      __onLog = options.onLog;
      const logging = createLoggerFactory();
      await initializeWasmPackages(logging);
      const endpoint = createEndpointService({ logging });
      const factories = createHeadlessDesktopFactories({
        appPath: options.profileDir,
        hasIdentity: () => true,
        loggerFactory: logging,
      });
      const services = { endpoint, logging };
      const { local: localRecoveryEndpoint, remote: remoteRecoveryEndpoint } = endpoint.createEndpointPair();

      // Intercept exposeProxy to capture the BackendHandle object directly
      let capturedHandle = null;
      const origExposeProxy = endpoint.exposeProxy.bind(endpoint);
      endpoint.exposeProxy = (obj, port, log) => {
        if (obj && obj.model && obj.connectionManager) {
          capturedHandle = obj;
          // Capture device IDs for direct blob download
          // d2mDeviceId is a BigInt; convert to little-endian hex
          if (obj.deviceIds && obj.deviceIds.d2mDeviceId !== undefined) {
            const d2mId = obj.deviceIds.d2mDeviceId;
            const buf = new Uint8Array(8);
            const dv = new DataView(buf.buffer);
            dv.setBigUint64(0, d2mId, true);
            globalThis.__bridgeD2mDeviceIdHex = Array.from(buf).map(b => b.toString(16).padStart(2, "0")).join("");
          }
        }
        return origExposeProxy(obj, port, log);
      };

      // DGID is captured in hlog() above (the runtime logs it via the Pino-routed
      // logger, not the global console).

      const backlog = createBacklogTracker();
      const backendEndpoint = await Backend.createFromKeyStorage(
        createBackendInit(endpoint, logging, options, () => capturedHandle),
        factories,
        services,
        options.keyStoragePassword,
        createLoadingStateSetup(endpoint, logging, backlog.handleLoadingState),
        endpoint.transfer(remoteRecoveryEndpoint, [remoteRecoveryEndpoint]),
      );

      // Restore original
      endpoint.exposeProxy = origExposeProxy;

      // Start the message-store observer so REFLECTED inbound messages (the normal case when the
      // user's phone is the connection leader) are bridged too, not just leader-direct messages.
      let stopInboundObserver = () => {};
      if (capturedHandle) {
        try {
          backlog.attach(capturedHandle.connectionManager);
        } catch (err) {
          hlog("warn", "[headless] failed to track the reflection backlog:", err?.message ?? err);
        }
        try {
          capturedHandle.connectionManager.state.subscribe((state) => options.onConnectionState?.(state));
        } catch (err) {
          hlog("warn", "[headless] failed to follow the connection state:", err?.message ?? err);
        }
        try {
          stopInboundObserver = startInboundMessageObserver(capturedHandle, options, Date.now());
        } catch (err) {
          hlog("warn", "[headless] failed to start inbound message observer:", err?.message ?? err);
        }
      }

      // Catch connection errors (e.g. DESK-487 / code=4112 Duplicate connection) to prevent
      // unhandled rejection from crashing the process via WASM abort. Hoisted to the function
      // scope so disconnect() can deregister it; otherwise every loadExistingIdentity leaks a
      // process-level 'unhandledRejection' listener (one per session load).
      let connectionErrorHandler = undefined;
      if (options.onConnectionError) {
        connectionErrorHandler = (reason) => {
          if (reason instanceof Error && (
            reason.message.includes('TODO(DESK-') ||
            reason.message.includes('Duplicate connection') ||
            reason.message.includes('Device limit reached') ||
            reason.message.includes('Connection closed with unrecoverable')
          )) {
            process.off('unhandledRejection', connectionErrorHandler);
            connectionErrorHandler = undefined;
            options.onConnectionError(reason);
          }
        };
        process.on('unhandledRejection', connectionErrorHandler);
      }

      // Tear the session down: close the CSP connection AND disable auto-connect (so the
      // backend does not immediately reconnect and trigger a fresh 'Duplicate connection'),
      // then deregister the connection-error listener registered above.
      async function disconnect() {
        try { stopInboundObserver(); } catch {}
        if (connectionErrorHandler) {
          process.off('unhandledRejection', connectionErrorHandler);
          connectionErrorHandler = undefined;
        }
        try {
          capturedHandle?.connectionManager?.disconnectAndDisableAutoConnect?.();
        } catch {
          // Best-effort teardown: a backend that never fully connected has nothing to close.
        }
      }

      let finishSending;
      const onLost = () => options.onMessageGivenUp?.();
      let guard = {
        getLost: () => undefined,
        refusalOf: (messageId) => new Error(`Message was never confirmed, so it cannot be changed: ${messageId}`),
        isSending: () => false,
        setHeldBack: () => {},
        sendAgain: () => {
          throw new Error("outgoing messages are not guarded");
        },
        freeze: () => {},
      };
      try {
        if (capturedHandle) {
          const { connectionManager } = capturedHandle;
          finishSending = createSendingTracker(connectionManager); // first: it counts what is in upstream's queue
          guard = guardOutgoingTasks(connectionManager, {
            onLost,
            onCheckNeeded: () => options.onUnsentCheckNeeded?.(),
            onSendingAgain: async (messageId) => await options.onSendingAgain?.(messageId.toString()),
            backlogProcessed: backlog.processed,
          });
        }
      } catch (err) {
        hlog("warn", "[headless] outgoing messages are neither guarded nor waited for at a stop:", err?.message ?? err);
      }
      const unsent = capturedHandle ? createUnsentMessages(capturedHandle, guard, onLost) : undefined;

      async function sendTextMessage(recipientIdentity, text, quotedMessageId) {
        if (!capturedHandle) {
          throw new Error("Backend handle not captured - cannot send messages");
        }
        const contact = capturedHandle.model.contacts.getByIdentity(recipientIdentity);
        if (!contact) {
          throw new Error(`Contact not found: ${recipientIdentity}`);
        }
        // ModelStore has .type (ReceiverType.CONTACT) and .ctx (DbContactUid)
        const receiverLookup = { type: contact.type, uid: contact.ctx };
        const conversation = capturedHandle.model.conversations.getForReceiver(receiverLookup);
        if (!conversation) {
          throw new Error(`Conversation not found for contact: ${recipientIdentity}`);
        }
        // Generate a random u64 message ID
        const bytes = globalThis.crypto.getRandomValues(new Uint8Array(8));
        const view = new DataView(bytes.buffer);
        const id = view.getBigUint64(0, true);
        // Setting quotedMessageId makes the outgoing CSP task serialize a "> quote #<id>" wire prefix.
        await conversation.get().controller.addMessage.fromLocal({
          direction: 1, // MessageDirection.OUTBOUND = 1
          id,
          createdAt: new Date(),
          type: "text",
          text,
          ...(quotedMessageId ? { quotedMessageId: BigInt(quotedMessageId) } : {}),
        });
        return { messageId: id.toString() };
      }

      // Upstream generates thumbnail and dimensions in its UI, so this caller must supply them.
      function toUpstreamFile(media) {
        return {
          bytes: media.bytes,
          caption: media.caption,
          fileName: media.fileName ?? "attachment",
          fileSize: media.bytes.length,
          mediaType: media.mimeType,
          sendAsFile: media.type !== "image",
          thumbnailBytes: media.thumbnail?.bytes,
          thumbnailMediaType: media.thumbnail?.mimeType,
          dimensions: media.dimensions,
        };
      }

      async function sendMediaMessage(recipientIdentity, media) {
        if (!capturedHandle) {
          throw new Error("Backend handle not captured - cannot send messages");
        }
        const contact = capturedHandle.model.contacts.getByIdentity(recipientIdentity);
        if (!contact) {
          throw new Error(`Contact not found: ${recipientIdentity}`);
        }
        const receiverLookup = { type: contact.type, uid: contact.ctx };
        const conversation = capturedHandle.model.conversations.getForReceiver(receiverLookup);
        if (!conversation) {
          throw new Error(`Conversation not found for contact: ${recipientIdentity}`);
        }
        const conversationViewModel = capturedHandle.viewModel.conversation(receiverLookup);
        if (!conversationViewModel) {
          throw new Error(`Conversation view model not found for contact: ${recipientIdentity}`);
        }

        const beforeIds = new Set();
        for (const messageStore of conversation.get().controller.getAllMessages().get()) {
          beforeIds.add(messageStore.get().view.id.toString());
        }

        await conversationViewModel.viewModelController.sendMessage({
          type: "files",
          files: [toUpstreamFile(media)],
        });

        let newestMessage = undefined;
        for (const messageStore of conversation.get().controller.getAllMessages().get()) {
          const message = messageStore.get();
          const messageId = message.view.id.toString();
          if (beforeIds.has(messageId) || message.view.direction !== 1) {
            continue;
          }
          if (
            newestMessage === undefined ||
            newestMessage.view.createdAt.getTime() < message.view.createdAt.getTime()
          ) {
            newestMessage = message;
          }
        }

        if (newestMessage === undefined) {
          throw new Error(`Sent media message could not be located for contact: ${recipientIdentity}`);
        }

        return { messageId: newestMessage.view.id.toString() };
      }

      function getGroupConversation(conversationTag) {
        if (!capturedHandle) {
          throw new Error("Backend handle not captured - cannot send group messages");
        }
        // tag format: "group-CREATOR-HEXLE_GROUPID"
        const rest = conversationTag.slice(6); // skip "group-"
        const dashPos = rest.indexOf("-");
        if (dashPos === -1) {
          throw new Error(`Invalid group conversation tag: ${conversationTag}`);
        }
        const creatorIdentity = rest.slice(0, dashPos);
        const hexGroupId = rest.slice(dashPos + 1);
        const groupId = hexLeToU64(hexGroupId);
        const group = capturedHandle.model.groups.getByGroupIdAndCreator(groupId, creatorIdentity);
        if (!group) {
          throw new Error(`Group not found: ${conversationTag}`);
        }
        // ReceiverType.GROUP = 2
        const receiverLookup = { type: 2, uid: group.ctx };
        const conversation = capturedHandle.model.conversations.getForReceiver(receiverLookup);
        if (!conversation) {
          throw new Error(`Group conversation not found: ${conversationTag}`);
        }
        return { conversation, receiverLookup };
      }

      async function sendGroupTextMessage(conversationTag, text, quotedMessageId) {
        const { conversation } = getGroupConversation(conversationTag);
        const bytes = globalThis.crypto.getRandomValues(new Uint8Array(8));
        const view = new DataView(bytes.buffer);
        const id = view.getBigUint64(0, true);
        await conversation.get().controller.addMessage.fromLocal({
          direction: 1, // MessageDirection.OUTBOUND = 1
          id,
          createdAt: new Date(),
          type: "text",
          text,
          ...(quotedMessageId ? { quotedMessageId: BigInt(quotedMessageId) } : {}),
        });
        return { messageId: id.toString() };
      }

      async function sendGroupMediaMessage(conversationTag, media) {
        const { conversation, receiverLookup } = getGroupConversation(conversationTag);
        const conversationViewModel = capturedHandle.viewModel.conversation(receiverLookup);
        if (!conversationViewModel) {
          throw new Error(`Group conversation view model not found: ${conversationTag}`);
        }

        const beforeIds = new Set();
        for (const messageStore of conversation.get().controller.getAllMessages().get()) {
          beforeIds.add(messageStore.get().view.id.toString());
        }

        await conversationViewModel.viewModelController.sendMessage({
          type: "files",
          files: [toUpstreamFile(media)],
        });

        let newestMessage = undefined;
        for (const messageStore of conversation.get().controller.getAllMessages().get()) {
          const message = messageStore.get();
          const messageId = message.view.id.toString();
          if (beforeIds.has(messageId) || message.view.direction !== 1) {
            continue;
          }
          if (
            newestMessage === undefined ||
            newestMessage.view.createdAt.getTime() < message.view.createdAt.getTime()
          ) {
            newestMessage = message;
          }
        }

        if (newestMessage === undefined) {
          throw new Error(`Sent group media message could not be located for: ${conversationTag}`);
        }

        return { messageId: newestMessage.view.id.toString() };
      }

      // Resolve a conversation store from a bridge conversation tag (contact-XXXXXXXX or
      // group-CREATOR-HEXID), reusing the contact/group resolution used by the send paths.
      function getConversationByTag(conversationTag) {
        if (!capturedHandle) {
          throw new Error("Backend handle not captured - cannot resolve conversation");
        }
        if (conversationTag.startsWith("group-")) {
          return getGroupConversation(conversationTag).conversation;
        }
        const identity = conversationTag.startsWith("contact-") ? conversationTag.slice(8) : conversationTag;
        const contact = capturedHandle.model.contacts.getByIdentity(identity);
        if (!contact) {
          throw new Error(`Contact not found: ${identity}`);
        }
        const conversation = capturedHandle.model.conversations.getForReceiver({ type: contact.type, uid: contact.ctx });
        if (!conversation) {
          throw new Error(`Conversation not found: ${conversationTag}`);
        }
        return conversation;
      }

      async function sendReaction(conversationTag, targetMessageId, emoji, action) {
        // EmojiReaction is a branded string (single grapheme, ≤ 64 UTF-8 bytes). The brand is
        // erased at runtime, so a validated plain string is accepted by the model. Reject anything
        // too large rather than importing the vendor validator (keeps the runtime's ~/-import graph
        // minimal for the alias bundler).
        if (typeof emoji !== "string" || new TextEncoder().encode(emoji).byteLength > 64) {
          throw new Error(`Invalid emoji reaction: ${emoji}`);
        }
        const conversation = getConversationByTag(conversationTag);
        const messageStore = conversation.get().controller.getMessage(BigInt(targetMessageId));
        if (!messageStore) {
          throw new Error(`Message not found for reaction: ${conversationTag}/${targetMessageId}`);
        }
        const message = messageStore.get();
        if (unsent?.isLeftOver(message)) {
          throw guard.refusalOf(message.view.id);
        }
        if (action === "withdraw") {
          await message.controller.withdrawReaction.fromLocal(emoji);
        } else {
          await message.controller.addReaction.fromLocal(emoji, new Date());
        }
      }

      async function editMessage(conversationTag, targetMessageId, newText) {
        const conversation = getConversationByTag(conversationTag);
        const messageStore = conversation.get().controller.getMessage(BigInt(targetMessageId));
        if (!messageStore) {
          throw new Error(`Message not found for edit: ${conversationTag}/${targetMessageId}`);
        }
        if (unsent?.isLeftOver(messageStore.get())) {
          if (unsent.holdEdit(conversation, targetMessageId, newText)) return;
          throw guard.refusalOf(messageStore.get().view.id);
        }
        const { controller } = messageStore.get();
        // editMessage.fromLocal exists only on the OUTBOUND controller, and not for deleted messages.
        if (controller.editMessage?.fromLocal === undefined) {
          throw new Error("In Threema, you can edit only your own messages, and only if they are not deleted.");
        }
        // Empty text is dropped by the vendor.
        await controller.editMessage.fromLocal({ newText, lastEditedAt: new Date() });
      }

      async function deleteMessage(conversationTag, targetMessageId) {
        // Delete-for-everyone, only for own messages. A redelivery is safe.
        const conversation = getConversationByTag(conversationTag);
        await unsent.deleteOwnMessage(conversation, targetMessageId);
      }

      async function markConversationRead(conversationTag) {
        const conversation = getConversationByTag(conversationTag);
        await conversation.get().controller.read.fromLocal(new Date());
      }

      async function fetchBackfill(conversationTag, messageId) {
        try {
          return await fetchBackfillMessage(capturedHandle, getConversationByTag(conversationTag), messageId);
        } catch (err) {
          return { status: "failed", reason: err?.message ?? String(err) };
        }
      }

      const ownThreemaIdentity = (() => { try { return capturedHandle?.model.user.identity; } catch { return undefined; } })();
      return { backendEndpoint, recoveryEndpoint: localRecoveryEndpoint, disconnect, sendTextMessage, sendMediaMessage, sendGroupTextMessage, sendGroupMediaMessage, sendReaction, editMessage, deleteMessage, markConversationRead, waitForBacklogProcessed: () => backlog.processed, listBackfillCandidates: async (sinceMs) => listBackfillCandidates(capturedHandle, sinceMs), fetchBackfillMessage: fetchBackfill, listUnsentMessages: async () => unsent?.list() ?? { messages: [], complete: false }, sendMessagesAgain: async (messages, heldBackIds) => unsent?.sendAgain(getConversationByTag, messages, heldBackIds), finishSending: async () => { guard.freeze(); await finishSending?.(); }, ownThreemaIdentity };
    }

    export async function startPairingWithHeadlessBackend(options) {
      __onLog = options.onLog;
      const logging = createLoggerFactory();
      await initializeWasmPackages(logging);
      const endpoint = createEndpointService({ logging });
      const factories = createHeadlessDesktopFactories({
        appPath: options.profileDir,
        hasIdentity: () => false,
        loggerFactory: logging,
      });
      const services = { endpoint, logging };
      const backendEndpoint = await Backend.createFromDeviceJoin(
        createBackendInit(endpoint, logging, options),
        factories,
        services,
        createDeviceLinkingSetup(endpoint, logging, options),
        false,
      );

      return { backendEndpoint };
    }
