import { Writable } from "node:stream";
import { Logger as LibraryLogger } from "matrix-appservice-bridge";
import type { Logger } from "pino";

export interface LibraryLogOptions {
  readonly logger: Pick<Logger, "warn" | "error">;
  /** Tokens, in case an error of the library contains one. */
  readonly secrets: readonly (string | null | undefined)[];
  /** False as long as the bridge has no connection to the homeserver after the start. */
  readonly isHomeserverReachable: () => boolean;
}

/**
 * Sends warnings and errors of the Matrix library to the log of the bridge. Only with its logger configured, the library
 * leaves out expected answers such as M_USER_IN_USE and "Event not found.".
 */
export function forwardLibraryLog({ logger, secrets, isHomeserverReachable }: LibraryLogOptions): void {
  const known = secrets.filter((secret): secret is string => Boolean(secret));
  const stream = new Writable({
    decodeStrings: false,
    write: (line: string, _encoding, done) => {
      done();
      const entry = JSON.parse(line) as {
        level: string;
        module: string;
        message: string;
        error?: string;
        args?: unknown[];
      };
      if (entry.level !== "WARN" && entry.level !== "ERROR") return;
      // The stack only shows the inside of the library.
      let text = [
        entry.message,
        ...(entry.error === undefined ? [] : [entry.error]),
        ...(entry.args ?? []).map((arg) => JSON.stringify(arg))
      ]
        .join(" ")
        .replaceAll(/\n\s+at .*/g, "");
      // Without a Matrix error code there was no answer, and whenHomeserverReachable reports that once.
      if (!isHomeserverReachable() && !text.includes("errcode")) return;
      for (const secret of known) text = text.replaceAll(secret, "<redacted>");
      logger[entry.level === "WARN" ? "warn" : "error"]({ module: entry.module }, text);
    }
  });
  LibraryLogger.root.configureLogging({ json: true }, stream);
}
