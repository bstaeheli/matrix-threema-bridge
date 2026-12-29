import { readFile } from "node:fs/promises";
import { parse, YAMLParseError } from "yaml";
import { z } from "zod";

const urlString = z.url();

// setTimeout clamps delays above 2^31-1 ms to 1 ms, so cap the seconds value accordingly.
const MAX_WORKER_STARTUP_TIMEOUT_SECONDS = 2147483;
export const DEFAULT_WORKER_STARTUP_TIMEOUT_SECONDS = 300;
const WORKER_STARTUP_TIMEOUT_ENV = "BRIDGE_WORKER_STARTUP_TIMEOUT_SECONDS";

/** Token values of the example configs. They are public, so they must never reach a registration. */
const PLACEHOLDER_TOKENS: readonly string[] = ["GENERATE_ME", "REPLACE_WITH_RANDOM_TOKEN"];

function appserviceToken(field: "as_token" | "hs_token") {
  return z
    .string()
    .min(1)
    .refine((token) => !PLACEHOLDER_TOKENS.includes(token), {
      error: `appservice.${field} still has the placeholder of the example config. Generate a token with: openssl rand -hex 32`
    });
}

const configSchema = z.object({
  homeserver: z.object({
    domain: z.string().min(1),
    address: urlString
  }),
  appservice: z.object({
    address: urlString,
    hostname: z.string().min(1),
    port: z.number().int().positive(),
    registration: z.string().min(1),
    as_token: appserviceToken("as_token"),
    hs_token: appserviceToken("hs_token"),
    sender_localpart: z.string().min(1).default("threemabot"),
    id: z.string().min(1).default("matrix-threema-bridge"),
    // Bot profile shown in the management room. Both optional: when omitted the
    // bridge applies built-in defaults (display name "Threema Bridge Bot" +
    // Threema icon), so a fresh or existing install gets a recognisable bot
    // with no operator action. Set bot_avatar to an mxc:// URL to override the
    // bundled icon with your own already-uploaded image.
    bot_displayname: z.string().min(1).optional(),
    bot_avatar: z.string().min(1).optional()
  }),
  database: z.object({
    type: z.enum(["postgres", "sqlite"]),
    uri: z.string().min(1)
  }),
  bridge: z.object({
    username_template: z.string().min(1),
    displayname_template: z.string().min(1),
    command_prefix: z.string().min(1),
    allowed_users: z.array(z.string().min(1)).optional(),
    management_room_text: z.object({
      welcome: z.string().min(1),
      // Display name for the bridge-provisioned management room (#43). Defaults to a sensible label
      // so existing configs without this key keep working.
      name: z.string().min(1).default("Threema Bridge")
    }),
    // Feature toggles. Reactions are on by default. Read receipts ("Lesebestätigung") are also on
    // by default (opt-out): Threema's own read-receipt privacy policy still gates what the contact
    // sees, so on-by-default stays privacy-safe. Toggling read receipts requires regenerating the
    // AppService registration (it enables ephemeral m.receipt delivery) and restarting Synapse.
    features: z
      .object({
        reactions: z.boolean().default(true),
        read_receipts: z.boolean().default(true)
      })
      .default({ reactions: true, read_receipts: true })
  }),
  threema: z.object({
    environment: z.enum(["sandbox", "live"]),
    // SPKI certificate pinning for Threema servers (ARC-06). On by default; set false only as a
    // kill-switch if Threema rotates to a certificate whose public key is not yet pinned.
    tls_pinning: z.boolean().default(true),
    // How long a per-login worker may take to load its Threema profile and report ready before
    // the parent kills it and the reconnect supervisor retries. The first start after an
    // upstream Threema Desktop upgrade runs profile database migrations (plus a VACUUM), which
    // can take minutes on large profiles. Env override: BRIDGE_WORKER_STARTUP_TIMEOUT_SECONDS.
    worker_startup_timeout_seconds: z
      .number()
      .int()
      .positive()
      .max(MAX_WORKER_STARTUP_TIMEOUT_SECONDS)
      .default(DEFAULT_WORKER_STARTUP_TIMEOUT_SECONDS)
  }),
  // Personal Matrix space per Threema login (#27). When enabled (default), the bridge creates a
  // space per login on first portal creation and files every portal room under it. name_template
  // supports the {{identity}} placeholder, replaced with the login's own 8-char Threema ID (or
  // dropped to a bare "Threema" when the ID is not yet known).
  spaces: z
    .object({
      enabled: z.boolean().default(true),
      name_template: z.string().min(1).default("Threema ({{identity}})")
    })
    .default({ enabled: true, name_template: "Threema ({{identity}})" }),
  // Appservice double puppeting (#26): opt-in. as_token is the token of a dedicated
  // double-puppet homeserver appservice (e.g. matrix-appservice-double-puppet), which lets the
  // bridge act as its owners. On any failure the bridge falls back to single-puppet behavior.
  double_puppet: z
    .object({
      enabled: z.boolean().default(false),
      as_token: z.string().min(1).optional()
    })
    .refine((value) => !value.enabled || value.as_token !== undefined, {
      error: "double_puppet.enabled requires double_puppet.as_token"
    })
    .default({ enabled: false }),
  profiles_dir: z.string().min(1),
  logging: z.object({
    level: z.string().min(1),
    format: z.enum(["json"])
  })
});

export type BridgeConfig = z.infer<typeof configSchema>;

/** The errors and warnings of the parser quote the file, which contains tokens and passwords. */
export function parseYaml(content: string, file = "config file"): unknown {
  try {
    return parse(content, { logLevel: "error" });
  } catch (error) {
    const start = error instanceof YAMLParseError ? error.linePos?.[0] : undefined;
    const position = start === undefined ? "" : ` (line ${start.line}, column ${start.col})`;
    // eslint-disable-next-line preserve-caught-error -- the cause would be logged with the quote
    throw new Error(`The ${file} is not valid YAML${position}.`);
  }
}

/** Paths of the keys in the config file that the schema does not know, for example because they are misspelled. */
function unknownKeys(raw: object, known: object, path = ""): string[] {
  return Object.entries(raw).flatMap(([key, value]: [string, unknown]) => {
    if (!Object.hasOwn(known, key)) return [`${path}${key}`];
    const knownValue = (known as Record<string, unknown>)[key];
    return isObject(value) && isObject(knownValue) ? unknownKeys(value, knownValue, `${path}${key}.`) : [];
  });
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function loadConfig(
  configPath: string,
  onUnknownKeys: (paths: readonly string[]) => void = () => {}
): Promise<BridgeConfig> {
  const rawConfig = await readFile(configPath, "utf8");
  const parsedConfig = parseYaml(rawConfig);

  const config = configSchema.parse(parsedConfig);
  const unknown = unknownKeys(parsedConfig as object, config);
  if (unknown.length > 0) onUnknownKeys(unknown);

  // Allow env vars to override specific config values (useful for Docker deployments).
  if (process.env.BRIDGE_DB_URI) {
    config.database.uri = process.env.BRIDGE_DB_URI;
  }
  const workerStartupTimeout = process.env[WORKER_STARTUP_TIMEOUT_ENV];
  if (workerStartupTimeout !== undefined && workerStartupTimeout.trim() !== "") {
    const seconds = Number(workerStartupTimeout);
    if (!Number.isInteger(seconds) || seconds <= 0 || seconds > MAX_WORKER_STARTUP_TIMEOUT_SECONDS) {
      throw new Error(
        `${WORKER_STARTUP_TIMEOUT_ENV} must be a positive integer (seconds) of at most ${MAX_WORKER_STARTUP_TIMEOUT_SECONDS}.`
      );
    }
    config.threema.worker_startup_timeout_seconds = seconds;
  }

  return config;
}

/**
 * Creates a matcher function based on the allowed_users patterns from config.
 * Supports simple glob patterns: `*` matches any characters within a segment.
 * Fail-closed: if no patterns are provided (missing or empty list), no user is
 * allowed. An open bridge must opt in explicitly with a wildcard such as
 * `@*:your.domain`.
 */
export function createAllowedUserMatcher(patterns: readonly string[] | undefined): (matrixUserId: string) => boolean {
  if (patterns === undefined || patterns.length === 0) {
    return () => false;
  }

  const regexes = patterns.map((pattern) => {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`);
  });

  return (matrixUserId: string) => regexes.some((regex) => regex.test(matrixUserId));
}
