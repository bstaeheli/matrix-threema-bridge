import { readFile } from "node:fs/promises";
import { AppServiceRegistration } from "matrix-appservice-bridge";
import YAML from "yaml";
import { parseYaml } from "../config.js";

export interface MatrixAppServiceRegistrationOptions {
  readonly id: string;
  readonly homeserverToken: string;
  readonly appserviceToken: string;
  readonly senderLocalpart: string;
  readonly homeserverDomain: string;
  readonly url: string;
  readonly ghostUserLocalpartPrefix?: string;
  readonly rateLimited?: boolean;
  /**
   * Request ephemeral event delivery (read receipts/typing/presence). Emitted as both the stable
   * `receive_ephemeral` key and the unstable MSC2409 `de.sorunome.msc2409.push_ephemeral` key (for
   * older homeservers). Needed to bridge Matrix read receipts to Threema. Defaults to enabled
   * (read receipts are opt-out).
   */
  readonly pushEphemeral?: boolean;
}

export interface MatrixAppServiceRegistration {
  readonly id: string;
  readonly hs_token: string;
  readonly as_token: string;
  readonly url: string;
  readonly sender_localpart: string;
  readonly rate_limited: boolean;
  readonly receive_ephemeral: boolean;
  readonly "de.sorunome.msc2409.push_ephemeral": boolean;
  readonly namespaces: {
    readonly users: readonly [
      { readonly regex: string; readonly exclusive: true },
      { readonly regex: string; readonly exclusive: false }
    ];
    readonly aliases: readonly [];
    readonly rooms: readonly [];
  };
}

export function createMatrixAppServiceRegistration(
  options: MatrixAppServiceRegistrationOptions
): MatrixAppServiceRegistration {
  const ghostPrefix = options.ghostUserLocalpartPrefix ?? "threema_";
  const pushEphemeral = options.pushEphemeral ?? true;
  const domain = escapeRegex(options.homeserverDomain);
  return {
    id: options.id,
    hs_token: options.homeserverToken,
    as_token: options.appserviceToken,
    url: options.url,
    sender_localpart: options.senderLocalpart,
    rate_limited: options.rateLimited ?? false,
    receive_ephemeral: pushEphemeral,
    "de.sorunome.msc2409.push_ephemeral": pushEphemeral,
    namespaces: {
      // Ghost users are exclusively owned by the bridge.
      // Bot user is included (non-exclusive) so Synapse forwards events from
      // management rooms that contain only the bot and real Matrix users.
      // Both patterns are anchored to the homeserver domain and end ($) so the
      // bridge only claims MXIDs on its own homeserver (SEC-04).
      users: [
        { regex: `@${escapeRegex(ghostPrefix)}.*:${domain}$`, exclusive: true },
        { regex: `@${escapeRegex(options.senderLocalpart)}:${domain}$`, exclusive: false }
      ],
      aliases: [],
      rooms: []
    }
  };
}

export function createMatrixAppServiceRegistrationYaml(options: MatrixAppServiceRegistrationOptions): string {
  return YAML.stringify(createMatrixAppServiceRegistration(options));
}

export async function loadRegistration(registrationPath: string): Promise<AppServiceRegistration> {
  const content = parseYaml(await readFile(registrationPath, "utf8"), `registration file ${registrationPath}`);
  if (typeof content !== "object" || content === null) {
    throw new Error(`The registration file ${registrationPath} is empty or damaged.`);
  }
  return AppServiceRegistration.fromObject(content as Parameters<typeof AppServiceRegistration.fromObject>[0]);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
