import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { AppServiceRegistration } from "matrix-appservice-bridge";
import type { Logger } from "pino";
import { ghostUserIdForConversation } from "../storage/remote-users.js";

export interface RegistrationCheckOptions {
  /** `homeserver.address` of the config. */
  readonly homeserverUrl: string;
  readonly homeserverDomain: string;
  /** The content of registration.yaml. The homeserver should have a copy of it. */
  readonly registration: AppServiceRegistration;
  readonly botUserId: string;
  readonly logger: Pick<Logger, "error" | "debug">;
  /** Pause before the second ping, because the homeserver may just be starting. */
  readonly retryMs?: number;
}

interface Answer {
  readonly status: number;
  readonly body: Readonly<Record<string, unknown>>;
}

const REGISTER_AGAIN = "restart it, then restart the bridge (docs/DEPLOYMENT.md, Step 5).";

/**
 * Tells in one line if the registration does not fit. That only explains the errors that follow, so the start goes on.
 * Returns false only if the homeserver does not know the token: then every other request fails for the same reason.
 */
export async function isTokenAccepted(options: RegistrationCheckOptions): Promise<boolean> {
  const { registration, homeserverDomain, botUserId, logger } = options;
  const senderUserId = `@${registration.getSenderLocalpart()}:${homeserverDomain}`;
  const ghostUserId = ghostUserIdForConversation("contact-ECHOECHO", homeserverDomain) ?? "";
  const mayUse = (userId: string): boolean => userId === senderUserId || registration.isUserMatch(userId, false);
  if (!mayUse(botUserId) || !mayUse(ghostUserId)) {
    logger.error(
      "registration.yaml does not fit homeserver.domain or appservice.sender_localpart in the config. Delete it, " +
        `restart the bridge, register the new file with the homeserver and ${REGISTER_AGAIN}`
    );
    return true;
  }

  const answer = await request(options, "GET", "/_matrix/client/v3/account/whoami");
  const { errcode, user_id: userId } = answer?.body ?? {};
  if (errcode === "M_UNKNOWN_TOKEN") {
    logger.error(
      `The homeserver does not accept the bridge's as_token. Register the current registration.yaml with it and ${REGISTER_AGAIN}`
    );
    return false;
  }
  // Not for M_FORBIDDEN: Conduit answers that until the bot is registered, which happens after this check.
  if (answer?.status === 200 && typeof userId === "string" && userId !== senderUserId) {
    logger.error(
      `The homeserver has another bot user (${userId}) for the bridge than registration.yaml (${senderUserId}). ` +
        `Register the current registration.yaml with it and ${REGISTER_AGAIN}`
    );
  }
  return true;
}

/** Asks the homeserver to call the bridge, and tells in one line if that does not work. It must not reject. */
export async function checkBridgeReachable(options: RegistrationCheckOptions): Promise<void> {
  let problem = await pingProblem(options);
  if (problem === undefined) return;
  await delay(options.retryMs ?? 10_000, undefined, { ref: false });
  problem = await pingProblem(options);
  if (problem === undefined) return;
  options.logger.error(
    `The homeserver cannot reach the bridge at ${withoutCredentials(options.registration.getAppServiceUrl() ?? "")} ` +
      `(appservice.address): ${problem}. The bot cannot answer until this is fixed. ` +
      "See docs/DEPLOYMENT.md, Step 3 and Step 5."
  );
}

/** Undefined if the ping worked, and also if the homeserver does not support it. */
async function pingProblem(options: RegistrationCheckOptions): Promise<string | undefined> {
  const id = encodeURIComponent(options.registration.getId() ?? "");
  const answer = await request(options, "POST", `/_matrix/client/v1/appservice/${id}/ping`, {
    transaction_id: randomUUID()
  });
  if (answer === undefined || answer.status === 200) return undefined;
  const { errcode, error, status } = answer.body;
  switch (errcode) {
    case "M_BAD_STATUS":
      return status === 401 || status === 403
        ? "it uses another hs_token than the bridge"
        : `something else answers there (HTTP ${Number(status)})`;
    case "M_CONNECTION_TIMEOUT":
      return "no answer in time";
    case "M_CONNECTION_FAILED":
      // From Synapse after the bridge has answered, if it is just sending waiting messages again.
      if (String(error).startsWith("AlreadyCalled:")) return undefined;
      return connectionReason(String(error));
    case "M_URL_NOT_SET":
      return "its copy of registration.yaml has no url";
    default:
      options.logger.debug({ status: answer.status, errcode }, "The homeserver does not support the appservice ping");
      return undefined;
  }
}

/** The text depends on the homeserver, so it does not go to the log as it is. */
function connectionReason(error: string): string {
  if (/refused/i.test(error)) return "connection refused";
  if (/dns|lookup|resolve/i.test(error)) return "host name not found";
  return "connection failed";
}

function withoutCredentials(address: string): string {
  return address.replace(/\/\/[^/@]*@/, "//");
}

/** Not with the client of the library, which logs every refusal itself. Undefined if there is no Matrix answer. */
async function request(
  { homeserverUrl, registration }: RegistrationCheckOptions,
  method: string,
  path: string,
  body?: object
): Promise<Answer | undefined> {
  try {
    const response = await fetch(`${homeserverUrl.replace(/\/$/, "")}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${registration.getAppServiceToken()}`,
        ...(body !== undefined && { "content-type": "application/json" })
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      redirect: "manual",
      signal: AbortSignal.timeout(90_000)
    });
    return { status: response.status, body: ((await response.json()) ?? {}) as Answer["body"] };
  } catch {
    return undefined;
  }
}
