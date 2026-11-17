-- Reverses initCredentialsSchema() in ./db.js and initVaultSchema() in
-- ./vault.js. Destroys every stored credential, vault login and the audit trail:
-- take a backup first (scripts/backup.sh).
--   psql "$DATABASE_URL" -f backend/src/credentials/down.sql
-- Also remove the app.use("/api/credentials") mount from server.js, or the
-- next boot recreates the tables.
--
-- Removing only the Authenticator feature (reverting its code but keeping
-- Credentials) needs just the block below: run it BEFORE the reverted code
-- boots, or re-adding credential_audit_action_chk without the otp_* actions
-- fails on the existing rows and stops the boot.
--   BEGIN;
--   DELETE FROM credential_audit_logs WHERE action LIKE 'otp\_%';
--   ALTER TABLE credential_audit_logs DROP COLUMN IF EXISTS authenticator_id;
--   DROP TABLE IF EXISTS credential_authenticators;
--   DROP TABLE IF EXISTS credential_authenticator_sections;
--   COMMIT;
--
-- Reverting only Share (the `otp_share` action, 2026-11-15) hits the same
-- CHECK. Keep the rows by relabelling them before the older code boots:
--   UPDATE credential_audit_logs
--      SET action = 'otp_copy', detail = coalesce(detail, '{}'::jsonb) || '{"shared": true}'
--    WHERE action = 'otp_share';
BEGIN;
DROP TABLE IF EXISTS credential_vault_sessions;
DROP TABLE IF EXISTS credential_vault_accounts;
DROP TABLE IF EXISTS credential_audit_logs;
DROP TABLE IF EXISTS credential_authenticators;
DROP TABLE IF EXISTS credential_authenticator_sections;
DROP TABLE IF EXISTS credential_version_fields;
DROP TABLE IF EXISTS credential_versions;
DROP TABLE IF EXISTS credential_fields;
DROP TABLE IF EXISTS credentials;
DROP TABLE IF EXISTS credential_projects;
COMMIT;
