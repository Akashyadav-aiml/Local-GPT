# 4XBO Portal — VPS Deployment Runbook

Target: Ubuntu 22.04 / Debian 12. Steps require sudo. Backend listens on `:4000`, frontend on `:3000`; TLS termination is by your reverse proxy (nginx / Caddy / Traefik).

---

## 0. Prerequisites

```bash
sudo apt update
sudo apt install -y curl ca-certificates build-essential git jq

# Node.js 22 (Baileys requires >=20 <23; the Meet Scheduler needs >=22.13: node:sqlite without a flag)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs

# PostgreSQL 14+ (or use a managed PG — Neon, Supabase, RDS)
sudo apt install -y postgresql postgresql-contrib

# PM2 globally
sudo npm install -g pm2

# Verify
node --version    # v22.13 or later
pm2 --version
psql --version
```

---

## 1. Provision persistent storage

```bash
sudo mkdir -p /srv/4xbo/{auth,media,dlq,uploads}
sudo mkdir -p /var/backups/4xbo

# Pick the user PM2 will run as (e.g. `4xbo` or `deploy`)
sudo useradd --system --create-home --shell /bin/bash 4xbo

sudo chown -R 4xbo:4xbo /srv/4xbo /var/backups/4xbo
sudo chmod 750 /srv/4xbo /srv/4xbo/auth /srv/4xbo/media /srv/4xbo/dlq /srv/4xbo/uploads
```

These paths are referenced in `backend/.env` as `AUTH_DIR`, `MEDIA_DIR`, `DLQ_DIR`, `UPLOAD_DIR`, `BACKUP_DIR`. Boot phase 1 refuses to start if any is missing or non-writable.

---

## 2. Provision PostgreSQL

```bash
sudo -u postgres psql <<'SQL'
CREATE USER portal WITH PASSWORD 'CHANGE_ME_STRONG';
CREATE DATABASE "4xbo_web"
  WITH ENCODING 'UTF8'
       TEMPLATE template0
       LC_COLLATE='C'
       LC_CTYPE='C'
       OWNER portal;
GRANT ALL PRIVILEGES ON DATABASE "4xbo_web" TO portal;
SQL
```

**UTF8 is mandatory.** Default Ubuntu installs are UTF8; double-check:

```bash
sudo -u postgres psql -c "SELECT pg_encoding_to_char(encoding) FROM pg_database WHERE datname='4xbo_web';"
# Expected: UTF8
```

Connection string for `.env`:

```
DATABASE_URL=postgres://portal:CHANGE_ME_STRONG@localhost:5432/4xbo_web
```

For managed PG with SSL: append `?sslmode=require`.

---

## 3. Deploy the application

```bash
sudo -u 4xbo bash <<'EOSU'
cd /srv
git clone <your-repo-url> 4xbo-app
cd 4xbo-app

# Install
npm --prefix backend  ci
npm --prefix frontend ci
npm --prefix "Meet Scheduler" ci

# Configure
cp backend/.env.example backend/.env
$EDITOR backend/.env   # fill DATABASE_URL, AUTH_PEPPER, BOOTSTRAP_ADMIN_PASSWORD, FRONTEND_ORIGIN, the MEET_ keys (§6a)

# Build frontend (PRODUCTION mode)
NODE_ENV=production npm --prefix frontend run build
EOSU
```

Required env vars (refuses to boot if missing): `AUTH_PEPPER` (≥32 chars), `DATABASE_URL`, `FRONTEND_ORIGIN`.

Recommended secret generation:

```bash
openssl rand -hex 32   # → AUTH_PEPPER
openssl rand -hex 32   # → AUTH_RECOVERY_SECRET (optional)
```

---

## 4. Start under PM2

```bash
sudo -u 4xbo bash <<'EOSU'
cd /srv/4xbo-app
pm2 start ecosystem.config.cjs
pm2 save
EOSU

# Configure PM2 to start on host reboot. Run the printed command as root.
pm2 startup systemd -u 4xbo --hp /home/4xbo
# Copy-paste the exact `sudo env PATH=...` command it prints and run it.
```

Verify:

```bash
sudo -u 4xbo pm2 list
# Expected: whatsapp-backend  online   ;  portal-frontend  online   ;  meet-scheduler  online
sudo -u 4xbo pm2 logs whatsapp-backend --lines 50 --nostream | grep -E "boot_dir_ready|boot_listening"
```

---

## 5. Log rotation

```bash
sudo -u 4xbo pm2 install pm2-logrotate
sudo -u 4xbo pm2 set pm2-logrotate:max_size 100M
sudo -u 4xbo pm2 set pm2-logrotate:retain 14
sudo -u 4xbo pm2 set pm2-logrotate:compress true
sudo -u 4xbo pm2 set pm2-logrotate:dateFormat YYYY-MM-DD_HH-mm-ss
sudo -u 4xbo pm2 set pm2-logrotate:rotateInterval '0 0 * * *'
```

This rotates `./logs/whatsapp-backend.{out,err}.log` and the frontend equivalents nightly, keeps 14 archives, gzips old ones.

---

## 6. Reverse proxy (Caddy example)

```caddy
portal.your-domain.example {
    encode zstd gzip

    # Same-origin proxy: /api, /media, /socket.io all hit the backend.
    handle_path /api/* {
        reverse_proxy localhost:4000
    }
    handle_path /media/* {
        reverse_proxy localhost:4000
    }
    handle /socket.io/* {
        reverse_proxy localhost:4000
    }

    # Everything else is the Next.js frontend.
    reverse_proxy localhost:3000
}
```

After enabling HTTPS the backend will set cookies as `SameSite=None; Secure` (NODE_ENV=production switches this — see `backend/src/auth/config.js`). Plain-HTTP localhost would silently drop these cookies; the proxy must terminate TLS.

---

## 6a. Meetings: the clients' address (meetings.4xbo.com)

The Meet Scheduler (PM2 app `meet-scheduler`, `127.0.0.1:3100`) is reached two ways:

- **The panel:** `https://chat.4xbo.com/meet`, through the frontend's `/meet` rewrite. Nothing to add to the proxy.
- **Clients:** booking links `https://meetings.4xbo.com/<link ending>-<key>` (for example `https://meetings.4xbo.com/akash-a6a7f34f15ba`), cancel links and every link in client emails. It is a host of its own, so clients never see `chat.4xbo.com`. Only the client pages answer there; `/admin` and the panel's API are 404.

1. **DNS** (4xbo.com's DNS is at GoDaddy): add an `A` record, name `meetings`, value = the server's IP (the one `chat.4xbo.com` points to).
2. **nginx** (`/etc/nginx/sites-available/meetings.4xbo.com`):

   ```nginx
   server {
       listen 80;
       server_name meetings.4xbo.com;

       location / {
           proxy_pass http://127.0.0.1:3100;
           proxy_http_version 1.1;
           proxy_set_header Host $host;
           proxy_set_header X-Forwarded-Host $host;
           proxy_set_header X-Forwarded-Proto $scheme;
           proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
       }
   }
   ```

   ```bash
   sudo ln -s /etc/nginx/sites-available/meetings.4xbo.com /etc/nginx/sites-enabled/
   sudo nginx -t && sudo systemctl reload nginx
   sudo certbot --nginx -d meetings.4xbo.com   # HTTPS, and http -> https
   ```

   Keep `Host $host`: the scheduler tells the clients' host from the portal by it. `X-Forwarded-For` keeps the booking rate limits per client. (Caddy: `meetings.4xbo.com { reverse_proxy localhost:3100 }`.)
3. **`backend/.env`**, then `sudo -u 4xbo pm2 restart meet-scheduler`:

   ```
   MEET_PUBLIC_BASE_URL=https://chat.4xbo.com/meet
   MEET_CLIENT_BASE_URL=https://meetings.4xbo.com
   ```

   The startup log then shows `Client links: https://meetings.4xbo.com/<link ending>-<key> (a host of their own; ...)`.
4. **Check:**

   ```bash
   curl -s https://meetings.4xbo.com/api/public/config                        # JSON
   curl -s -o /dev/null -w "%{http_code}\n" https://meetings.4xbo.com/admin   # 404
   ```

   Booking links in Meetings now read `https://meetings.4xbo.com/<link ending>-<key>`. Links sent earlier (`chat.4xbo.com/meet/book/...`, or `meetings.4xbo.com/<key>`) keep working. Google Cloud needs no change: Connect Google stays on `https://chat.4xbo.com/meet/auth/google/callback`.

---

## 7. Cron — backups

```bash
chmod +x /srv/4xbo-app/scripts/backup.sh

sudo tee /etc/cron.d/4xbo-backup <<'CRON'
# m h dom mon dow user  command
0 2 * * * 4xbo /srv/4xbo-app/scripts/backup.sh >> /var/log/4xbo-backup.log 2>&1
CRON

# Smoke test the script now (does not wait for cron):
sudo -u 4xbo ENV_FILE=/srv/4xbo-app/backend/.env /srv/4xbo-app/scripts/backup.sh
ls -lh /var/backups/4xbo/
```

For off-host shipping see `docs/backup-restore.md`.

---

## 8. Cron — media cleanup (optional)

```bash
sudo tee /etc/cron.d/4xbo-media-cleanup <<'CRON'
0 3 * * * 4xbo cd /srv/4xbo-app && npm run media:cleanup >> /var/log/4xbo-media-cleanup.log 2>&1
CRON
```

Sweeps `uploads/{images,videos,audio,documents}/*` older than `UPLOADS_TTL_DAYS` (default 30).

---

## 9. Verification

```bash
chmod +x /srv/4xbo-app/scripts/verify-production.sh
sudo -u 4xbo /srv/4xbo-app/scripts/verify-production.sh
```

Expected table (every row PASS):

```
CHECK                             STATE   NOTE
--------------------------------  ------  ----
/healthz reachable                PASS    200
/readyz ready                     PASS    db=true wa=true
PostgreSQL reachable              PASS
WhatsApp session                  PASS
PM2 whatsapp-backend online       PASS
PM2 portal-frontend online        PASS
Frontend reachable                PASS    HTTP 200
Socket.IO engine                  PASS    handshake accepted
CSP header                        PASS    default-src 'self'...
/media auth-gated                 PASS    401 without cookie
AUTH_DIR + creds                  PASS    1 session(s)
MEDIA_DIR writable                PASS    /srv/4xbo/media
DLQ empty                         PASS    0 pending
Backup bundle fresh               PASS    13h old: 4xbo-2026-05-22-0200.tar.gz
DLQ module integrity              PASS

RESULT: PASS (15/15)
```

A non-zero exit code from this script is a deploy-blocker. Wire it into your CI smoke step or post-deploy hook.

---

## 10. Operational commands

```bash
# Status
sudo -u 4xbo pm2 list
sudo -u 4xbo pm2 monit

# Tail logs
sudo -u 4xbo pm2 logs whatsapp-backend --lines 100
sudo -u 4xbo pm2 logs portal-frontend --lines 100

# Restart with zero downtime (frontend) / graceful shutdown (backend)
sudo -u 4xbo pm2 reload ecosystem.config.cjs

# Hard restart
sudo -u 4xbo pm2 restart whatsapp-backend

# Drain DLQ on-demand
sudo -u 4xbo node /srv/4xbo-app/scripts/dlq-recovery-test.mjs --full

# WhatsApp session controls — log in as admin then use the UI at
# https://portal.your-domain.example/admin/whatsapp-status

# Database psql
sudo -u 4xbo psql "$DATABASE_URL"
```

---

## 11. WhatsApp session lifecycle (operator notes)

| Scenario                                       | What the portal does                                                    |
|------------------------------------------------|-------------------------------------------------------------------------|
| Employee closes the browser                    | Socket.IO disconnects. **WhatsApp stays connected.** Watchdog keeps running. Locks the user held release after 90s. |
| Employee clicks Logout                         | Auth cookie cleared. Backend keeps Baileys connected — only the user's session ends. |
| Admin clicks "Disconnect WhatsApp"             | Baileys logs out cleanly. Auth dir + chats/messages purged. Re-pair via QR. |
| Backend process restart (PM2 reload / reboot)  | Phase 4 resumes every paired session from `AUTH_DIR/<id>/creds.json`. Phone never shows "device removed". |
| WhatsApp app on phone goes offline             | Reconnect loop kicks in with exponential backoff (2s → 60s + jitter). Restores when phone is back online. |
| Half-open socket (TCP alive, no traffic)       | Watchdog forces a fresh handshake after `WA_WATCHDOG_STALE_MS` (default 10min). |
| Long disconnect (>15min)                       | Admin dashboard fires a `wa_alert` toast + writes a row to `wa_connection_events`. |
| Postgres outage                                | Inbound messages divert to `DLQ_DIR/inbound.jsonl`. Periodic drain (5min default) replays once PG is back. |

---

## 12. Day-2 monitoring

Wire these to your alerting system (UptimeRobot, Better Stack, Datadog, etc.):

| Probe                       | URL / cmd                                  | Alert when                              |
|----------------------------|--------------------------------------------|-----------------------------------------|
| Liveness                    | `GET https://portal/healthz`               | `!= 200` for 2 consecutive checks       |
| Readiness                   | `GET https://portal/readyz`                | `!= 200` for 3 consecutive checks       |
| PM2 restart loop            | `pm2 jlist` → status `errored`             | any app errored                         |
| Backup freshness            | `find /var/backups/4xbo -name "4xbo-*.tar.gz" -mtime -1` | empty result (no bundle in 24h)     |
| DLQ depth                   | `wc -l < /srv/4xbo/dlq/inbound.jsonl`      | `> 0` for 30+ minutes                   |
| Disk free (MEDIA_DIR)       | `df -h /srv/4xbo`                          | `> 80% used`                            |

Server-side logs to grep on (pino JSON):

| Key                                  | Meaning                                                    |
|--------------------------------------|------------------------------------------------------------|
| `boot_listening`                     | Backend bound the port. Expect after every restart.        |
| `boot_resume_scheduled`              | Phase 4 restarted a paired session from on-disk creds.     |
| `wa_connected`                       | Baileys handshake completed. `attempt` shows backoff cost. |
| `wa_reconnect_scheduled`             | Backoff timer armed.                                       |
| `wa_watchdog_stale_forcing_reconnect`| Watchdog detected silence → forced reconnect.              |
| `LONG_DISCONNECT`                    | Idle > 15min. Pages someone via `wa_alert`.                |
| `dlq_message_written`                | One inbound message diverted (DB probably down).           |
| `dlq_drain_cycle`                    | Replay attempted. `replayed`+`failed`+`remaining` metrics. |
| `dlq_write_failed_critical`          | DLQ disk write itself failed — investigate immediately.    |

---

## 13. Smoke test after every deploy

```bash
# Idempotent: every assertion is a clean GET, no mutations.
/srv/4xbo-app/scripts/verify-production.sh
```

Treat any FAIL as a deploy-rollback signal.
