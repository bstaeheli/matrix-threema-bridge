/**
 * Small key/value store over the `bridge_state` table (in the baseline schema since v1),
 * scoped per (owner, login, key). The key namespace leaves room for later E2EE state (#8) without schema changes.
 */
export interface BridgeStateStore {
  get(ownerMatrixUserId: string, loginId: string, key: string): Promise<string | undefined>;
  set(ownerMatrixUserId: string, loginId: string, key: string, value: string): Promise<void>;
  delete(ownerMatrixUserId: string, loginId: string, key: string): Promise<void>;
  /** The values of all owners for this login ID and key. */
  list(loginId: string, key: string): Promise<readonly OwnedBridgeState[]>;
}

export interface OwnedBridgeState {
  readonly ownerMatrixUserId: string;
  readonly value: string;
}

export class InMemoryBridgeStateStore implements BridgeStateStore {
  readonly #values = new Map<string, string>();

  public async get(ownerMatrixUserId: string, loginId: string, key: string): Promise<string | undefined> {
    return this.#values.get(compositeKey(ownerMatrixUserId, loginId, key));
  }

  public async set(ownerMatrixUserId: string, loginId: string, key: string, value: string): Promise<void> {
    this.#values.set(compositeKey(ownerMatrixUserId, loginId, key), value);
  }

  public async delete(ownerMatrixUserId: string, loginId: string, key: string): Promise<void> {
    this.#values.delete(compositeKey(ownerMatrixUserId, loginId, key));
  }

  public async list(loginId: string, key: string): Promise<readonly OwnedBridgeState[]> {
    const suffix = compositeKey("", loginId, key);
    return [...this.#values]
      .filter(([composite]) => composite.endsWith(suffix))
      .map(([composite, value]) => ({ ownerMatrixUserId: composite.slice(0, -suffix.length), value }));
  }
}

function compositeKey(ownerMatrixUserId: string, loginId: string, key: string): string {
  return `${ownerMatrixUserId}|${loginId}|${key}`;
}
