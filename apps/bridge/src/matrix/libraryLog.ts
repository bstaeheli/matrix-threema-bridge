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

const MAX_LENGTH = 300;

/** The library writes whole error objects. Their first line says what happened, unless they are made of several. */
function toShortLine(text: string): string {
  const [first = ""] = text.split("\n");
  const cause = first.includes("AggregateError") ? /\n\s+(?:\w*Error: )?(\w+ E[A-Z_]+ .*)/.exec(text)?.[1] : undefined;
  const line = /Error\b/.test(first) ? [first.trimEnd(), cause].join(" ").trim() : text.replaceAll(/\s*\n\s*/g, " ");
  return line.length > MAX_LENGTH ? `${line.slice(0, MAX_LENGTH)}…` : line;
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
      // The user of a contact often exists already. The filter of the library misses this, as it is only text.
      if (text === "Error registering user: User ID is in use") return;
      // The object of an answer that is not from Matrix. Its status is not in it, and its text is in the line before.
      if (text.startsWith("BodyReadable {")) return;
      for (const secret of known) text = text.replaceAll(secret, "<redacted>");
      text = toShortLine(text);
      logger[entry.level === "WARN" ? "warn" : "error"]({ module: entry.module }, text);
    }
  });
  LibraryLogger.root.configureLogging({ json: true }, stream);
}
