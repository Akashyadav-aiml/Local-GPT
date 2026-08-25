# Backup & Restore — 4XBO Portal

## What gets backed up

| Component        | Why it matters                                                                              | Source path env       |
|------------------|---------------------------------------------------------------------------------------------|-----------------------|
| PostgreSQL DB    | Source of truth for chats, messages, auth, audit, HR, presence, locks, contacts.            | `DATABASE_URL` or `PGHOST/PGUSER/PGDATABASE` |
| `AUTH_DIR`       | Baileys multi-file auth (`creds.json`, signal keys). **Losing this requires re-scanning QR.** | `AUTH_DIR`            |
| `MEDIA_DIR`      | Downloaded chat media (images / video / audio / docs). Inbound files older than ~14 days cannot be re-fetched from WhatsApp. | `MEDIA_DIR`          |
| `DLQ_DIR` *(opt)*| Inbound WA messages whose DB write failed. Small unless DB has been down a while.           | `DLQ_DIR`             |
| `BACKUP_DIR`     | Where snapshots land + the `backup.log`.                                                    | `BACKUP_DIR`          |

The dump is one timestamped `tar.gz` per run, e.g. `4xbo-2026-08-25-0200.tar.gz`.

**Two flavours**, selected by `BACKUP_INCLUDE_MEDIA` (default `1`):

| Flavour | Contents | Bundle name | Typical size |
|---|---|---|---|
| Full (default) | db + auth + **media** + dlq | `4xbo-<TS>.tar.gz` | tracks `MEDIA_DIR` |
| No-media (`BACKUP_INCLUDE_MEDIA=0`) | db + auth + dlq | `4xbo-<TS>-nomedia.tar.gz` | ~1–2 MB |

Retention is swept **per flavour**, because they differ by orders of magnitude: `BACKUP_RETENTION_DAYS` (default 14) for no-media bundles, `BACKUP_MEDIA_RETENTION_DAYS` (default 90) for full ones, and full bundles are never pruned below `BACKUP_MEDIA_KEEP_MIN` (default 2) regardless of age. A bundle renamed so it no longer ends in `-HHMM.tar.gz` (e.g. `…-preprune-keep.tar.gz`) is invisible to the sweep — that is how you pin one snapshot indefinitely.

The script also **preflights free disk** (~2× the source size + 256 MB) and fails loudly *before* writing anything, and it removes its work dir on any exit path.

---

## Install (run on the VPS)

```bash
chmod +x /srv/4xbo/scripts/backup.sh

# Pick a non-Postgres-data dir. Recommended: /var/backups/4xbo
mkdir -p /var/backups/4xbo

# Sanity: run once interactively to confirm pg_dump + tar work
sudo -u postgres /srv/4xbo/scripts/backup.sh
ls -lh /var/backups/4xbo/
```

The script reads `backend/.env` automatically (override via `ENV_FILE=/path/to/.env`). Required env: either `DATABASE_URL` (preferred) **or** `PGHOST`+`PGUSER`+`PGDATABASE` (+ `PGPASSWORD` if set). Optional: `AUTH_DIR`, `MEDIA_DIR`, `DLQ_DIR`, `BACKUP_DIR`, `BACKUP_RETENTION_DAYS`, `BACKUP_MEDIA_RETENTION_DAYS`, `BACKUP_MEDIA_KEEP_MIN`, `BACKUP_INCLUDE_MEDIA`.

---

## Cron

**What the live VPS actually runs** (`/etc/cron.d/4xbo-backup`) — nightly full snapshot at 02:00 UTC, as root, with a 14-day media retention:

```cron
0 2 * * * root ENV_FILE=/root/4xbo-chat/backend/.env BACKUP_DIR=/var/backups/4xbo \
  BACKUP_MEDIA_RETENTION_DAYS=14 /root/4xbo-chat/scripts/backup.sh >> /var/log/4xbo-backup.log 2>&1
```

Note the paths: on the live host the persistent dirs are **repo-relative** (`/root/4xbo-chat/backend/{auth,media,dlq}`), not the `/srv/4xbo` layout the rest of this doc uses as an example.

If `MEDIA_DIR` ever grows back into the gigabytes, split it — nightly db-only, monthly full (the commented fallback is already in the cron file):

```cron
0 2 * * * root … BACKUP_INCLUDE_MEDIA=0 …/backup.sh >> /var/log/4xbo-backup.log 2>&1
0 3 1 * * root …                        …/backup.sh >> /var/log/4xbo-backup.log 2>&1
```

If a `postgres` user can't read `AUTH_DIR`/`MEDIA_DIR`, run as the app user instead and grant `pg_dump` access via `~/.pgpass`:

```ini
# ~/.pgpass   (chmod 600)
localhost:5432:4xbo_web:postgres:<password>
```

---

## Restore

### 1. Stop the app

```bash
pm2 stop whatsapp-sync portal-frontend
```

### 2. Unpack the bundle

```bash
cd /tmp
tar -xzf /var/backups/4xbo/4xbo-20260522T034500Z.tar.gz
# Creates /tmp/20260522T034500Z/{db.pgc,auth.tar.gz,media.tar.gz,dlq.tar.gz?}
cd 20260522T034500Z
```

### 3. Restore the database

```bash
# DESTRUCTIVE — drops the live DB and replaces it.
# Confirm BEFORE running on a host with a live tenant.
sudo -u postgres dropdb 4xbo_web
sudo -u postgres createdb 4xbo_web --encoding=UTF8 --template=template0 --lc-collate=C --lc-ctype=C
sudo -u postgres pg_restore --no-owner --no-acl --clean --if-exists \
    -d 4xbo_web db.pgc
```

`--clean --if-exists` makes the restore re-runnable. UTF8 template0 matters — see CLAUDE.md re: WIN1252 surrogate pair problems.

### 4. Restore AUTH_DIR (Baileys creds)

```bash
# Default location:
sudo systemctl stop pm2-<user>   # if PM2 is under systemd
rm -rf /srv/4xbo/backend/auth
sudo -u <app_user> tar -xzf auth.tar.gz -C /srv/4xbo/backend/
# OR if you mount AUTH_DIR elsewhere:
sudo -u <app_user> tar -xzf auth.tar.gz -C "$(dirname "$AUTH_DIR")"
```

### 5. Restore MEDIA_DIR

```bash
rm -rf /srv/4xbo/backend/media   # or your $MEDIA_DIR
sudo -u <app_user> tar -xzf media.tar.gz -C /srv/4xbo/backend/
```

### 6. Restore DLQ_DIR (if present)

```bash
[ -f dlq.tar.gz ] && sudo -u <app_user> tar -xzf dlq.tar.gz -C /srv/4xbo/backend/
```

### 7. Restart + verify

```bash
pm2 start ecosystem.config.cjs
curl -s http://localhost:4000/healthz   # should print { "ok": true }
curl -s http://localhost:4000/readyz    # should print { "ready": true, ... }
pm2 logs whatsapp-sync --lines 100 | grep -E "boot_listening|wa_connected|dlq_drain_cycle"
```

If `wa_connected` does NOT appear within ~60s the Baileys creds may be out of date — re-pair the phone via Admin → WhatsApp Status → "Refresh QR".

---

## Disaster recovery test (run quarterly)

1. Spin up a scratch VPS / VM.
2. Install the app from git, install postgres.
3. Copy the most recent `4xbo-*.tar.gz` over.
4. Follow steps 2-7 above.
5. Connect a browser, log in as admin, open the WhatsApp panel — chats + messages should appear without re-pair.
6. Send a test message; confirm it leaves the new instance and arrives on the original number.
7. Tear down the scratch host.

Record the restore timestamp in your runbook so we can prove RTO (recovery time objective).

---

## Off-host copy

Local snapshots only protect against application bugs and ransomware on a different host. For host-loss protection, ship `$BACKUP_DIR` to another location:

```bash
# Example: rclone to S3-compatible object storage every hour
0 * * * * rclone sync /var/backups/4xbo remote:4xbo-backups --max-age 30d
```

Or use the provider's snapshot tooling (Hetzner / DO / AWS RDS) in addition to this script. Two independent backup tiers is the bar.

---

## Incident: 2026-08-25 — backups silently stopped (disk full)

**Symptom.** `backup.log` ended with `FAIL: bundle tar failed 1`, five seconds into bundling. No alert fired; the last good snapshot was ~26 h old.

**Cause.** `MEDIA_DIR` had reached 6.1 GB, so each nightly bundle was ~5.7 GB. With `BACKUP_RETENTION_DAYS=14` the sweep pruned nothing (all bundles were younger than 14 d), 8 snapshots accumulated to 46 GB, and `/` hit 87 %. A full run needs **~2×** the source size at peak — the per-source tars in the work dir *plus* the bundle built from them — so it could no longer complete. The retention policy was arithmetically impossible on a 72 GB disk from the day media passed ~2.5 GB.

**Why the media was so big.** 5.28 GB of it was 43 `.zip` document attachments (five of them ~750 MB). More importantly, **2 500 of the 2 676 files on disk (6.0 GB) were orphans** — no `messages.media_url` row in either the live Neon DB or the local `4xbo_portal` DB pointed at them, a leftover of the 2026-08-17 database migration. Only 176 files (95 MB) were reachable by the running app.

**Fix applied.** Pruned to the 2 newest bundles; deleted the 2 500 orphans; added the preflight check, the work-dir trap, the per-flavour retention and `BACKUP_INCLUDE_MEDIA` to `backup.sh`; rewrote the cron file. A full snapshot went from **6.09 GB / ~5 min to 98 MB / 16 s**. `4xbo-2026-08-24-0200-preprune-keep.tar.gz` is pinned (renamed out of the sweep pattern) as the last copy of the purged media.

### Re-running the orphan check

Safe, read-only until the final `rm`. Compares what is on disk against what the DB can actually reach:

```bash
cd /root/4xbo-chat/backend/media
psql "$DATABASE_URL" -tAc "SELECT media_url FROM messages WHERE media_url IS NOT NULL;" \
  | sed 's#^/media/##' | sort -u > /tmp/referenced.txt
find . -type f -not -path './avatars/*' | sed 's#^\./##' | sort > /tmp/ondisk.txt

comm -13 /tmp/ondisk.txt /tmp/referenced.txt   # referenced but MISSING → broken bubbles; must be empty
comm -23 /tmp/ondisk.txt /tmp/referenced.txt   # orphans → safe to delete
```

Never substitute a plain age cutoff (`find -mtime +N -delete`) for this: it deletes *referenced* files whose messages are still live in the inbox, and those bytes cannot be re-fetched from WhatsApp past the ~14-day CDN TTL. Always keep `avatars/` — it is excluded above.
