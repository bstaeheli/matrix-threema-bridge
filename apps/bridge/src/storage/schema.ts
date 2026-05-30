export type DatabaseDialect = "postgres" | "sqlite";

const commonTables = [
  `CREATE TABLE IF NOT EXISTS user_logins (
    login_id TEXT PRIMARY KEY,
    owner_matrix_user_id TEXT NOT NULL,
    status TEXT NOT NULL,
    profile_dir TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS user_logins_owner_idx
    ON user_logins (owner_matrix_user_id)`,
  `CREATE TABLE IF NOT EXISTS remote_users (
    owner_matrix_user_id TEXT NOT NULL,
    login_id TEXT NOT NULL,
    threema_identity TEXT NOT NULL,
    matrix_user_id TEXT NOT NULL,
    display_name TEXT,
    avatar_hash TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_matrix_user_id, login_id, threema_identity)
  )`,
  `CREATE TABLE IF NOT EXISTS portals (
    owner_matrix_user_id TEXT NOT NULL,
    login_id TEXT NOT NULL,
    threema_conversation_id TEXT NOT NULL,
    matrix_room_id TEXT NOT NULL,
    conversation_type TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_matrix_user_id, login_id, threema_conversation_id)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS portals_matrix_room_id_idx
    ON portals (matrix_room_id)`,
  `CREATE TABLE IF NOT EXISTS events (
    event_id TEXT PRIMARY KEY,
    owner_matrix_user_id TEXT NOT NULL,
    login_id TEXT NOT NULL,
    threema_message_id TEXT,
    matrix_event_id TEXT,
    direction TEXT NOT NULL,
    timestamp TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS bridge_state (
    owner_matrix_user_id TEXT NOT NULL,
    login_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_matrix_user_id, login_id, key)
  )`
] as const;

export function schemaStatementsFor(_dialect: DatabaseDialect): readonly string[] {
  return commonTables;
}
