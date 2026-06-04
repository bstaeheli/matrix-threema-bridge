import {
  type CreatePortalInput,
  DuplicatePortalError,
  type Portal,
  type PortalConversationType,
  type PortalStore
} from "./portals.js";
import { requireDate, requireString, toIsoTimestamp, type SqlExecutor, type SqlRow } from "./sql.js";

interface PortalRow extends SqlRow {
  readonly owner_matrix_user_id: string;
  readonly login_id: string;
  readonly threema_conversation_id: string;
  readonly matrix_room_id: string;
  readonly conversation_type: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export class SqlPortalStore implements PortalStore {
  readonly #executor: SqlExecutor;
  readonly #now: () => Date;

  public constructor(options: { readonly executor: SqlExecutor; readonly now?: () => Date }) {
    this.#executor = options.executor;
    this.#now = options.now ?? (() => new Date());
  }

  public async getPortalByMatrixRoomId(matrixRoomId: string): Promise<Portal | undefined> {
    const row = await this.#executor.get<PortalRow>(
      `SELECT owner_matrix_user_id, login_id, threema_conversation_id, matrix_room_id,
              conversation_type, created_at, updated_at
       FROM portals
       WHERE matrix_room_id = ?`,
      [matrixRoomId]
    );
    return row === undefined ? undefined : portalFromRow(row);
  }

  public async getPortalByConversation(
    ownerMatrixUserId: string,
    loginId: string,
    threemaConversationId: string
  ): Promise<Portal | undefined> {
    const row = await this.#executor.get<PortalRow>(
      `SELECT owner_matrix_user_id, login_id, threema_conversation_id, matrix_room_id,
              conversation_type, created_at, updated_at
       FROM portals
       WHERE owner_matrix_user_id = ? AND login_id = ? AND threema_conversation_id = ?`,
      [ownerMatrixUserId, loginId, threemaConversationId]
    );
    return row === undefined ? undefined : portalFromRow(row);
  }

  public async createPortal(input: CreatePortalInput): Promise<Portal> {
    if (
      (await this.getPortalByConversation(input.ownerMatrixUserId, input.loginId, input.threemaConversationId)) !==
      undefined
    ) {
      throw new DuplicatePortalError(input.threemaConversationId);
    }
    if ((await this.getPortalByMatrixRoomId(input.matrixRoomId)) !== undefined) {
      throw new DuplicatePortalError(input.matrixRoomId);
    }

    const timestamp = this.#now();
    const portal: Portal = { ...input, createdAt: timestamp, updatedAt: timestamp };
    await this.#executor.run(
      `INSERT INTO portals
       (owner_matrix_user_id, login_id, threema_conversation_id, matrix_room_id,
        conversation_type, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        portal.ownerMatrixUserId,
        portal.loginId,
        portal.threemaConversationId,
        portal.matrixRoomId,
        portal.conversationType,
        toIsoTimestamp(portal.createdAt),
        toIsoTimestamp(portal.updatedAt)
      ]
    );
    return portal;
  }

  public async deletePortal(ownerMatrixUserId: string, loginId: string, threemaConversationId: string): Promise<void> {
    await this.#executor.run(
      `DELETE FROM portals WHERE owner_matrix_user_id = ? AND login_id = ? AND threema_conversation_id = ?`,
      [ownerMatrixUserId, loginId, threemaConversationId]
    );
  }

  public async listPortalsForLogin(ownerMatrixUserId: string, loginId: string): Promise<readonly Portal[]> {
    const rows = await this.#executor.all<PortalRow>(
      `SELECT owner_matrix_user_id, login_id, threema_conversation_id, matrix_room_id,
              conversation_type, created_at, updated_at
       FROM portals
       WHERE owner_matrix_user_id = ? AND login_id = ?`,
      [ownerMatrixUserId, loginId]
    );
    return rows.map(portalFromRow);
  }
}

function portalFromRow(row: PortalRow): Portal {
  return {
    ownerMatrixUserId: requireString(row, "owner_matrix_user_id"),
    loginId: requireString(row, "login_id"),
    threemaConversationId: requireString(row, "threema_conversation_id"),
    matrixRoomId: requireString(row, "matrix_room_id"),
    conversationType: parseConversationType(requireString(row, "conversation_type")),
    createdAt: requireDate(row, "created_at"),
    updatedAt: requireDate(row, "updated_at")
  };
}

function parseConversationType(value: string): PortalConversationType {
  if (value === "direct" || value === "group") return value;
  throw new TypeError(`Unknown portal conversation type in database: ${value}`);
}
