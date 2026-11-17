-- Rollback for the Telegram inbox (docs/telegram-inbox-plan.md §13).
-- Run only after disconnecting the account (or ending the session in
-- Telegram → Settings → Devices) and turning TELEGRAM_ENABLED off; with the
-- feature on, the next boot recreates these tables empty.
-- Media files stay on disk in TELEGRAM_MEDIA_DIR; delete that folder by hand.
BEGIN;
DROP TABLE IF EXISTS tg_messages;
DROP TABLE IF EXISTS tg_peers;
DROP TABLE IF EXISTS tg_accounts;
DROP TABLE IF EXISTS tg_app;
COMMIT;
