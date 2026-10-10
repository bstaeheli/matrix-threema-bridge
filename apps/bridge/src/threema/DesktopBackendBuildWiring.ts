import path from "node:path";

export interface DesktopAliasMapping {
  readonly find: string;
  readonly replacement: string;
}

export interface DesktopBackendBuildWiring {
  readonly aliases: readonly DesktopAliasMapping[];
  readonly importMetaEnv: Readonly<Record<string, unknown>>;
  readonly define: Readonly<Record<string, string>>;
}

export interface DesktopBackendBuildWiringOptions {
  readonly variant?: "consumer" | "work" | "custom";
  readonly environment?: "sandbox" | "live" | "onprem";
  readonly mode?: "development" | "production" | "testing";
}

export function createDesktopBackendBuildWiring(
  upstreamRoot: string,
  options: DesktopBackendBuildWiringOptions = {}
): DesktopBackendBuildWiring {
  const desktopSrc = path.join(upstreamRoot, "apps", "desktop", "src");
  const variant = options.variant ?? "consumer";
  const environment = options.environment ?? "sandbox";
  const mode = options.mode ?? "development";
  const buildFlavor = `${variant}-${environment}`;

  const importMetaEnv: Record<string, unknown> = {
    // Calls are not bridged, so WebRTC stats recording stays off (upstream enables it on sandbox).
    ALLOW_RTC_STATS_RECORDING: false,
    APP_NAME: "Matrix-Bridge",
    ARGON2_MIN_MEMORY_BYTES: 128 * 1024 * 1024,
    BUILD_ENVIRONMENT: environment,
    BUILD_FLAVOR: buildFlavor,
    BUILD_HASH: "HEADLESSBRIDGE",
    BUILD_MODE: mode,
    BUILD_PLATFORM: process.platform,
    BUILD_TARGET: "browser",
    BUILD_VARIANT: variant,
    BUILD_VERSION: "1.0.0",
    BUILD_VERSION_CODE: 0,
    DATABASE_PATH: ["data", "threema.sqlite"],
    DEBUG: mode !== "production",
    DEBUG_PACKET_CAPTURE_HISTORY_LENGTH: 100,
    DEPRECATED_KEY_STORAGE_PATH: ["data", "keystorage.pb3"],
    ELECTRON_SETTINGS_PATH: ["data", "electron-settings.json"],
    FILE_STORAGE_PATH: ["data", "files"],
    GIT_REVISION: "",
    KEY_STORAGE_PATH: ["data", "keystorage.bin"],
    LOG_PATH: {
      BACKEND_WORKER: ["data", "debug-bw.log"],
      MAIN_AND_APP: ["data", "debug-app.log"]
    },
    MAX_FILE_MESSAGE_BYTES: 100 * 1024 * 1024,
    MAX_FILE_MESSAGE_CAPTION_BYTES: 6000,
    MAX_TEXT_MESSAGE_BYTES: 6000,
    MEDIATOR_FRAME_MAX_BYTE_LENGTH: 65536,
    MEDIATOR_FRAME_MIN_BYTE_LENGTH: 4,
    MEDIATOR_RECONNECTION_DELAY_S: 5,
    MOBILE_APP_NAME: "Threema",
    ONPREM_CONFIG_TRUSTED_PUBLIC_KEYS: [],
    SAFE_STORAGE_PASSWORD_PATH: ["data", "keystorage.password.bin"],
    // Upstream's debug-only override of the directory-provided SFU token; never set by the bridge.
    SFU_TOKEN: undefined,
    SHORT_APP_NAME: "Threema",
    TLS_CERTIFICATE_PINS: [],
    UPDATE_SERVER_URL: "https://releases.threema.ch/",
    URLS: {},
    VERBOSE_LOGGING: {
      CALLS: false,
      DB: false
    },
    ...getEnvironmentUrls(environment)
  };

  return {
    aliases: [
      { find: "~/electron", replacement: path.join(desktopSrc, "electron") },
      { find: "~/common/dom/crypto/random", replacement: path.join(desktopSrc, "common", "node", "crypto", "random") },
      { find: "~/common", replacement: path.join(desktopSrc, "common") },
      { find: "~/app", replacement: path.join(desktopSrc, "app") },
      { find: "~/test", replacement: path.join(desktopSrc, "test") },
      { find: "~/worker", replacement: path.join(desktopSrc, "worker") },
      { find: "~/translations", replacement: path.join(desktopSrc, "translations") }
    ],
    importMetaEnv,
    define: createImportMetaEnvDefines(importMetaEnv)
  };
}

interface EnvironmentUrls {
  readonly BLOB_SERVER_URL: string;
  readonly CHAT_SERVER_KEY: readonly number[];
  readonly DIRECTORY_SERVER_URL: string;
  readonly MEDIATOR_SERVER_URL: string;
  readonly RENDEZVOUS_SERVER_URL: string;
  readonly SAFE_SERVER_URL: string;
  /** Legacy Work API (`ds-apip-work`); upstream marks it deprecated in favour of `WORK_SERVER_URL`. */
  readonly WORK_SERVER_LEGACY_URL: string;
  readonly WORK_SERVER_URL: string;
}

function getEnvironmentUrls(environment: string): EnvironmentUrls {
  if (environment === "live") {
    return {
      BLOB_SERVER_URL: "https://blob-mirror-{deviceGroupIdPrefix4}.threema.ch/{deviceGroupIdPrefix8}/",
      CHAT_SERVER_KEY: [
        0x45, 0x0b, 0x97, 0x57, 0x35, 0x27, 0x9f, 0xde, 0xcb, 0x33, 0x13, 0x64, 0x8f, 0x5f, 0xc6, 0xee, 0x9f, 0xf4,
        0x36, 0x0e, 0xa9, 0x2a, 0x8c, 0x17, 0x51, 0xc6, 0x61, 0xe4, 0xc0, 0xd8, 0xc9, 0x09
      ],
      DIRECTORY_SERVER_URL: "https://ds-apip.threema.ch/",
      MEDIATOR_SERVER_URL: "wss://mediator-{deviceGroupIdPrefix4}.threema.ch/{deviceGroupIdPrefix8}/",
      RENDEZVOUS_SERVER_URL: "wss://rendezvous-{rendezvousPathPrefix4}.threema.ch/{rendezvousPathPrefix8}/",
      SAFE_SERVER_URL: "https://safe-{backupIdPrefix8}.threema.ch/",
      WORK_SERVER_LEGACY_URL: "https://ds-apip-work.threema.ch/",
      WORK_SERVER_URL: "https://work.threema.ch/"
    };
  }

  // Sandbox / test environment (default). Mirrors upstream `apps/desktop/config/vite.config.ts`.
  return {
    BLOB_SERVER_URL: "https://blob-mirror-{deviceGroupIdPrefix4}.test.threema.ch/{deviceGroupIdPrefix8}/",
    CHAT_SERVER_KEY: [
      0x5a, 0x98, 0xf2, 0x3d, 0xe6, 0x56, 0x05, 0xd0, 0x50, 0xdc, 0x00, 0x64, 0xbe, 0x07, 0xdd, 0xdd, 0x81, 0x1d, 0xa1,
      0x16, 0xa5, 0x43, 0xce, 0x43, 0xaa, 0x26, 0x87, 0xd1, 0x9f, 0x20, 0xaf, 0x3c
    ],
    DIRECTORY_SERVER_URL: "https://ds-apip.test.threema.ch/",
    MEDIATOR_SERVER_URL: "wss://mediator-{deviceGroupIdPrefix4}.test.threema.ch/{deviceGroupIdPrefix8}/",
    RENDEZVOUS_SERVER_URL: "wss://rendezvous-{rendezvousPathPrefix4}.test.threema.ch/{rendezvousPathPrefix8}/",
    // Threema Safe has no sandboxed version (same as upstream's sandbox build config).
    SAFE_SERVER_URL: "https://safe-{backupIdPrefix8}.threema.ch/",
    WORK_SERVER_LEGACY_URL: "https://ds-apip-work.test.threema.ch/",
    WORK_SERVER_URL: "https://work.test.threema.ch/"
  };
}

export function extractImportMetaEnvKeys(source: string): readonly string[] {
  const keys = new Set<string>();
  const pattern = /import\.meta\.env\.([A-Z0-9_]+)/g;
  let match: RegExpExecArray | null;
  const sourceWithoutComments = stripJavaScriptCommentsAndStrings(source);

  while ((match = pattern.exec(sourceWithoutComments)) !== null) {
    const key = match[1];
    if (key !== undefined) {
      keys.add(key);
    }
  }

  return Array.from(keys).sort();
}

function createImportMetaEnvDefines(
  importMetaEnv: Readonly<Record<string, unknown>>
): Readonly<Record<string, string>> {
  return Object.fromEntries([
    ["import.meta.env", JSON.stringify(importMetaEnv)],
    ["import.meta.glob", "__headlessImportMetaGlob"],
    ...Object.entries(importMetaEnv).flatMap(([key, value]) => createDefineEntries(`import.meta.env.${key}`, value))
  ]);
}

function createDefineEntries(pathPrefix: string, value: unknown): readonly [string, string][] {
  // `JSON.stringify(undefined)` yields no string; esbuild needs the literal `undefined`.
  const entries: [string, string][] = [[pathPrefix, value === undefined ? "undefined" : JSON.stringify(value)]];
  if (!isPlainRecord(value)) {
    return entries;
  }

  for (const [key, nestedValue] of Object.entries(value)) {
    entries.push(...createDefineEntries(`${pathPrefix}.${key}`, nestedValue));
  }

  return entries;
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripJavaScriptCommentsAndStrings(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1")
    .replace(/(["'`])(?:\\[\s\S]|(?!\1)[^\\])*\1/g, "");
}
