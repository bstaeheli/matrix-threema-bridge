import { toError } from "../userMessage.js";

/** Errors of the Matrix libraries have a status and a Matrix error code if there was an answer. */
export function responseOf(err: unknown): { readonly status?: number; readonly errcode?: string } {
  const { statusCode, httpStatus, errcode } = (err ?? {}) as Record<string, unknown>;
  const status = statusCode ?? httpStatus;
  return {
    ...(typeof status === "number" && { status }),
    ...(typeof errcode === "string" && { errcode })
  };
}

/**
 * The homeserver refused this very request. Other 4xx do not say that: 401 and 429 concern the bridge, and
 * without a Matrix error code a proxy answered, for example with 404 while the homeserver restarts. Only
 * 413 is about the request there too.
 */
export function wasRefused(err: unknown): boolean {
  const { status = 0, errcode } = responseOf(err);
  if (status === 413) return true;
  return errcode !== undefined && status >= 400 && status < 500 && status !== 401 && status !== 429;
}

/** For the log. If only the connection failed, the stack of the Matrix library says nothing more. */
export function describeError(err: unknown): { readonly err: unknown } | { readonly reason: string } {
  const { code, name, message, errors } = (err ?? {}) as Partial<NodeJS.ErrnoException & AggregateError>;
  const { status = 0 } = responseOf(err);
  if (typeof code === "string" && /^(E[A-Z]+|EAI_AGAIN|UND_ERR_\w+)$/.test(code)) {
    // The address tells the homeserver from the database. If a name has several, only the parts have a message.
    const text = message || (errors?.[0] as Error | undefined)?.message || code;
    return { reason: text.includes(code) ? text : `${code}: ${text}` };
  }
  if (name === "HomeserverUnavailableError" && message !== undefined) return { reason: message };
  if (status >= 500 || !(err instanceof Error)) return { reason: toError(err).message };
  return { err };
}

/** The message itself is the problem: it cannot be read from Threema or from Matrix. */
export class MessageNotReadableError extends Error {}

/** Another try would only have a chance after a change. The message never contains the token or the answer. */
export class HomeserverRefusedError extends Error {
  public constructor(
    public readonly statusCode: number,
    public readonly errcode: string | undefined
  ) {
    super(`The homeserver refused the request: status ${statusCode} ${errcode ?? ""}`.trim());
    this.name = "HomeserverRefusedError";
  }
}

/** Worth another try later. The message never contains the token or the answer. */
export class HomeserverUnavailableError extends Error {
  public constructor(
    reason: string,
    public readonly retryAfterMs?: number,
    public readonly statusCode?: number
  ) {
    super(`The homeserver did not carry out the request: ${reason}`);
    this.name = "HomeserverUnavailableError";
  }
}
