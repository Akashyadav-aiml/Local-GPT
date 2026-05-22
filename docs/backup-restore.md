# Backup & Restore — 4XBO Portal

## What gets backed up

| Component        | Why it matters                                                                              | Source path env       |
|------------------|---------------------------------------------------------------------------------------------|-----------------------|
| PostgreSQL DB    | Source of truth for chats, messages, auth, audit, HR, presence, locks, contacts.            | `DATABASE_URL` or `PGHOST/PGUSER/PGDATABASE` |
| `AUTH_DIR`       | Baileys multi-file auth (`creds.json`, signal keys). **Losing this requires re-scanning QR.** | `AUTH_DIR`            |
| `MEDIA_DIR`      | Downloaded chat media (images / video / audio / docs). Inbound files older than ~14 days cannot be re-fetched from WhatsApp. | `MEDIA_DIR`          |
| `DLQ_DIR` *(opt)*| Inbound WA messages whose DB write failed. Small unless DB has been down a while.           | `DLQ_DIR`             |
| `BACKUP_DIR`     | Where snapshots land + the `backup.log`.                                                    | `BACKUP_DIR`          |

The dump is one timestamped `tar.gz` per run, e.g. `4xbo-20260522T034500Z.tar.gz`. Retention defaults to **14 days** (`BACKUP_RETENTION_DAYS`).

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

The script reads `backend/.env` automatically (override via `ENV_FILE=/path/to/.env`). Required env: either `DATABASE_URL` (preferred) **or** `PGHOST`+`PGUSER`+`PGDATABASE` (+ `PGPASSWORD` if set). Optional: `AUTH_DIR`, `MEDIA_DIR`, `DLQ_DIR`, `BACKUP_DIR`, `BACKUP_RETENTION_DAYS`.

---

## Cron

Every 4 hours, with the script's own log appended to `/var/log/4xbo-backup.log`:

```cron
# /etc/cron.d/4xbo-backup
0 */4 * * * postgres /srv/4xbo/scripts/backup.sh >> /var/log/4xbo-backup.log 2>&1
```

If `postgres` user can't read `AUTH_DIR`/`MEDIA_DIR`, run as the app user instead and grant `pg_dump` access via `~/.pgpass`:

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
