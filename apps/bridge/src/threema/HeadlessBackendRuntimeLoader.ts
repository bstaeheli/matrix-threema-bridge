import { mkdir, mkdtemp, rename, rm, writeFile, stat } from "node:fs/promises";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build, type Plugin } from "esbuild";
import type { Logger } from "pino";
import {
  createDesktopBackendBuildWiring,
  extractImportMetaEnvKeys,
  type DesktopAliasMapping,
  type DesktopBackendBuildWiring
} from "./DesktopBackendBuildWiring.js";
import {
  createHeadlessDesktopFactoryVirtualSource,
  createHeadlessExternalDependencyRecorderPlugin,
  factoryExportName
} from "./HeadlessBackendFactoryRuntimeLoader.js";
import type { BackendLoadInput, BackendPairInput } from "./HeadlessThreemaBackendHost.js";
import type { BackfillMessage, LoadedThreemaIdentity, PairingResult, PairingState } from "./ThreemaBridgeClient.js";
import { createPairingQrCode } from "./pairingQrCode.js";
import { rendezvousEmojisForBytes } from "./rendezvousEmoji.js";

export interface HeadlessBackendRuntimeLoaderOptions {
  readonly upstreamRoot: string;
  readonly buildWiring?: DesktopBackendBuildWiring;
  readonly logger?: Logger;
  /**
   * Path to a prebuilt runtime `.mjs` (see `buildRuntimeArtifact`). When set and the file
   * exists, the loader imports it directly instead of re-bundling the vendor source per call.
   * Falls back to an in-place build when unset or missing, so it is purely an optimization.
   */
  readonly prebuiltArtifactPath?: string;
}

/** Stable subdirectory (under the Desktop app root) for the prebuilt runtime artifact. */
const prebuiltRuntimeDirName = ".matrix-threema-bridge-runtime-prebuilt";
const prebuiltRuntimeFileName = "headless-backend-runtime.mjs";

type RuntimeLogLevel = "trace" | "debug" | "info" | "warn" | "error";

/** The virtual runtime entry functions accept a single options object and return a Promise. */
type RuntimeEntryFunction = (options: Record<string, unknown>) => Promise<unknown>;

const runtimeEntrypoint = "headless-backend-runtime";
const runtimeExportName = "loadExistingIdentityWithHeadlessBackend";
const pairingRuntimeExportName = "startPairingWithHeadlessBackend";

export class HeadlessBackendRuntimeLoader {
  readonly #upstreamRoot: string;
  readonly #buildWiring: DesktopBackendBuildWiring;
  readonly #logger: Logger | undefined;
  readonly #prebuiltArtifactPath: string | undefined;

  public constructor(options: HeadlessBackendRuntimeLoaderOptions) {
    this.#upstreamRoot = options.upstreamRoot;
    this.#buildWiring = options.buildWiring ?? createDesktopBackendBuildWiring(options.upstreamRoot);
    this.#logger = options.logger;
    this.#prebuiltArtifactPath = options.prebuiltArtifactPath;
  }

  /**
   * Builds an `onLog` sink for the in-runtime `hlog()` helper from the injected Pino logger.
   * Returns `undefined` when no logger was injected so the runtime keeps using `console.*`
   * (existing tests/standalone behavior is unchanged).
   */
  #createRuntimeLogSink(): ((level: RuntimeLogLevel, args: readonly unknown[]) => void) | undefined {
    const runtimeLog = this.#logger?.child({ component: "threema-runtime" });
    if (runtimeLog === undefined) {
      return undefined;
    }
    const levelMap: Record<RuntimeLogLevel, "debug" | "info" | "warn" | "error"> = {
      trace: "debug",
      debug: "debug",
      info: "info",
      warn: "warn",
      error: "error"
    };
    return (level, args) => {
      const mapped = levelMap[level] ?? "info";
      const message = args.map((arg) => (typeof arg === "string" ? arg : safeStringify(arg))).join(" ");
      runtimeLog[mapped]({ args }, message);
    };
  }

  public async loadExistingIdentity(input: BackendLoadInput): Promise<LoadedThreemaIdentity> {
    const runtime = await this.#importRuntime();
    const loadExistingIdentity = runtime[runtimeExportName] as RuntimeEntryFunction | undefined;
    if (typeof loadExistingIdentity !== "function") {
      throw new Error(`Headless backend runtime did not export ${runtimeExportName}.`);
    }

    const onLog = this.#createRuntimeLogSink();
    const result = (await loadExistingIdentity({
      keyStoragePassword: input.keyStoragePassword,
      profileDir: input.profileDir,
      onIncomingMessage: input.onIncomingMessage,
      onConnectionError: input.onConnectionError,
      ...(onLog ? { onLog } : {})
    })) as {
      sendTextMessage?: (identity: string, text: string) => Promise<{ messageId: string }>;
      sendMediaMessage?: (
        identity: string,
        media: {
          readonly type: "image" | "video" | "audio" | "file";
          readonly mimeType: string;
          readonly fileName?: string;
          readonly caption?: string;
          readonly bytes: Buffer;
        }
      ) => Promise<{ messageId: string }>;
      sendGroupTextMessage?: (conversationTag: string, text: string) => Promise<{ messageId: string }>;
      sendGroupMediaMessage?: (
        conversationTag: string,
        media: {
          readonly type: "image" | "video" | "audio" | "file";
          readonly mimeType: string;
          readonly fileName?: string;
          readonly caption?: string;
          readonly bytes: Buffer;
        }
      ) => Promise<{ messageId: string }>;
      backfillMessagesSince?: (sinceMs: number, maxMessages?: number) => Promise<readonly unknown[]>;
      disconnect?: () => Promise<void>;
    };

    return {
      profileDir: input.profileDir,
      disconnect: result.disconnect,
      sendTextMessage: result.sendTextMessage,
      sendMediaMessage: result.sendMediaMessage,
      sendGroupTextMessage: result.sendGroupTextMessage,
      sendGroupMediaMessage: result.sendGroupMediaMessage,
      backfillMessagesSince: result.backfillMessagesSince
        ? async (sinceMs: number, maxMessages?: number) =>
            (await result.backfillMessagesSince!(sinceMs, maxMessages)) as readonly BackfillMessage[]
        : undefined
    };
  }

  public async startPairing(input: BackendPairInput): Promise<PairingResult> {
    const runtime = await this.#importRuntime();
    const startPairing = runtime[pairingRuntimeExportName] as RuntimeEntryFunction | undefined;
    if (typeof startPairing !== "function") {
      throw new Error(`Headless backend runtime did not export ${pairingRuntimeExportName}.`);
    }

    const states: PairingState[] = [];
    const onLog = this.#createRuntimeLogSink();
    await startPairing({
      keyStoragePassword: input.keyStoragePassword,
      onPairingState: async (state: unknown) => {
        const normalizedState = await normalizePairingState(state);
        states.push(normalizedState);
        await input.onPairingState?.(normalizedState);
      },
      profileDir: input.profileDir,
      ...(onLog ? { onLog } : {})
    });
    return { profileDir: input.profileDir, states };
  }

  /**
   * Build the runtime bundle once to a stable artifact path (under the Desktop app root, where
   * the runtime must live for Node module resolution). Children then import this prebuilt file
   * instead of each re-bundling the vendor source. Returns the artifact path. Writes atomically.
   */
  public async buildRuntimeArtifact(targetPath?: string): Promise<string> {
    const artifactPath = targetPath ?? defaultPrebuiltArtifactPath(this.#upstreamRoot);
    const outputText = await this.#buildRuntimeText();
    await mkdir(path.dirname(artifactPath), { recursive: true });
    const tempPath = `${artifactPath}.tmp-${process.pid}`;
    await writeFile(tempPath, outputText, "utf8");
    await rename(tempPath, artifactPath);
    return artifactPath;
  }

  async #importRuntime(): Promise<Record<string, unknown>> {
    // Fast path: import a prebuilt artifact if one was provided and exists.
    if (this.#prebuiltArtifactPath !== undefined && (await pathExists(this.#prebuiltArtifactPath))) {
      return (await import(pathToFileURL(this.#prebuiltArtifactPath).href)) as Record<string, unknown>;
    }

    const outputText = await this.#buildRuntimeText();
    let probeDir: string | undefined;
    try {
      probeDir = await mkdtemp(path.join(getDesktopAppRoot(this.#upstreamRoot), ".matrix-threema-bridge-runtime-"));
      const runtimeFile = path.join(probeDir, "headless-backend-runtime.mjs");
      await writeFile(runtimeFile, outputText, "utf8");
      return (await import(pathToFileURL(runtimeFile).href)) as Record<string, unknown>;
    } finally {
      if (probeDir !== undefined) {
        await rm(probeDir, { recursive: true, force: true });
      }
    }
  }

  /** Bundle the headless runtime to ESM text via esbuild (no IO beyond reading the vendor source). */
  async #buildRuntimeText(): Promise<string> {
    const resolvedAliasSpecifiers = new Set<string>();
    const unresolvedAliasSpecifiers = new Set<string>();
    const externalDependencySpecifiers = new Set<string>();
    const migrationGlobJs = buildMigrationGlobFunction(this.#upstreamRoot);
    const navigatorShim = `if (typeof self === "undefined") { globalThis.self = globalThis; } if (!self.navigator) { self.navigator = { userAgent: "ThreemaBridge/1.0", onLine: true, language: "en" }; } else if (self.navigator.onLine === undefined) { Object.defineProperty(self.navigator, "onLine", { get() { return true; } }); }`;
    const result = await build({
      absWorkingDir: this.#upstreamRoot,
      banner: {
        js: `import { createRequire as __headlessCreateRequire } from "node:module"; const require = __headlessCreateRequire(import.meta.url); ${navigatorShim}; ${migrationGlobJs}`
      },
      bundle: true,
      define: this.#buildWiring.define,
      entryPoints: [runtimeEntrypoint],
      format: "esm",
      logLevel: "silent",
      platform: "node",
      plugins: [
        createVirtualRuntimeModulePlugin(createVirtualRuntimeSource()),
        createAliasBundlingPlugin(this.#buildWiring.aliases, resolvedAliasSpecifiers, unresolvedAliasSpecifiers),
        createHeadlessExternalDependencyRecorderPlugin(externalDependencySpecifiers, this.#upstreamRoot)
      ],
      sourcemap: false,
      treeShaking: true,
      write: false
    });
    const outputText = result.outputFiles.map((outputFile) => outputFile.text).join("\n");
    const remainingImportMetaEnvKeys = extractImportMetaEnvKeys(outputText);
    if (unresolvedAliasSpecifiers.size > 0) {
      throw new Error(`Unresolved Desktop aliases: ${Array.from(unresolvedAliasSpecifiers).sort().join(", ")}`);
    }
    if (remainingImportMetaEnvKeys.length > 0) {
      throw new Error(`Unresolved import.meta.env keys: ${remainingImportMetaEnvKeys.join(", ")}`);
    }

    return outputText;
  }
}

/** Stable path for the prebuilt runtime artifact (under the Desktop app root). */
export function defaultPrebuiltArtifactPath(upstreamRoot: string): string {
  return path.join(getDesktopAppRoot(upstreamRoot), prebuiltRuntimeDirName, prebuiltRuntimeFileName);
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function normalizePairingState(state: unknown): Promise<PairingState> {
  if (!isPairingStateRecord(state)) {
    throw new Error("Received invalid pairing state from headless backend runtime.");
  }

  if (state.state === "waiting-for-handshake") {
    if (!("joinUri" in state) || typeof state.joinUri !== "string") {
      throw new Error("Received waiting-for-handshake pairing state without join URI.");
    }
    return {
      state: "waiting-for-handshake",
      joinUri: state.joinUri,
      qrCode: await createPairingQrCode(state.joinUri)
    };
  }

  if (state.state === "nominated") {
    if (!("rph" in state) || !isIterableNumberState(state.rph)) {
      throw new Error("Received nominated pairing state without rendezvous path hash.");
    }
    const rph = Array.from(state.rph);
    return {
      state: "nominated",
      rph,
      emojis: rendezvousEmojisForBytes(rph)
    };
  }

  return state as PairingState;
}

function isPairingStateRecord(state: unknown): state is { readonly state: string; readonly rph?: unknown } {
  return typeof state === "object" && state !== null && "state" in state;
}

function isIterableNumberState(value: unknown): value is Iterable<number> {
  return value instanceof Uint8Array || Array.isArray(value);
}

function createVirtualRuntimeSource(): string {
  return `
    import { MessageChannel as NodeMessageChannel } from "node:worker_threads";
    import { readFileSync } from "node:fs";
    import { get as httpsGet } from "node:https";
    import { Backend } from "~/common/dom/backend";
    import { createEndpointService } from "~/common/dom/utils/endpoint";
    import { TRANSFER_HANDLER } from "~/common/index";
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

    ${createHeadlessDesktopFactoryVirtualSource()}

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
                throw new Error(\`Assertion failed: \${format(data).join(" ")}\`);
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
              hlog("debug", \`[headless] \${serviceName}.\${String(property)} called (no-op)\`);
              return undefined;
            };
          }
          return () => {
            throw new Error(\`\${serviceName}.\${String(property)} is not available in the headless backend host\`);
          };
        },
      });
    }

    function exposeFrontendEndpoint(endpoint, logging, label) {
      const { local, remote } = endpoint.createEndpointPair();
      endpoint.exposeProxy(createUnsupportedFrontendService(label), local, logging.logger(\`headless.\${label}\`));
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
      const url = \`https://blob-mirror-\${prefix4}.\${domain}/\${prefix8}/\${blobIdHex}?deviceId=\${d2mDeviceIdHex}&deviceGroupId=\${dgidHex}&scope=public\`;

      hlog("info", "[headless] directBlobDownload: fetching", url.replace(blobIdHex, blobIdHex.slice(0, 8) + "..."));

      try {
        // Use Node.js https module directly to avoid any fetch interception in the bundled runtime
        const blobBytes = await new Promise((resolve, reject) => {
          const timeoutId = setTimeout(() => reject(new Error("blob download timed out")), 30000);
          httpsGet(url, (res) => {
            if (res.statusCode !== 200) {
              clearTimeout(timeoutId);
              res.resume();
              reject(new Error(\`HTTP \${res.statusCode}\`));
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

    async function fetchMessageMedia(handle, conversationTag, messageIdStr) {
      if (!conversationTag.startsWith("contact-")) {
        return undefined;
      }
      const identity = conversationTag.slice(8);
      const contact = handle.model.contacts.getByIdentity(identity);
      if (!contact) return undefined;
      const receiverLookup = { type: contact.type, uid: contact.ctx };
      const conversation = handle.model.conversations.getForReceiver(receiverLookup);
      if (!conversation) return undefined;

      const messageId = BigInt(messageIdStr);
      const messageStore = conversation.get().controller.getMessage(messageId);
      if (!messageStore) return undefined;

      const message = messageStore.get();
      // Return null (not undefined) for outbound messages — the caller uses null to skip the
      // entire notification rather than dispatching an echo back to Matrix.
      if (message.view?.direction === 1) return null;
      const type = message.type;
      if (!["file", "image", "video", "audio"].includes(type)) return undefined;

      return await waitForBlobAndFetch(messageStore);
    }

    // Decode a 16-char little-endian hex string to a BigInt (GroupId).
    function hexLeToU64(hex) {
      const bytes = new Uint8Array(hex.match(/../g).map((b) => parseInt(b, 16)));
      return new DataView(bytes.buffer).getBigUint64(0, true);
    }

    async function fetchGroupMessageInfo(handle, tag, messageIdStr) {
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

      let senderIdentity;
      try {
        senderIdentity = message.controller.sender().get().view.identity;
      } catch {
        return undefined;
      }

      let media = undefined;
      const type = message.type;
      if (["file", "image", "video", "audio"].includes(type)) {
        media = await waitForBlobAndFetch(messageStore);
      }

      return { senderIdentity, groupName, media };
    }

    async function fetchBackfillMessages(handle, sinceMs, maxMessages) {
      const results = [];
      let allConvs;
      try {
        allConvs = handle.model.conversations.getAll().get();
      } catch (err) {
        hlog("warn", "[headless] backfill: failed to get conversations:", err?.message ?? err);
        return results;
      }
      for (const convStore of allConvs) {
        if (results.length >= maxMessages) break;
        try {
          const conv = convStore.get();
          const receiver = conv.controller.receiver().get();
          const receiverType = receiver.type; // 0=CONTACT, 2=GROUP
          if (receiverType !== 0 && receiverType !== 2) continue;
          const conversationTag = receiver.controller.notificationTag;
          if (!conversationTag) continue;
          const messages = conv.controller.getAllMessages().get();
          for (const msgStore of messages) {
            if (results.length >= maxMessages) break;
            try {
              const msg = msgStore.get();
              const receivedAt = msg.view.receivedAt;
              if (!receivedAt || receivedAt.getTime() <= sinceMs) continue;
              let senderIdentity, senderName, groupName;
              if (receiverType === 0) {
                senderIdentity = receiver.view.identity;
                senderName = receiver.view.displayName;
              } else {
                groupName = receiver.view.displayName;
                try {
                  const sender = msg.controller.sender().get();
                  senderIdentity = sender.view.identity;
                  senderName = sender.view.displayName;
                } catch {
                  continue;
                }
              }
              const messageId = msg.view.id.toString();
              const type = msg.type;
              if (type === "text") {
                results.push({ conversationTag, messageId, senderIdentity, senderName, groupName, body: msg.view.text, receivedAt });
              } else if (type === "file" || type === "image" || type === "video" || type === "audio") {
                // For backfill, use a shorter timeout - don't block startup for undownloaded blobs
                const media = await waitForBlobAndFetch(msgStore, 5000);
                if (media) {
                  results.push({
                    conversationTag, messageId, senderIdentity, senderName, groupName,
                    media,
                    receivedAt,
                  });
                } else {
                  hlog("warn", "[headless] backfill: skipping media message", messageId, "(blob not available)");
                }
              }
            } catch {
              // skip individual message errors
            }
          }
        } catch {
          // skip individual conversation errors
        }
      }
      results.sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime());
      return results;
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
      if (!options?.onIncomingMessage) return () => {};
      const DELTA_ADDED = 0; // DeltaUpdateType.ADDED
      const GRACE_MS = 10000;
      const retainedStores = []; // strong refs so the set stores are not GC'd (see above)
      const unsubscribers = [];
      const subscribedConvTags = new Set();
      let disposed = false;

      async function handleNewMessage(conversationTag, receiver, receiverType, msgStore) {
        let msg;
        try { msg = msgStore.get(); } catch { return; }
        if (msg?.view?.direction === 1) return; // outbound — never echo our own sends
        const receivedAt = msg?.view?.receivedAt;
        // Skip historical messages dragged in by the post-connect reflection sync.
        if (!receivedAt || receivedAt.getTime() < startedAt - GRACE_MS) return;
        const messageId = msg.view.id.toString();
        let senderIdentity, senderName, groupName, body, media;
        if (receiverType === 0) {
          senderIdentity = receiver.view.identity;
          senderName = receiver.view.displayName;
        } else {
          groupName = receiver.view.displayName;
          try {
            const sender = msg.controller.sender().get();
            senderIdentity = sender.view.identity;
            senderName = sender.view.displayName;
          } catch { return; }
        }
        const type = msg.type;
        if (type === "text") {
          body = msg.view.text;
        } else if (type === "file" || type === "image" || type === "video" || type === "audio") {
          media = await waitForBlobAndFetch(msgStore, 15000);
          if (!media) { hlog("warn", "[headless] observer: media not available, skipping", messageId); return; }
        } else {
          return; // unsupported message type
        }
        hlog("debug", "[headless] observer dispatching inbound:", conversationTag, messageId, "media:", media !== undefined);
        __dispatchInbound(options, { senderIdentity, senderName, groupName, body, media, conversationTag, messageId });
      }

      function subscribeConversation(convStore) {
        if (disposed) return;
        let conv, receiver, receiverType, conversationTag, messagesSet;
        try {
          conv = convStore.get();
          receiver = conv.controller.receiver().get();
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
              void handleNewMessage(conversationTag, receiver, receiverType, msgStore)
                .catch((err) => hlog("warn", "[headless] observer dispatch error:", err?.message ?? err));
            }
          });
          unsubscribers.push(unsub);
        } catch (err) {
          hlog("warn", "[headless] observer: failed to subscribe conversation", conversationTag, err?.message ?? err);
        }
        // One-time scan of current messages to catch any added between conversation creation and
        // this subscription (e.g. a brand-new conversation's first message). The receivedAt floor
        // and __dispatchInbound dedup keep this from re-bridging history or double-dispatching.
        try {
          for (const msgStore of messagesSet.get()) {
            void handleNewMessage(conversationTag, receiver, receiverType, msgStore).catch(() => {});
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
            let media = undefined;

            if (tag.startsWith("contact-")) {
              senderIdentity = tag.slice(8);
              // For 1:1 chats, senderName is only set on group messages; use receiverConversation
              // (the contact's display name) as fallback for 1:1 contacts.
              senderName = notification.receiverConversation;
              if (notification.identifier) {
                // fetchMessageMedia returns null for outbound messages (skip the echo), undefined for
                // inbound text messages (dispatch body only), or a media object for inbound media.
                const handle = getHandle?.();
                if (handle) {
                  const mediaResult = await fetchMessageMedia(handle, tag, notification.identifier);
                  if (mediaResult === null) return;  // outbound — do not echo back to Matrix
                  media = mediaResult;
                } else {
                  hlog("warn", "[headless] no handle available for media fetch — message", notification.identifier);
                }
              }
            } else if (tag.startsWith("group-") && notification.identifier) {
              // For group messages, senderName is the message sender's display name.
              senderName = notification.senderName;
              const handle = getHandle?.();
              if (handle) {
                const groupInfo = await fetchGroupMessageInfo(handle, tag, notification.identifier);
                if (groupInfo) {
                  senderIdentity = groupInfo.senderIdentity;
                  groupName = groupInfo.groupName;
                  // Always use media from groupInfo; caption is embedded in media.caption.
                  media = groupInfo.media;
                } else {
                  // outbound message or unresolvable group — do not dispatch
                  hlog("warn", "[headless] group info fetch returned undefined for", tag, notification.identifier);
                  return;
                }
              } else {
                hlog("warn", "[headless] no handle available for group media fetch — message", notification.identifier);
                return;
              }
            }

            hlog("debug", "[headless] dispatching onIncomingMessage:", tag, "media:", media !== undefined, "body:", body !== undefined);
            __dispatchInbound(options, {
              senderIdentity,
              senderName,
              groupName,
              body,
              media,
              conversationTag: tag,
              messageId: notification.identifier,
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
          systemDialogEndpoint: exposeFrontendEndpoint(endpoint, logging, "systemDialog"),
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

    function createLoadingStateSetup(endpoint, logging) {
      const { local, remote } = endpoint.createEndpointPair();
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
          updateState() {},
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

    export async function ${runtimeExportName}(options) {
      __onLog = options.onLog;
      const logging = createLoggerFactory();
      await initializeWasmPackages(logging);
      const endpoint = createEndpointService({ logging });
      const factories = ${factoryExportName}({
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

      const backendEndpoint = await Backend.createFromKeyStorage(
        createBackendInit(endpoint, logging, options, () => capturedHandle),
        factories,
        services,
        options.keyStoragePassword,
        createLoadingStateSetup(endpoint, logging),
        endpoint.transfer(remoteRecoveryEndpoint, [remoteRecoveryEndpoint]),
      );

      // Restore original
      endpoint.exposeProxy = origExposeProxy;

      // Start the message-store observer so REFLECTED inbound messages (the normal case when the
      // user's phone is the connection leader) are bridged too, not just leader-direct messages.
      let stopInboundObserver = () => {};
      if (capturedHandle) {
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

      async function sendTextMessage(recipientIdentity, text) {
        if (!capturedHandle) {
          throw new Error("Backend handle not captured - cannot send messages");
        }
        const contact = capturedHandle.model.contacts.getByIdentity(recipientIdentity);
        if (!contact) {
          throw new Error(\`Contact not found: \${recipientIdentity}\`);
        }
        // ModelStore has .type (ReceiverType.CONTACT) and .ctx (DbContactUid)
        const receiverLookup = { type: contact.type, uid: contact.ctx };
        const conversation = capturedHandle.model.conversations.getForReceiver(receiverLookup);
        if (!conversation) {
          throw new Error(\`Conversation not found for contact: \${recipientIdentity}\`);
        }
        // Generate a random u64 message ID
        const bytes = globalThis.crypto.getRandomValues(new Uint8Array(8));
        const view = new DataView(bytes.buffer);
        const id = view.getBigUint64(0, true);
        await conversation.get().controller.addMessage.fromLocal({
          direction: 1, // MessageDirection.OUTBOUND = 1
          id,
          createdAt: new Date(),
          type: "text",
          text,
        });
        return { messageId: id.toString() };
      }

      async function sendMediaMessage(recipientIdentity, media) {
        if (!capturedHandle) {
          throw new Error("Backend handle not captured - cannot send messages");
        }
        const contact = capturedHandle.model.contacts.getByIdentity(recipientIdentity);
        if (!contact) {
          throw new Error(\`Contact not found: \${recipientIdentity}\`);
        }
        const receiverLookup = { type: contact.type, uid: contact.ctx };
        const conversation = capturedHandle.model.conversations.getForReceiver(receiverLookup);
        if (!conversation) {
          throw new Error(\`Conversation not found for contact: \${recipientIdentity}\`);
        }
        const conversationViewModel = capturedHandle.viewModel.conversation(receiverLookup);
        if (!conversationViewModel) {
          throw new Error(\`Conversation view model not found for contact: \${recipientIdentity}\`);
        }

        const beforeIds = new Set();
        for (const messageStore of conversation.get().controller.getAllMessages().get()) {
          beforeIds.add(messageStore.get().view.id.toString());
        }

        await conversationViewModel.viewModelController.sendMessage({
          type: "files",
          files: [
            {
              bytes: media.bytes,
              caption: media.caption,
              fileName: media.fileName ?? "attachment",
              fileSize: media.bytes.length,
              mediaType: media.mimeType,
              sendAsFile: media.type !== "image",
            },
          ],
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
          throw new Error(\`Sent media message could not be located for contact: \${recipientIdentity}\`);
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
          throw new Error(\`Invalid group conversation tag: \${conversationTag}\`);
        }
        const creatorIdentity = rest.slice(0, dashPos);
        const hexGroupId = rest.slice(dashPos + 1);
        const groupId = hexLeToU64(hexGroupId);
        const group = capturedHandle.model.groups.getByGroupIdAndCreator(groupId, creatorIdentity);
        if (!group) {
          throw new Error(\`Group not found: \${conversationTag}\`);
        }
        // ReceiverType.GROUP = 2
        const receiverLookup = { type: 2, uid: group.ctx };
        const conversation = capturedHandle.model.conversations.getForReceiver(receiverLookup);
        if (!conversation) {
          throw new Error(\`Group conversation not found: \${conversationTag}\`);
        }
        return { conversation, receiverLookup };
      }

      async function sendGroupTextMessage(conversationTag, text) {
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
        });
        return { messageId: id.toString() };
      }

      async function sendGroupMediaMessage(conversationTag, media) {
        const { conversation, receiverLookup } = getGroupConversation(conversationTag);
        const conversationViewModel = capturedHandle.viewModel.conversation(receiverLookup);
        if (!conversationViewModel) {
          throw new Error(\`Group conversation view model not found: \${conversationTag}\`);
        }

        const beforeIds = new Set();
        for (const messageStore of conversation.get().controller.getAllMessages().get()) {
          beforeIds.add(messageStore.get().view.id.toString());
        }

        await conversationViewModel.viewModelController.sendMessage({
          type: "files",
          files: [
            {
              bytes: media.bytes,
              caption: media.caption,
              fileName: media.fileName ?? "attachment",
              fileSize: media.bytes.length,
              mediaType: media.mimeType,
              sendAsFile: media.type !== "image",
            },
          ],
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
          throw new Error(\`Sent group media message could not be located for: \${conversationTag}\`);
        }

        return { messageId: newestMessage.view.id.toString() };
      }

      async function backfillMessagesSince(sinceMs, maxMessages = 500) {
        if (!capturedHandle) return [];
        return fetchBackfillMessages(capturedHandle, sinceMs, maxMessages);
      }

      return { backendEndpoint, recoveryEndpoint: localRecoveryEndpoint, disconnect, sendTextMessage, sendMediaMessage, sendGroupTextMessage, sendGroupMediaMessage, backfillMessagesSince };
    }

    export async function ${pairingRuntimeExportName}(options) {
      __onLog = options.onLog;
      const logging = createLoggerFactory();
      await initializeWasmPackages(logging);
      const endpoint = createEndpointService({ logging });
      const factories = ${factoryExportName}({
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
  `;
}

function createVirtualRuntimeModulePlugin(source: string): Plugin {
  return {
    name: "headless-backend-runtime-entrypoint",
    setup(buildContext) {
      buildContext.onResolve({ filter: new RegExp(`^${escapeRegExp(runtimeEntrypoint)}$`) }, () => ({
        namespace: "headless-backend-runtime",
        path: runtimeEntrypoint
      }));
      buildContext.onLoad({ filter: /.*/, namespace: "headless-backend-runtime" }, () => ({
        contents: source,
        loader: "ts",
        resolveDir: getDesktopAppRoot(buildContext.initialOptions.absWorkingDir ?? process.cwd())
      }));
    }
  };
}

function createAliasBundlingPlugin(
  aliases: readonly DesktopAliasMapping[],
  resolvedAliasSpecifiers: Set<string>,
  unresolvedAliasSpecifiers: Set<string>
): Plugin {
  return {
    name: "headless-runtime-alias-bundler",
    setup(buildContext) {
      buildContext.onResolve({ filter: /^~\// }, async (args) => {
        const resolvedPath = await resolveDesktopAliasImport(args.path, aliases);
        if (resolvedPath === undefined) {
          unresolvedAliasSpecifiers.add(args.path);
          return { path: args.path, external: true };
        }

        resolvedAliasSpecifiers.add(args.path);
        return { path: resolvedPath };
      });
    }
  };
}

async function resolveDesktopAliasImport(
  specifier: string,
  aliases: readonly DesktopAliasMapping[]
): Promise<string | undefined> {
  const alias = aliases.find((mapping) => specifier === mapping.find || specifier.startsWith(`${mapping.find}/`));
  if (alias === undefined) {
    return undefined;
  }

  const suffix = specifier.slice(alias.find.length).replace(/^\//, "");
  const basePath = suffix.length === 0 ? alias.replacement : path.join(alias.replacement, suffix);
  const extensionAliasCandidates = createExtensionAliasCandidates(basePath);
  const candidates = [
    basePath,
    ...extensionAliasCandidates,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    `${basePath}.js`,
    `${basePath}.mjs`,
    path.join(basePath, "index.ts"),
    path.join(basePath, "index.tsx"),
    path.join(basePath, "index.js"),
    path.join(basePath, "index.mjs")
  ];

  for (const candidate of candidates) {
    if (await fileExists(candidate)) {
      return candidate;
    }
  }

  return undefined;
}

function createExtensionAliasCandidates(basePath: string): readonly string[] {
  const extension = path.extname(basePath);
  if (extension !== ".js" && extension !== ".mjs") {
    return [];
  }

  return [`${basePath.slice(0, -extension.length)}.ts`, `${basePath.slice(0, -extension.length)}.tsx`];
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }

    throw error;
  }
}

function getDesktopAppRoot(upstreamRoot: string): string {
  return path.join(upstreamRoot, "apps", "desktop");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function safeStringify(value: unknown): string {
  if (value instanceof Error) {
    return value.message;
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * Builds a JavaScript string defining `__headlessImportMetaGlob` that returns
 * the actual Threema Desktop migration SQL files. This replaces the Vite-specific
 * `import.meta.glob('/migrations/*.sql', { eager: true, query: '?raw', import: 'default' })`
 * call that esbuild cannot handle natively.
 */
function buildMigrationGlobFunction(upstreamRoot: string): string {
  const migrationsDir = path.join(upstreamRoot, "apps", "desktop", "src", "migrations");
  let files: string[];
  try {
    files = readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();
  } catch {
    // If migrations dir doesn't exist, fall back to empty
    return "const __headlessImportMetaGlob = () => ({});";
  }

  const entries: string[] = [];
  for (const file of files) {
    const content = readFileSync(path.join(migrationsDir, file), "utf8");
    const key = `/migrations/${file}`;
    entries.push(`${JSON.stringify(key)}: ${JSON.stringify(content)}`);
  }

  return `const __headlessImportMetaGlob = () => ({${entries.join(",")}});`;
}
