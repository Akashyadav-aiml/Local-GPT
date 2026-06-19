/**
 * SERVER-ONLY SQLite connection (Node's built-in `node:sqlite`).
 *
 * Single-user, local-first: the whole app's data lives in one SQLite file at
 * `<project>/data/ollama-chat.db`. We use the synchronous `DatabaseSync` API
 * (zero native deps — built into Node 22.5+/24) and a global singleton so Next's
 * dev HMR doesn't open the database repeatedly.
 *
 * Schema is created on first open (idempotent `CREATE TABLE IF NOT EXISTS`), so
 * there is no separate migration step for the initial install.
 */

import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS conversations (
  id         TEXT PRIMARY KEY,
  title      TEXT    NOT NULL DEFAULT 'New Chat',
  model      TEXT    NOT NULL,
  pinned     INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT    NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role            TEXT    NOT NULL,
  content         TEXT    NOT NULL,
  model           TEXT,
  stats           TEXT,            -- JSON-encoded GenerationStats, nullable
  created_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_conversation
  ON messages (conversation_id, created_at);

CREATE INDEX IF NOT EXISTS idx_conversations_updated
  ON conversations (updated_at DESC);

CREATE TABLE IF NOT EXISTS attachments (
  id         TEXT PRIMARY KEY,
  message_id TEXT    NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  kind       TEXT    NOT NULL,            -- 'image' | 'document'
  name       TEXT    NOT NULL,
  mime       TEXT    NOT NULL,
  size       INTEGER NOT NULL,
  data_url   TEXT,                        -- images: data:<mime>;base64,...
  text       TEXT,                        -- documents: extracted plain text
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_attachments_message
  ON attachments (message_id);

CREATE TABLE IF NOT EXISTS settings (
  id             TEXT PRIMARY KEY DEFAULT 'singleton',
  temperature    REAL    NOT NULL,
  top_p          REAL    NOT NULL,
  max_tokens     INTEGER NOT NULL,
  selected_model TEXT    NOT NULL DEFAULT '',
  system_prompt  TEXT    NOT NULL DEFAULT '',
  updated_at     INTEGER NOT NULL
);
`;

/** Add a column to an existing table if it isn't already present (idempotent). */
function ensureColumn(
  db: DatabaseSync,
  table: string,
  column: string,
  ddl: string,
): void {
  const cols = db
    .prepare(`PRAGMA table_info(${table})`)
    .all() as Array<{ name?: unknown }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  }
}

function createDatabase(): DatabaseSync {
  const dir = join(process.cwd(), "data");
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, "ollama-chat.db"));
  // WAL keeps reads fast and concurrent with the single writer; enforce FKs so
  // deleting a conversation cascades to its messages.
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);
  // Migrations for databases created before a column existed.
  ensureColumn(db, "conversations", "pinned", "pinned INTEGER NOT NULL DEFAULT 0");
  return db;
}

// Reuse one connection across HMR reloads in dev.
const globalForDb = globalThis as unknown as { __ollamaDb?: DatabaseSync };

/** The shared SQLite connection. Opens + migrates on first call. */
export function getDb(): DatabaseSync {
  if (!globalForDb.__ollamaDb) {
    globalForDb.__ollamaDb = createDatabase();
  }
  return globalForDb.__ollamaDb;
}
