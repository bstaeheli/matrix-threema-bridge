import type { Logger } from "pino";

export type HeadlessLoadingState = Readonly<Record<string, unknown>> & {
  readonly state: string;
};

export interface HeadlessSystemInfo {
  readonly os: "linux" | "macos" | "windows" | "other";
  readonly arch: string;
  readonly locale: string;
  readonly isSafeStorageAvailable: boolean;
}

export interface HeadlessLogger {
  readonly prefix: readonly [tag: string, style?: string] | undefined;
  readonly trace: (...data: readonly unknown[]) => void;
  readonly debug: (...data: readonly unknown[]) => void;
  readonly info: (...data: readonly unknown[]) => void;
  readonly warn: (...data: readonly unknown[]) => void;
  readonly error: (...data: readonly unknown[]) => void;
  readonly assert: (condition: boolean, ...data: readonly unknown[]) => asserts condition;
}

export class HeadlessBackendUnsupportedOperationError extends Error {
  public constructor(operation: string, reason: string) {
    super(`${operation} is not available in the headless Threema backend host yet: ${reason}`);
    this.name = "HeadlessBackendUnsupportedOperationError";
  }
}

export function createHeadlessSystemInfo(
  options: {
    readonly arch?: string;
    readonly locale?: string;
    readonly platform?: NodeJS.Platform;
  } = {}
): HeadlessSystemInfo {
  return {
    os: mapNodePlatformToThreemaOs(options.platform ?? process.platform),
    arch: options.arch ?? process.arch,
    locale: options.locale ?? Intl.DateTimeFormat().resolvedOptions().locale,
    isSafeStorageAvailable: false
  };
}

export function createExplicitFailureProxy<T extends object>(serviceName: string): T {
  return new Proxy(Object.create(null) as T, {
    get(_target, property) {
      if (property === "then") {
        return undefined;
      }

      if (typeof property === "symbol") {
        return undefined;
      }

      return () => {
        throw new HeadlessBackendUnsupportedOperationError(
          `${serviceName}.${property}`,
          "this frontend service is outside the current headless text-message MVP surface"
        );
      };
    }
  });
}

export class HeadlessLoggerFactory {
  readonly #sink: Logger | undefined;

  /**
   * @param logger Optional Pino logger. When provided, backend log lines are routed through a
   *   `logger.child({ component: "threema-backend" })` sink (trace/debug → debug, info → info,
   *   warn → warn, error → error). When omitted, the factory falls back to `console.*` (unchanged
   *   behavior for tests and standalone usage).
   */
  public constructor(logger?: Logger) {
    this.#sink = logger?.child({ component: "threema-backend" });
  }

  public logger(tag: string, style?: string): HeadlessLogger {
    const prefix = style === undefined ? ([tag] as const) : ([tag, style] as const);
    const format = (data: readonly unknown[]): readonly unknown[] => [tag, ...data];
    const sink = this.#sink;

    const emit =
      sink === undefined
        ? {
            trace: (...data: readonly unknown[]): void => console.trace(...format(data)),
            debug: (...data: readonly unknown[]): void => console.debug(...format(data)),
            info: (...data: readonly unknown[]): void => console.info(...format(data)),
            warn: (...data: readonly unknown[]): void => console.warn(...format(data)),
            error: (...data: readonly unknown[]): void => console.error(...format(data))
          }
        : {
            trace: (...data: readonly unknown[]): void => sink.debug({ args: format(data) }, tag),
            debug: (...data: readonly unknown[]): void => sink.debug({ args: format(data) }, tag),
            info: (...data: readonly unknown[]): void => sink.info({ args: format(data) }, tag),
            warn: (...data: readonly unknown[]): void => sink.warn({ args: format(data) }, tag),
            error: (...data: readonly unknown[]): void => sink.error({ args: format(data) }, tag)
          };

    return {
      prefix,
      trace: (...data) => emit.trace(...data),
      debug: (...data) => emit.debug(...data),
      info: (...data) => emit.info(...data),
      warn: (...data) => emit.warn(...data),
      error: (...data) => emit.error(...data),
      assert: (condition, ...data): asserts condition => {
        if (!condition) {
          throw new Error(`Assertion failed: ${format(data).join(" ")}`);
        }
      }
    };
  }
}

export class HeadlessLoadingStateTracker {
  readonly #history: HeadlessLoadingState[] = [];
  #currentState: HeadlessLoadingState = { state: "created" };

  public get currentState(): HeadlessLoadingState {
    return this.#currentState;
  }

  public get history(): readonly HeadlessLoadingState[] {
    return this.#history;
  }

  public updateState(state: HeadlessLoadingState): Promise<void> {
    this.#currentState = state;
    this.#history.push(state);
    return Promise.resolve();
  }
}

export class HeadlessCertificatePinRecoveryHandle {
  public recoverCertificatePins(): Promise<{ readonly isRemoteSecretActive: boolean }> {
    return Promise.reject(
      new HeadlessBackendUnsupportedOperationError(
        "Certificate pin recovery",
        "recovering pins needs a user-mediated credential flow and must not be silently no-op'd"
      )
    );
  }
}

function mapNodePlatformToThreemaOs(platform: NodeJS.Platform): HeadlessSystemInfo["os"] {
  switch (platform) {
    case "linux":
      return "linux";
    case "darwin":
      return "macos";
    case "win32":
      return "windows";
    default:
      return "other";
  }
}
