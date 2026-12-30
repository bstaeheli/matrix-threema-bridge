import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import { responseOf } from "../matrix/homeserverErrors.js";

export interface HomeserverCheckOptions {
  /** `homeserver.address` of the config. */
  readonly address: string;
  readonly inContainer: boolean;
  readonly logger: Pick<Logger, "error" | "info">;
  /** Startup work that needs the homeserver. It must not reject. */
  readonly run: () => Promise<void>;
  readonly timeoutMs?: number;
  readonly retryMs?: number;
}

/**
 * Runs startup work that needs the homeserver. If there is no connection, that is reported in one readable
 * message instead of a stack for each request, the startup goes on, and the work is done later.
 */
export async function whenHomeserverReachable(options: HomeserverCheckOptions): Promise<void> {
  const { inContainer, logger, run, timeoutMs = 10_000, retryMs = 10_000 } = options;
  const url = new URL(options.address);
  url.username = url.password = "";
  const reason = await connectionProblem(url, timeoutMs);
  if (reason === undefined) {
    await run();
    return;
  }

  const hint =
    inContainer && /^(localhost|127\..*|\[::1\])$/.test(url.hostname)
      ? ` Inside a container, ${url.hostname} normally is the container itself, not the host it runs on:` +
        ' see docs/DEPLOYMENT.md, "Step 3: Networking".'
      : " Check homeserver.address in the config, and that the homeserver is running.";
  const address = url.href.replace(/\/$/, "");
  logger.error(`Cannot connect to the homeserver at ${address}: ${reason}. The bridge keeps trying.${hint}`);

  void (async () => {
    do {
      await delay(retryMs, undefined, { ref: false });
    } while ((await connectionProblem(url, timeoutMs)) !== undefined);
    logger.info("The homeserver is reachable now");
    await run();
  })();
}

/** Why there is no answer from the homeserver. Undefined if there is one, unless a proxy gives it instead. */
async function connectionProblem(url: URL, timeoutMs: number): Promise<string | undefined> {
  try {
    const response = await fetch(`${url.href.replace(/\/$/, "")}/_matrix/client/versions`, {
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs)
    });
    const { status } = response;
    if (status < 400) {
      await response.body?.cancel();
      return undefined;
    }
    // A proxy can answer anything while the homeserver is away, for example Traefik 404. Only Matrix has error codes.
    const { errcode } = responseOf(await response.json().catch(() => undefined));
    return errcode === undefined ? `HTTP ${status}, probably from a proxy in front of it` : undefined;
  } catch (error) {
    if ((error as Error).name === "TimeoutError") return "no answer in time";
    const code = ((error as Error).cause as NodeJS.ErrnoException | undefined)?.code;
    // Not a problem of the connection: go on, so that the request that needs it reports it.
    if (code === undefined) return undefined;
    return `${describeCode(code)} (${code})`;
  }
}

export function describeCode(code: string): string {
  if (code === "ECONNREFUSED") return "connection refused";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "host name not found";
  if (/TIMEDOUT|TIMEOUT/.test(code)) return "no answer in time";
  if (/SSL|TLS|CERT|EPROTO|UNABLE_TO/.test(code)) return "TLS error";
  return "connection failed";
}
