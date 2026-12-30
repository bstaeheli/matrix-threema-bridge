import { describeCode } from "./homeserverCheck.js";

/** The bridge cannot start. The message is complete: it names the setting and the next step, and has no secrets. */
export class StartupError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "StartupError";
  }
}

/**
 * For an error while connecting, before the first query. The error itself must not reach the log: it can contain the
 * whole database URL, or a part of the password that was taken for the host name.
 */
export function databaseConnectionError(error: unknown): StartupError {
  const { code, message } = error as NodeJS.ErrnoException;
  return new StartupError(
    `Cannot connect to the database (database.uri): ${databaseProblem(code, message)}. Check database.uri in the ` +
      "config (or BRIDGE_DB_URI), and that the database is running. Special characters in the password must be URL-encoded."
  );
}

function databaseProblem(code: string | undefined, message: string): string {
  if (code === "ERR_INVALID_URL" || message === "URI malformed") return "it is not a valid URL";
  if (code === "28P01" || code === "28000") return `the user name or the password is wrong (${code})`;
  if (code === "3D000") return "this database does not exist (3D000)";
  if (code !== undefined && /^E[A-Z_]+$/.test(code)) return `${describeCode(code)} (${code})`;
  if (code === undefined) return message;
  // The text of the server can contain the name of the user or the database.
  const known: Record<string, string> = {
    "57P03": "it is still starting or shutting down",
    "53300": "it has too many connections",
    "42501": "the user has no permission for this database"
  };
  return `${known[code] ?? "it refused the connection"} (${code})`;
}

/** Undefined if the error is not about the port of the bridge. */
export function listenError(
  error: unknown,
  { hostname, port }: { readonly hostname: string; readonly port: number }
): StartupError | undefined {
  const { code, syscall } = error as NodeJS.ErrnoException;
  if (code === "EADDRINUSE") {
    return new StartupError(
      `Port ${port} (appservice.port) is already in use, for example by a second bridge. Stop the other program, ` +
        "or use another port for appservice.port and appservice.address (docs/DEPLOYMENT.md, Step 5)."
    );
  }
  if (code === undefined || !(syscall === "listen" || syscall === "getaddrinfo")) return undefined;
  const hint = code === "EACCES" ? " Use a port above 1023." : "";
  return new StartupError(
    `Cannot listen on ${hostname}:${port} (appservice.hostname, appservice.port): ${code}.${hint}`
  );
}
