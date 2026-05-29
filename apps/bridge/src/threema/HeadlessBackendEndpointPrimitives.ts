import {
  createExplicitFailureProxy,
  createHeadlessSystemInfo,
  type HeadlessSystemInfo
} from "./HeadlessBackendPrimitives.js";

export type HeadlessEndpointEventListener = (event: { readonly data: unknown }) => void;

export interface HeadlessEndpoint {
  readonly id: string;
  readonly label: string;
  readonly sentMessages: readonly unknown[];
  readonly closed: boolean;
  readonly postMessage: (message: unknown, transfer?: readonly unknown[]) => void;
  readonly addEventListener: (
    type: "message" | "messageerror",
    listener: HeadlessEndpointEventListener,
    options?: { readonly once?: boolean }
  ) => void;
  readonly removeEventListener: (
    type: "message" | "messageerror",
    listener: HeadlessEndpointEventListener
  ) => void;
  readonly start: () => void;
  readonly close: () => void;
}

export interface HeadlessEndpointPair {
  readonly local: HeadlessEndpoint;
  readonly remote: HeadlessEndpoint;
}

export interface HeadlessBackendInit {
  readonly electronEndpoint: HeadlessEndpoint;
  readonly mediaEndpoint: HeadlessEndpoint;
  readonly notificationEndpoint: HeadlessEndpoint;
  readonly systemDialogEndpoint: HeadlessEndpoint;
  readonly webRtcEndpoint: HeadlessEndpoint;
  readonly systemInfo: HeadlessSystemInfo;
}

export class HeadlessEndpointRegistry {
  readonly #pairs = new Map<string, HeadlessEndpointPair>();
  readonly #exposedProxies = new Map<string, object>();
  #nextId = 1;

  public get pairs(): readonly HeadlessEndpointPair[] {
    return Array.from(this.#pairs.values());
  }

  public get exposedProxyLabels(): readonly string[] {
    return Array.from(this.#exposedProxies.keys()).sort();
  }

  public createPair(label: string): HeadlessEndpointPair {
    const id = `${label}-${this.#nextId}`;
    this.#nextId += 1;

    const local = new MutableHeadlessEndpoint(`${id}:local`, label);
    const remote = new MutableHeadlessEndpoint(`${id}:remote`, label);
    local.connect(remote);
    remote.connect(local);

    const pair = { local, remote };
    this.#pairs.set(label, pair);
    return pair;
  }

  public exposeProxy(label: string, proxy: object, endpoint: HeadlessEndpoint): void {
    if (endpoint.closed) {
      throw new Error(`Cannot expose ${label} on closed headless endpoint ${endpoint.id}`);
    }

    this.#exposedProxies.set(label, proxy);
  }

  public wrap<T extends object>(label: string, endpoint: HeadlessEndpoint): T {
    if (endpoint.closed) {
      throw new Error(`Cannot wrap closed headless endpoint ${endpoint.id}`);
    }

    return createExplicitFailureProxy<T>(label);
  }
}

export function createHeadlessBackendInit(
  endpoints: HeadlessEndpointRegistry,
  systemInfo: HeadlessSystemInfo = createHeadlessSystemInfo()
): HeadlessBackendInit {
  return {
    electronEndpoint: endpoints.createPair("electron").remote,
    mediaEndpoint: endpoints.createPair("media").remote,
    notificationEndpoint: endpoints.createPair("notification").remote,
    systemDialogEndpoint: endpoints.createPair("systemDialog").remote,
    webRtcEndpoint: endpoints.createPair("webRtc").remote,
    systemInfo
  };
}

class MutableHeadlessEndpoint implements HeadlessEndpoint {
  readonly #sentMessages: unknown[] = [];
  readonly #listeners = new Set<HeadlessEndpointEventListener>();
  #peer: MutableHeadlessEndpoint | undefined;
  #closed = false;

  public constructor(
    public readonly id: string,
    public readonly label: string
  ) {}

  public get sentMessages(): readonly unknown[] {
    return this.#sentMessages;
  }

  public get closed(): boolean {
    return this.#closed;
  }

  public connect(peer: MutableHeadlessEndpoint): void {
    this.#peer = peer;
  }

  public postMessage(message: unknown): void {
    if (this.#closed) {
      throw new Error(`Cannot post message on closed headless endpoint ${this.id}`);
    }

    this.#sentMessages.push(message);
    this.#peer?.dispatch(message);
  }

  public addEventListener(
    type: "message" | "messageerror",
    listener: HeadlessEndpointEventListener,
    options: { readonly once?: boolean } = {}
  ): void {
    if (type !== "message") {
      return;
    }

    if (options.once === true) {
      const onceListener: HeadlessEndpointEventListener = (event) => {
        this.removeEventListener(type, onceListener);
        listener(event);
      };
      this.#listeners.add(onceListener);
      return;
    }

    this.#listeners.add(listener);
  }

  public removeEventListener(
    type: "message" | "messageerror",
    listener: HeadlessEndpointEventListener
  ): void {
    if (type === "message") {
      this.#listeners.delete(listener);
    }
  }

  public start(): void {
    if (this.#closed) {
      throw new Error(`Cannot start closed headless endpoint ${this.id}`);
    }
  }

  public close(): void {
    this.#closed = true;
    this.#listeners.clear();
  }

  private dispatch(message: unknown): void {
    if (this.#closed) {
      return;
    }

    for (const listener of Array.from(this.#listeners)) {
      listener({ data: message });
    }
  }
}
