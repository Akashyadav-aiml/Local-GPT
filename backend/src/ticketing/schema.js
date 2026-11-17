// Ticketing — the ticket tables, and their idempotent upgrade to v2.
//
// The portal has no migration tool: every boot runs this (inside
// initTicketingSchema, Phase 2) in ONE transaction, so a failure leaves the
// database as it was. Each step is safe to run again. Rollback: ./down.sql.
//
//   tickets            one row per ticket. Chat tickets keep a copy of the
//                      client's message (source_*) so it survives a purge.
//                      v2 names in the API ↔ columns here:
//                        ticket_no ↔ ticket_no (generated "TKT-<id>")
//                        group_id ↔ chat_id, chat_message_id ↔ source_message_id,
//                        client_message_at ↔ source_ts, opened_by ↔ opened_by_user_id
//   ticket_events      the timeline; every change writes one row in the same
//                      transaction. actor_id ↔ user_id, event_type ↔ kind
//   ticket_messages    chat messages that belong to a ticket (one ticket each)
//   ticket_notes       internal notes, never sent anywhere
//   ticket_sla         minutes to the SLA deadline per priority (Settings)
//   ticket_categories  the admin-editable category list
//
// Tickets open only by hand since 2026-11-09. The tables the old "checking"
// reply engine used (ticket_keywords, ticket_engine_seen) and the follow-up
// linker's ticket_engine_state (retired 2026-11-10) are no longer created or
// read; an existing database keeps them, untouched.
//
// Invariants: one ticket per client message (ux_tickets_chat_message); at
// most one sla_breached event per ticket (ux_ticket_events_sla).

import { pool } from "../../db.js";

const SKIP_DB = process.env.SKIP_DB === "1";

// "waiting_finance" (Waiting on finance) was retired on 2026-11-10; boot moves
// any such ticket back to open (retireWaitingFinance below).
export const STATUSES = ["open", "waiting_client", "done"];
export const PRIORITIES = ["urgent", "high", "normal", "low"];
export const SOURCES = ["chat", "manual"];
export const CHANNELS = ["phone", "email", "tagged_group", "internal"];
export const CLOSE_REASONS = ["done", "not_a_ticket"];
// ticket_messages.role: the client's message, an employee's reply in that
// group, or a message from the team's own (untagged) group tagged onto the
// ticket with Attach to ticket (2026-11-05).
export const MESSAGE_ROLES = ["client", "reply", "internal"];
export const EVENT_TYPES = [
  "opened",
  "status_changed",
  "priority_changed",
  "category_changed",
  "note_added",
  "closed",
  "reopened",
  "sla_breached",
  "done_ignored",
  "message_linked",
  "message_moved",
  // 2026-11-17: from/to hold the assignees' names at the time (null = unassigned).
  "assignee_changed",
];
export const DEFAULT_SLA_MINUTES = { urgent: 30, high: 60, normal: 240, low: 1440 };
const DEFAULT_CATEGORIES = ["Account opening", "Deposit", "Withdrawal", "Trading platform", "Other"];

const inList = (values) => values.map((v) => `'${v}'`).join(", ");

export async function initTicketsTables() {
  if (SKIP_DB) return;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await migrate(client);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

async function migrate(db) {
  const fresh = async (table) => !(await db.query(`SELECT to_regclass($1) AS r`, [table])).rows[0].r;
  const seedCategories = await fresh("ticket_categories");

  // ---- tables (v1 shape first, so an existing database and a fresh one converge below)
  await db.query(`
    CREATE TABLE IF NOT EXISTS tickets (
      id                  SERIAL PRIMARY KEY,
      session_id          TEXT NOT NULL,
      tag_id              INTEGER REFERENCES ticket_tags(id) ON DELETE SET NULL,
      chat_id             TEXT,
      source_message_id   TEXT,
      source_sender       TEXT,
      source_sender_name  TEXT,
      source_text         TEXT,
      source_ts           BIGINT,
      status              TEXT NOT NULL DEFAULT 'open',
      source              TEXT NOT NULL,
      category            TEXT,
      opened_by_user_id   INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      opened_message_id   TEXT,
      opened_at           BIGINT NOT NULL,
      closed_by_user_id   INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      closed_message_id   TEXT,
      close_reason        TEXT,
      closed_at           BIGINT,
      updated_at          BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ticket_events (
      id          BIGSERIAL PRIMARY KEY,
      ticket_id   INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      session_id  TEXT NOT NULL,
      user_id     INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      user_name   TEXT,
      kind        TEXT NOT NULL,
      message_id  TEXT,
      detail      JSONB,
      created_at  BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ix_ticket_events_ticket ON ticket_events (ticket_id, created_at);
    CREATE INDEX IF NOT EXISTS ix_ticket_events_message
      ON ticket_events (session_id, message_id) WHERE message_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS ticket_notes (
      id              SERIAL PRIMARY KEY,
      ticket_id       INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      author_user_id  INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      body            TEXT NOT NULL,
      created_at      BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ix_ticket_notes_ticket ON ticket_notes (ticket_id, created_at);
    CREATE TABLE IF NOT EXISTS ticket_categories (
      name  TEXT PRIMARY KEY
    );
  `);

  // ---- v2 columns
  await db.query(`
    ALTER TABLE tickets
      ALTER COLUMN chat_id DROP NOT NULL,
      ALTER COLUMN source_message_id DROP NOT NULL,
      ADD COLUMN IF NOT EXISTS ticket_no     TEXT GENERATED ALWAYS AS ('TKT-' || id::text) STORED,
      ADD COLUMN IF NOT EXISTS channel       TEXT,
      ADD COLUMN IF NOT EXISTS client_name   TEXT,
      ADD COLUMN IF NOT EXISTS mt5_login     TEXT,
      ADD COLUMN IF NOT EXISTS subject       TEXT,
      ADD COLUMN IF NOT EXISTS description   TEXT,
      ADD COLUMN IF NOT EXISTS priority      TEXT NOT NULL DEFAULT 'normal',
      ADD COLUMN IF NOT EXISTS sla_due_at    BIGINT,
      ADD COLUMN IF NOT EXISTS reopen_count  INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS created_at    BIGINT,
      -- 2026-11-17: who works the ticket now (any admin/operator; null = unassigned). The opener still owns it.
      ADD COLUMN IF NOT EXISTS assignee_user_id INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      DROP CONSTRAINT IF EXISTS tickets_status_chk,
      DROP CONSTRAINT IF EXISTS tickets_source_chk,
      DROP CONSTRAINT IF EXISTS tickets_close_reason_chk,
      DROP CONSTRAINT IF EXISTS tickets_priority_chk,
      DROP CONSTRAINT IF EXISTS tickets_channel_chk;
    ALTER TABLE ticket_events
      ADD COLUMN IF NOT EXISTS from_value  TEXT,
      ADD COLUMN IF NOT EXISTS to_value    TEXT,
      ADD COLUMN IF NOT EXISTS note        TEXT,
      DROP CONSTRAINT IF EXISTS ticket_events_kind_chk;
    -- Teammates @mentioned in the note (2026-11-10): [{ userId, displayName }], null when none.
    ALTER TABLE ticket_notes ADD COLUMN IF NOT EXISTS mentions JSONB;
    CREATE TABLE IF NOT EXISTS ticket_messages (
      session_id  TEXT NOT NULL,
      chat_id     TEXT NOT NULL,
      message_id  TEXT NOT NULL,
      ticket_id   INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      role        TEXT NOT NULL,
      linked_at   BIGINT NOT NULL,
      PRIMARY KEY (session_id, chat_id, message_id),
      CONSTRAINT ticket_messages_role_chk CHECK (role IN (${inList(MESSAGE_ROLES)}))
    );
    CREATE INDEX IF NOT EXISTS ix_ticket_messages_ticket ON ticket_messages (ticket_id);
    CREATE TABLE IF NOT EXISTS ticket_sla (
      priority  TEXT PRIMARY KEY,
      minutes   INTEGER NOT NULL,
      CONSTRAINT ticket_sla_priority_chk CHECK (priority IN (${inList(PRIORITIES)})),
      CONSTRAINT ticket_sla_minutes_chk CHECK (minutes BETWEEN 1 AND 43200)
    );
  `);
  for (const [priority, minutes] of Object.entries(DEFAULT_SLA_MINUTES)) {
    await db.query(`INSERT INTO ticket_sla (priority, minutes) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [
      priority,
      minutes,
    ]);
  }

  // ---- v1 → v2 data. Pre-v2 rows are the ones without a subject.
  // v1 values (also after a rollback through down.sql and a second upgrade).
  await db.query(`UPDATE tickets SET status = 'done' WHERE status = 'closed'`);
  await db.query(`UPDATE tickets SET source = 'chat' WHERE source = 'auto'`);

  // One ticket per client message: v1 allowed a new ticket on a message whose
  // earlier ticket was closed. The newest keeps the message; older ones keep
  // their copy of it (source_text) but drop the link.
  await db.query(`
    UPDATE tickets t SET source_message_id = NULL
     WHERE t.source_message_id IS NOT NULL
       AND EXISTS (SELECT 1 FROM tickets t2
                    WHERE t2.session_id = t.session_id AND t2.chat_id = t.chat_id
                      AND t2.source_message_id = t.source_message_id AND t2.id > t.id)
  `);
  await db.query(`
    DROP INDEX IF EXISTS ux_tickets_open_source;
    CREATE UNIQUE INDEX IF NOT EXISTS ux_tickets_chat_message
      ON tickets (session_id, chat_id, source_message_id) WHERE source_message_id IS NOT NULL;
  `);

  // Event types: v1 kinds renamed; v1 detail JSON copied into from/to/note.
  await db.query(`
    UPDATE ticket_events SET kind = 'category_changed', to_value = detail->>'category' WHERE kind = 'category';
    UPDATE ticket_events SET kind = 'note_added' WHERE kind = 'note';
    UPDATE ticket_events SET kind = 'message_linked' WHERE kind = 'joined';
    UPDATE ticket_events SET to_value = 'open' WHERE kind = 'opened' AND to_value IS NULL;
    UPDATE ticket_events SET to_value = 'done', note = detail->>'reason' WHERE kind = 'closed' AND to_value IS NULL;
    UPDATE ticket_events SET from_value = 'done', to_value = 'open' WHERE kind = 'reopened' AND to_value IS NULL;
  `);
  // Every pre-v2 ticket gets its 'opened' event, and a done one its 'closed' event.
  await db.query(`
    INSERT INTO ticket_events (ticket_id, session_id, user_id, kind, to_value, note, created_at)
    SELECT t.id, t.session_id, t.opened_by_user_id, 'opened', 'open', t.source, t.opened_at
      FROM tickets t
     WHERE t.subject IS NULL
       AND NOT EXISTS (SELECT 1 FROM ticket_events e WHERE e.ticket_id = t.id AND e.kind = 'opened');
    INSERT INTO ticket_events (ticket_id, session_id, user_id, kind, from_value, to_value, note, created_at)
    SELECT t.id, t.session_id, t.closed_by_user_id, 'closed', 'open', 'done', COALESCE(t.close_reason, 'done'),
           COALESCE(t.closed_at, t.updated_at)
      FROM tickets t
     WHERE t.subject IS NULL AND t.status = 'done'
       AND NOT EXISTS (SELECT 1 FROM ticket_events e WHERE e.ticket_id = t.id AND e.kind = 'closed');
  `);
  // The chat messages pre-v2 tickets already point at.
  await db.query(`
    INSERT INTO ticket_messages (session_id, chat_id, message_id, ticket_id, role, linked_at)
    SELECT session_id, chat_id, message_id, ticket_id, role, linked_at FROM (
      SELECT t.session_id, t.chat_id, t.source_message_id AS message_id, t.id AS ticket_id, 'client' AS role,
             t.opened_at AS linked_at, 0 AS ord
        FROM tickets t WHERE t.subject IS NULL AND t.chat_id IS NOT NULL AND t.source_message_id IS NOT NULL
      UNION ALL
      SELECT t.session_id, t.chat_id, t.opened_message_id, t.id, 'reply', t.opened_at, 1
        FROM tickets t WHERE t.subject IS NULL AND t.chat_id IS NOT NULL AND t.opened_message_id IS NOT NULL
      UNION ALL
      SELECT t.session_id, t.chat_id, e.message_id, t.id, 'reply', e.created_at, 2
        FROM tickets t JOIN ticket_events e ON e.ticket_id = t.id
       WHERE t.subject IS NULL AND t.chat_id IS NOT NULL AND e.message_id IS NOT NULL
      UNION ALL
      SELECT t.session_id, t.chat_id, t.closed_message_id, t.id, 'reply', COALESCE(t.closed_at, t.updated_at), 3
        FROM tickets t WHERE t.subject IS NULL AND t.chat_id IS NOT NULL AND t.closed_message_id IS NOT NULL
    ) x
    ORDER BY ord, ticket_id DESC
    ON CONFLICT DO NOTHING
  `);
  // Last: fill the v2 columns, which also marks the row as migrated. v1 'auto'
  // tickets (a "checking" reply) became 'chat' above; v1 'manual' ones were
  // opened by hand on a tagged group's message, so they stay manual with that
  // channel (and get no time-to-reply, which only a "checking" reply measures).
  await db.query(
    `UPDATE tickets t SET
        channel     = CASE WHEN t.source = 'manual' THEN 'tagged_group' END,
        -- the first non-blank line, as subjectFrom() in tickets.js
        subject     = COALESCE(NULLIF(left(btrim(split_part(btrim(COALESCE(t.source_text, ''), E' \\t\\r\\n'), E'\\n', 1)), 200), ''), '(no text)'),
        client_name = COALESCE((SELECT tg.name FROM ticket_tags tg WHERE tg.id = t.tag_id), t.source_sender_name),
        source_ts   = COALESCE(t.source_ts, t.opened_at),
        sla_due_at  = COALESCE(t.source_ts, t.opened_at) + (SELECT minutes FROM ticket_sla WHERE priority = t.priority) * 60000,
        created_at  = t.opened_at
      WHERE t.subject IS NULL`
  );

  await retireWaitingFinance(db);

  // ---- v2 constraints and indexes
  await db.query(`
    ALTER TABLE tickets
      ALTER COLUMN subject SET NOT NULL,
      ALTER COLUMN sla_due_at SET NOT NULL,
      ALTER COLUMN created_at SET NOT NULL,
      ADD CONSTRAINT tickets_status_chk CHECK (status IN (${inList(STATUSES)})),
      ADD CONSTRAINT tickets_source_chk CHECK (source IN (${inList(SOURCES)})),
      ADD CONSTRAINT tickets_close_reason_chk CHECK (close_reason IS NULL OR close_reason IN (${inList(CLOSE_REASONS)})),
      ADD CONSTRAINT tickets_priority_chk CHECK (priority IN (${inList(PRIORITIES)})),
      ADD CONSTRAINT tickets_channel_chk CHECK (channel IS NULL OR channel IN (${inList(CHANNELS)}));
    ALTER TABLE ticket_events
      ADD CONSTRAINT ticket_events_kind_chk CHECK (kind IN (${inList(EVENT_TYPES)}));
    ALTER TABLE ticket_messages
      DROP CONSTRAINT IF EXISTS ticket_messages_role_chk,
      ADD CONSTRAINT ticket_messages_role_chk CHECK (role IN (${inList(MESSAGE_ROLES)}));
    CREATE INDEX IF NOT EXISTS ix_tickets_status ON tickets (session_id, status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS ix_tickets_owner ON tickets (session_id, opened_by_user_id, status);
    CREATE INDEX IF NOT EXISTS ix_tickets_opened_at ON tickets (session_id, opened_at);
    CREATE INDEX IF NOT EXISTS ix_tickets_closed_at ON tickets (session_id, closed_at) WHERE closed_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS ix_tickets_sla_due ON tickets (session_id, sla_due_at) WHERE status <> 'done';
    CREATE INDEX IF NOT EXISTS ix_tickets_group ON tickets (session_id, chat_id);
    CREATE INDEX IF NOT EXISTS ix_tickets_client ON tickets (session_id, chat_id, source_sender) WHERE status <> 'done';
    CREATE UNIQUE INDEX IF NOT EXISTS ux_ticket_events_sla ON ticket_events (ticket_id) WHERE kind = 'sla_breached';
    CREATE INDEX IF NOT EXISTS ix_ticket_notes_mentions ON ticket_notes USING GIN (mentions jsonb_path_ops);
  `);

  if (seedCategories) {
    await db.query(`INSERT INTO ticket_categories (name) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING`, [
      DEFAULT_CATEGORIES,
    ]);
  }
}

// Waiting on finance was removed on 2026-11-10. A ticket still in it goes back
// to open (the team is still on it) with one system status_changed event, so
// its timeline says why. Runs before tickets_status_chk is re-added, which no
// longer allows the value; a second run finds nothing.
async function retireWaitingFinance(db) {
  await db.query(
    `WITH moved AS (
       UPDATE tickets SET status = 'open', updated_at = $1
        WHERE status = 'waiting_finance'
       RETURNING id, session_id
     )
     INSERT INTO ticket_events (ticket_id, session_id, user_id, kind, from_value, to_value, note, created_at)
     SELECT id, session_id, NULL, 'status_changed', 'waiting_finance', 'open', 'status_retired', $1 FROM moved`,
    [Date.now()]
  );
}
