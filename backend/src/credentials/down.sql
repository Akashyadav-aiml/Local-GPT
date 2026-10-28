-- Reverses initCredentialsSchema() in ./db.js and initVaultSchema() in
-- ./vault.js. Destroys every stored credential, vault login and the audit trail:
-- take a backup first (scripts/backup.sh).
--   psql "$DATABASE_URL" -f backend/src/credentials/down.sql
-- Also remove the app.use("/api/credentials") mount from server.js, or the
-- next boot recreates the tables.
BEGIN;
DROP TABLE IF EXISTS credential_vault_sessions;
DROP TABLE IF EXISTS credential_vault_accounts;
DROP TABLE IF EXISTS credential_audit_logs;
DROP TABLE IF EXISTS credential_version_fields;
DROP TABLE IF EXISTS credential_versions;
DROP TABLE IF EXISTS credential_fields;
DROP TABLE IF EXISTS credentials;
DROP TABLE IF EXISTS credential_projects;
COMMIT;
