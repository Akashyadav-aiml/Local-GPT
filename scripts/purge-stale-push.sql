-- ===========================================================================
-- purge-stale-push.sql
-- Clean up stale WEB-PUSH subscriptions left over from the domain migration
-- (151-243-101-134.nip.io -> chat.4xbo.com).
--
-- WHY THIS IS NEEDED
--   A web-push subscription is bound to the ORIGIN that registered the service
--   worker, but the DB only stores the push-service `endpoint` (fcm.googleapis
--   .com / *.push.services.mozilla.com / ...) -- the origin is NEVER recorded.
--   So you cannot filter by "nip.io" directly. The only reliable discriminator
--   is TIME: a nip.io row was created (and last seen) BEFORE the cutover; a
--   chat.4xbo.com row was created AFTER it. Different origin => different
--   service worker => different endpoint => a different row, so they never
--   collide and `created_at` of a nip.io row stays < cutover forever.
--
-- SAFETY CONTRACT
--   * Touches ONLY `push_subscriptions` (web push).
--   * NEVER touches `device_push_tokens` (Android / FCM) or any other table.
--   * DELETE-only. No CREATE / ALTER / DROP. Schema is untouched.
--   * Idempotent: re-running deletes nothing already gone.
--   * Default run = INSPECT ONLY (dry run). Deletes require -v confirm=yes.
--   * Each delete runs inside BEGIN/COMMIT.
--
-- USAGE  (run on the VPS, against the PRODUCTION database)
--   Inspect only (no writes):
--     psql "$DATABASE_URL" -f scripts/purge-stale-push.sql
--
--   Mode A (RECOMMENDED) -- delete rows created before the cutover:
--     # cutover epoch-ms, e.g.:  date -d '2026-05-27 00:00:00' +%s%3N
--     psql "$DATABASE_URL" -v mode=A -v cutover_ms=1748304000000 -f scripts/purge-stale-push.sql   # dry run
--     psql "$DATABASE_URL" -v mode=A -v cutover_ms=1748304000000 -v confirm=yes -f scripts/purge-stale-push.sql
--
--   Mode B -- delete ALL web-push subscriptions (force re-register):
--     psql "$DATABASE_URL" -v mode=B -f scripts/purge-stale-push.sql                 # dry run
--     psql "$DATABASE_URL" -v mode=B -v confirm=yes -f scripts/purge-stale-push.sql
--
-- ROLLBACK
--   Deleted subscriptions cannot be "restored" from the app -- the browser must
--   re-subscribe (a user re-enabling notifications). For a true rollback, snapshot
--   the table BEFORE running:
--     pg_dump "$DATABASE_URL" -t push_subscriptions --data-only > push_subs_backup.sql
--   Restore with:  psql "$DATABASE_URL" -f push_subs_backup.sql
-- ===========================================================================

\set ON_ERROR_STOP on

-- ---- defaults for optional variables (so :var is always defined) ----
\if :{?mode}
\else
  \set mode none
\endif
\if :{?confirm}
\else
  \set confirm no
\endif
\if :{?cutover_ms}
\else
  \set cutover_ms 0
\endif

\echo ''
\echo '================ push_subscriptions: INSPECTION ================'
SELECT count(*) AS total_web_push_subscriptions FROM push_subscriptions;

\echo ''
\echo '--- created_at distribution (per day) ---'
SELECT to_char(to_timestamp(created_at / 1000.0), 'YYYY-MM-DD') AS day,
       count(*)                                                 AS subs
FROM push_subscriptions
GROUP BY 1
ORDER BY 1;

\echo ''
\echo '--- 10 most-recent registrations (push_host is the relay, NOT your origin) ---'
SELECT id,
       user_id,
       split_part(endpoint, '/', 3)               AS push_host,
       left(coalesce(user_agent, ''), 50)         AS user_agent,
       to_timestamp(created_at / 1000.0)          AS created,
       to_timestamp(last_seen_at / 1000.0)        AS last_seen
FROM push_subscriptions
ORDER BY last_seen_at DESC
LIMIT 10;

-- ---- derive control-flow booleans from the passed variables ----
SELECT (:'mode' = 'A')      AS is_mode_a,
       (:'mode' = 'B')      AS is_mode_b,
       (:'confirm' = 'yes') AS do_commit,
       (:cutover_ms::bigint > 0) AS have_cutover
\gset

-- =========================== CLEANUP ===========================
\if :is_mode_a
  \echo ''
  \echo '======== MODE A: delete rows created BEFORE the cutover (stale nip.io) ========'
  \if :have_cutover
    \echo '--- rows that match (created_at < cutover_ms) ---'
    SELECT count(*) AS rows_matching_filter
    FROM push_subscriptions
    WHERE created_at < :cutover_ms::bigint;
    \if :do_commit
      BEGIN;
        DELETE FROM push_subscriptions WHERE created_at < :cutover_ms::bigint;
        SELECT count(*) AS remaining_after_delete FROM push_subscriptions;
      COMMIT;
      \echo '>>> MODE A delete COMMITTED.'
    \else
      \echo '>>> DRY RUN (no -v confirm=yes): nothing deleted. Count above = what WOULD be deleted.'
    \endif
  \else
    \echo '>>> ERROR: Mode A requires -v cutover_ms=<epoch-ms>. Aborting; nothing deleted.'
  \endif
\elif :is_mode_b
  \echo ''
  \echo '======== MODE B: delete ALL web-push subscriptions (force re-register) ========'
  \if :do_commit
    BEGIN;
      DELETE FROM push_subscriptions;
      SELECT count(*) AS remaining_after_delete FROM push_subscriptions;
    COMMIT;
    \echo '>>> MODE B delete COMMITTED (table emptied).'
  \else
    \echo '>>> DRY RUN (no -v confirm=yes): nothing deleted. Re-run with -v confirm=yes to wipe all rows.'
  \endif
\else
  \echo ''
  \echo 'No mode selected (inspection only). Re-run with -v mode=A -v cutover_ms=... or -v mode=B.'
\endif

\echo ''
\echo '================ DONE ================'
