-- Ticketing v2 → v1 rollback (backend/src/ticketing/schema.js).
--
-- Run ONLY when going back to the code from before Ticketing v2, with the
-- backend stopped:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f backend/src/ticketing/down.sql
-- then deploy the old code. The v2 columns stay (v1 ignores them), so
-- upgrading again later backfills only the tickets v1 created in between.
-- Lost on the way back: Waiting statuses (become open), the linked chat
-- messages and the SLA settings (ticket_messages / ticket_sla are dropped).
--
-- Going back only to code from before ticket assignees (2026-11-17), which
-- rebuilds ticket_events_kind_chk at boot without 'assignee_changed' and so
-- would fail Phase 2 on those rows: run this first (the column can stay):
--   DELETE FROM ticket_events WHERE kind = 'assignee_changed';

BEGIN;

-- v1 allows only open | closed and auto | manual.
UPDATE tickets SET status = 'open' WHERE status IN ('waiting_client', 'waiting_finance');
UPDATE tickets SET status = 'closed' WHERE status = 'done';
UPDATE tickets SET source = 'auto' WHERE source = 'chat';

ALTER TABLE tickets
  DROP CONSTRAINT IF EXISTS tickets_status_chk,
  DROP CONSTRAINT IF EXISTS tickets_source_chk,
  DROP CONSTRAINT IF EXISTS tickets_priority_chk,
  DROP CONSTRAINT IF EXISTS tickets_channel_chk,
  ALTER COLUMN subject DROP NOT NULL,
  ALTER COLUMN sla_due_at DROP NOT NULL,
  ALTER COLUMN created_at DROP NOT NULL,
  ADD CONSTRAINT tickets_status_chk CHECK (status IN ('open', 'closed')),
  ADD CONSTRAINT tickets_source_chk CHECK (source IN ('auto', 'manual'));

-- v1's index: one OPEN ticket per client message.
DROP INDEX IF EXISTS ux_tickets_chat_message;
CREATE UNIQUE INDEX IF NOT EXISTS ux_tickets_open_source
  ON tickets (session_id, chat_id, source_message_id) WHERE status = 'open';

-- v1 event kinds; v2-only kinds stay (the v1 timeline shows them as plain text).
ALTER TABLE ticket_events DROP CONSTRAINT IF EXISTS ticket_events_kind_chk;
DROP INDEX IF EXISTS ux_ticket_events_sla;
UPDATE ticket_events SET kind = 'category', detail = jsonb_build_object('category', to_value) WHERE kind = 'category_changed';
UPDATE ticket_events SET kind = 'note' WHERE kind = 'note_added';
UPDATE ticket_events SET kind = 'joined' WHERE kind = 'message_linked';

DROP TABLE IF EXISTS ticket_messages;
DROP TABLE IF EXISTS ticket_sla;

COMMIT;
