export type PortalConversationType = "direct" | "group";

export interface Portal {
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
  readonly threemaConversationId: string;
  readonly matrixRoomId: string;
  readonly conversationType: PortalConversationType;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CreatePortalInput {
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
  readonly threemaConversationId: string;
  readonly matrixRoomId: string;
  readonly conversationType: PortalConversationType;
}

export interface PortalStore {
  getPortalByMatrixRoomId(matrixRoomId: string): Promise<Portal | undefined>;
  getPortalByConversation(
    ownerMatrixUserId: string,
    loginId: string,
    threemaConversationId: string
  ): Promise<Portal | undefined>;
  createPortal(input: CreatePortalInput): Promise<Portal>;
  deletePortal(ownerMatrixUserId: string, loginId: string, threemaConversationId: string): Promise<void>;
  listPortalsForLogin(ownerMatrixUserId: string, loginId: string): Promise<readonly Portal[]>;
}

export class DuplicatePortalError extends Error {
  public constructor(matrixRoomId: string) {
    super(`A portal already exists for Matrix room: ${matrixRoomId}`);
    this.name = "DuplicatePortalError";
  }
}

export class InMemoryPortalStore implements PortalStore {
  readonly #now: () => Date;
  readonly #portalsByRoomId = new Map<string, Portal>();
  readonly #portalsByConversation = new Map<string, Portal>();

  public constructor(options: { readonly now?: () => Date } = {}) {
    this.#now = options.now ?? (() => new Date());
  }

  public async getPortalByMatrixRoomId(matrixRoomId: string): Promise<Portal | undefined> {
    return this.#portalsByRoomId.get(matrixRoomId);
  }

  public async getPortalByConversation(
    ownerMatrixUserId: string,
    loginId: string,
    threemaConversationId: string
  ): Promise<Portal | undefined> {
    return this.#portalsByConversation.get(conversationKey(ownerMatrixUserId, loginId, threemaConversationId));
  }

  public async createPortal(input: CreatePortalInput): Promise<Portal> {
    const key = conversationKey(input.ownerMatrixUserId, input.loginId, input.threemaConversationId);
    if (this.#portalsByConversation.has(key)) {
      throw new DuplicatePortalError(input.threemaConversationId);
    }
    if (this.#portalsByRoomId.has(input.matrixRoomId)) {
      throw new DuplicatePortalError(input.matrixRoomId);
    }

    const timestamp = this.#now();
    const portal: Portal = {
      ...input,
      createdAt: timestamp,
      updatedAt: timestamp
    };
    this.#portalsByRoomId.set(input.matrixRoomId, portal);
    this.#portalsByConversation.set(key, portal);
    return portal;
  }

  public async deletePortal(ownerMatrixUserId: string, loginId: string, threemaConversationId: string): Promise<void> {
    const key = conversationKey(ownerMatrixUserId, loginId, threemaConversationId);
    const portal = this.#portalsByConversation.get(key);
    if (portal !== undefined) {
      this.#portalsByRoomId.delete(portal.matrixRoomId);
      this.#portalsByConversation.delete(key);
    }
  }

  public async listPortalsForLogin(ownerMatrixUserId: string, loginId: string): Promise<readonly Portal[]> {
    return [...this.#portalsByRoomId.values()].filter(
      (p) => p.ownerMatrixUserId === ownerMatrixUserId && p.loginId === loginId
    );
  }
}

function conversationKey(ownerMatrixUserId: string, loginId: string, threemaConversationId: string): string {
  return `${ownerMatrixUserId}\0${loginId}\0${threemaConversationId}`;
}
