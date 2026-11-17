# High availability: automatic failover to a backup server

Status: **plan, not built.** First written 2026-11-16; the setup was chosen by the owner on 2026-11-17 and this file describes only that setup. Today the portal runs on **one** Linux VPS (`/root/4xbo-chat`, PM2, local Postgres). The goal:

- if the main server goes down, the backup server takes over **by itself**;
- **no QR pairing** and **no manual step**, in either direction;
- when the main server is back and has been healthy for 10 minutes, it **becomes main again by itself**.

Owner's short version (what to buy, which server does what, checklist): [`backup-server-guide.md`](backup-server-guide.md).

Read *Why it works this way* before changing anything. Phase 0 is useful even if the rest is never built.

---

## The chosen setup (owner, 2026-11-17)

| Part | Choice |
|---|---|
| **A: main** | The current UltaHost London VPS `srv172081545` (`151.243.101.134`) |
| **B: backup** | **DigitalOcean** Droplet, **London (LON1)**, Ubuntu 24.04: $24/mo (2 vCPU, 4 GB, 80 GB) or $48/mo (4 vCPU, 8 GB, 160 GB). A different provider, so B survives an UltaHost-wide outage |
| **C: vote** | The owner's **Windows RDP server**, running only **etcd** (inside WSL2 or Docker). It must meet the conditions in *Server C on the Windows RDP*; if it can't, a small Linux VPS replaces it |
| **Database** | Our own Postgres, replicated A ↔ B by **Patroni**, with **etcd** on A, B and C as the 2-of-3 vote and **HAProxy** on A and B in front of it |
| **Users** | **No Cloudflare.** DNS moves from GoDaddy to **DigitalOcean DNS** (free, API, 60 s TTL). The new leader points `chat.` and `meetings.4xbo.com` at itself. On top of that, **each server forwards requests to whichever server is the leader**, so a user whose DNS still points at the other server keeps working as long as that server is up |
| **Failback** | **Automatic** after A has been healthy and caught up for **10 minutes** |
| **Order** | Phase 0 now → code stages 1–4 on the single server → buy B → set up B and C → move the database (one planned window) → DNS → tests. Every code stage needs a go-ahead: they touch WhatsApp session handling (surgical mode in `CLAUDE.md`) |

```mermaid
flowchart LR
  U[Users, Android app, desktop app] --> DNS[DigitalOcean DNS<br/>chat. / meetings.4xbo.com<br/>TTL 60 s]
  DNS -->|normal| A[A: UltaHost London<br/>nginx · frontend · backend LEADER<br/>WhatsApp · Telegram · Meet Scheduler<br/>Postgres primary]
  DNS -.->|after a failover| B[B: DigitalOcean London<br/>nginx · frontend · backend STANDBY<br/>Postgres replica]
  A <-->|Postgres replication, file sync,<br/>request forwarding<br/>encrypted link| B
  C[C: Windows RDP<br/>etcd only] -.vote.- A
  C -.vote.- B
```

### The current server (server A)

From the login banner and the owner on 2026-11-17, plus a public IP lookup:

| | |
|---|---|
| IP | `151.243.101.134` (London; network AS21859 Zenlayer) |
| Provider | **UltaHost** (confirmed by the owner; the IP's reverse-DNS zone is `ns1.ultahost.com`) |
| OS | Ubuntu 24.04.4 LTS, kernel 6.8 |
| CPU / memory | 3 vCPU, 3.8 GiB RAM (about 1.4 GiB used, 2.4 GiB available), **no swap**. That matches UltaHost's **VPS Professional** plan (3 vCPU, 4 GB, 75 GB NVMe) `[INFERENCE from the specs: confirm the plan name in the UltaHost client area]` |
| Disk | 72 GB, 41 GB used (57%). WhatsApp media is only 1.3 GB and uploads 1.4 MB, so most of the 41 GB is something else (Postgres data, backups, logs, other apps): check before the database move |
| Pending | **"System restart required"**, 115 updates (9 security). The reboot is due anyway: do it as Phase 0's reboot test, at a quiet hour, after `pm2 startup` + `pm2 save` |
| DNS | `4xbo.com` is at GoDaddy (`chat.` and `meetings.` both point at this IP) |

---

## Why it works this way

1. **WhatsApp allows one connection per linked device.** Two backends with the same login fight ("stream replaced", code 440), which leads to logouts and a ban risk. So the backend is **active/standby**, never active/active: exactly one server (the *leader*) connects to WhatsApp. The **Telegram inbox** (`src/telegram/`) has the same rule: Telegram ends a session used from two places at once (`AUTH_KEY_DUPLICATED`). Its session, its app (`tg_app`) and its chats already live in Postgres (encrypted where secret), so Telegram needs no QR after a failover. But `telegramService.boot()`, the pairing and its health/DLQ timers must run **only on the leader**, and `TELEGRAM_MEDIA_DIR` (default `backend/media-telegram`) must be synced like media.
2. **Today a second backend doesn't back off, it fights.** A `connectionReplaced` (440) close is handled like any other drop: `_onConnectionUpdate` (`sessionManager.js` ~1834) calls `_scheduleReconnect()`. Two servers would keep throwing each other off. Stage 2 fixes this.
3. **The WhatsApp login must not live in files.** Today it is `backend/auth/` (`useMultiFileAuthState(this.authDir())`, `sessionManager.js` ~1341), and boot Phase 4 resumes only sessions whose `auth/<id>/creds.json` exists (`server.js` ~1244). The keys change on almost every message, so a copy on another server is always a little stale, and stale keys mean decryption failures or a new QR. **Fix: keep the login in Postgres**, which both servers share.
4. **Split-brain.** If two servers lose contact, neither can tell "the other is dead" from "the network between us broke". Both would take over, giving two WhatsApp connections and two databases that can't be merged. The **tie-breaker** is C: etcd runs on A, B and C, and only the side that reaches 2 of 3 may hold the Postgres primary. That is why C must not share a provider with A or B.
5. **Advisory locks are per Postgres server and are not replicated** (and a hot standby can grant them too). The leader lock is taken on the primary. If A's Postgres is demoted, A's backend must notice and stop, even if its lock connection survives: the lock heartbeat checks `pg_is_in_recovery()` as well as the connection.
6. **The app is single-node by design** in a few places. That stays fine, because only the leader's backend serves requests (the other server forwards to it):
   - rate limits (`src/middleware/rateLimit.js`, in memory);
   - presence (`src/presence/idle.js`);
   - Socket.IO rooms;
   - DLQ/outbox files in `backend/dlq/`;
   - Meet Scheduler's SQLite (`Meet Scheduler/data/scheduler.db`).
7. **The background jobs have no stop switch.** Phase 4 (`server.js` ~1234–1532) starts about a dozen `setInterval`s that nothing can stop. So a leader that loses the lock doesn't try to stop them one by one: it **exits** (`process.exit(1)`). The connection to WhatsApp and the DB lock die with the process, and PM2 starts it again as a standby. That is the *self-fence*.
8. **A logout must never wipe the shared database.** On 2026-11-16 a disconnect wiped this PC's whole WhatsApp history (chats 0, messages 0, contacts 0) in seconds. **Five** code paths delete a session's chats, messages and contacts:
   - `WhatsAppSession.destroy()` (`sessionManager.js` ~1572), which calls `purgeSessionData()`. It is reached from the admin **Disconnect** (`company-routes.js` ~347), `/api/whatsapp/repair` (`maintenance-routes.js` ~269) and the legacy session logout;
   - `SessionManager.destroy()` (~3968), when the session isn't running: the same entry points purge directly;
   - the identity-change guard (~1635): a different phone paired;
   - the `loggedOut` close handler (~1831);
   - the legacy `DELETE /api/wa/sessions/:sessionId` (`routes.js` ~177): after `destroy()` it deletes the `whatsapp_sessions` row, and the `ON DELETE CASCADE` foreign keys (`backend/db.js` ~331–340, plus three more tables) delete the rest.

   On one server that loses that server's data. With a backup server **both servers share the database**: a split-brain makes WhatsApp log the device out, and the `loggedOut` handler purges everything for both. **Before any backup server goes live**, logout and disconnect must keep the data, as the Telegram inbox already does (stage 1).
9. **DNS is cached.** Without Cloudflare, users are moved by changing the DNS record. Browsers, phones and internet providers keep the old address for the TTL (60 s) and some for longer. So each server forwards requests to the leader: while both servers are up (failback, planned switchover, deploys), nobody notices the DNS change. Only when a server is really dead do its users wait for the DNS cache to expire.

**Not possible:** a switch in 0 seconds. B may connect only after it is sure A is dead and not just slow, and that takes a few missed heartbeats. Tighter timing causes false switches on network hiccups, and each switch is itself a short break.

---

## How a failover and a failback go

```mermaid
sequenceDiagram
  participant D as DigitalOcean DNS
  participant A as Server A (main)
  participant B as Server B (backup)
  participant C as Server C (etcd vote)
  Note over A: Normal: A holds the Postgres primary and the leader lock, WhatsApp + Telegram connected. B forwards any request it gets to A
  A--xB: A dies (power, network, disk)
  B->>C: etcd: A's leader key expires (ttl 15 s)
  Note over B: Patroni promotes B's Postgres to primary
  Note over B: B's backend takes the leader lock, connects WhatsApp + Telegram from the login in Postgres (no QR)
  B->>D: ha-agent on B: point chat. and meetings. at B
  Note over D: Users reach B as their DNS cache expires (about 1–5 min)
  Note over A: A comes back: Patroni rejoins it as a replica (pg_rewind), backend waits as standby, A forwards requests to B
  Note over A: ha-agent on A: healthy + caught up for 10 min
  A->>B: patronictl switchover to A
  Note over B: B's Postgres becomes a replica, B's backend loses the lock and restarts as standby
  Note over A: A's backend takes the lock and connects WhatsApp + Telegram
  A->>D: ha-agent on A: point chat. and meetings. back at A
  Note over B: Users still on B's address are forwarded to A, so the failback costs only a few seconds
```

**One rule ties it together: the WhatsApp leader follows the Postgres primary.** A backend whose own server holds the primary takes the lock at once. A backend on the replica's server tries only after the lock has been free for 30 s (so a broken backend on the primary's server can't leave everyone without WhatsApp). Patroni and etcd decide where the primary is, so the 2-of-3 vote also decides which server talks to WhatsApp, and moving the primary (failover or switchover) moves WhatsApp with it.

**Switch time `[estimate]`:**

| Event | WhatsApp and Telegram | Users |
|---|---|---|
| A dies | Connected on B after about 20–30 s (Patroni's ttl 15 s + promotion + connect) | About **1–5 min** of "Reconnecting…" while DNS caches expire. Users whose DNS already points at B see only the 20–30 s |
| Failback, planned switchover, deploy (both servers up) | A few seconds | **A few seconds**: whichever server a user reaches forwards to the leader |

Nobody is signed out (sessions are DB rows).

---

## Phase 0: harden the single server (do now, no purchase)

Run on the VPS:

| Check | Command | Expected |
|---|---|---|
| Apps restart on crash | `pm2 list` | all `online`. `ecosystem.config.cjs` already has `autorestart: true` and `max_memory_restart` |
| Apps start after a reboot | `pm2 startup` (run the line it prints), then `pm2 save` | `pm2 resurrect` runs at boot |
| Postgres and nginx start after a reboot | `systemctl is-enabled postgresql nginx` | `enabled` (else `systemctl enable postgresql nginx`) |
| Swap (A has none: a memory spike kills a process instead of slowing down) | `fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile && echo '/swapfile none swap sw 0 0' >> /etc/fstab` | `free -h` shows 2.0Gi swap |
| Security updates | `apt list --upgradable`, then `apt upgrade` at a quiet hour | 9 security updates pending on 2026-11-17 |
| Reboot test (the banner says a restart is required) | `sudo reboot` at a quiet hour, wait about 1 min, open chat.4xbo.com | portal back, WhatsApp reconnects and Telegram shows Connected, **no QR** for either |
| You hear about downtime | free external monitor (UptimeRobot / Better Stack) on `https://chat.4xbo.com/healthz`, alert to phone or Telegram | alert within about 1 min |
| Backups actually happen | `tail /var/log/4xbo-backup.log` | recent success (`backup.sh` also tars `TELEGRAM_MEDIA_DIR`). **`backup.sh` never alerts on failure** |
| Backups survive losing the server | copy each `scripts/backup.sh` output off the box (another machine, S3, Backblaze) | off-site copy exists |
| Provider snapshots | turn on VPS backups/snapshots in the UltaHost panel | enabled |
| What uses the disk | `du -sh /var/lib/postgresql /var/backups /var/log /root/.pm2/logs /root/4xbo-chat /root/4XBO-WEBSITE /root/*.tar.gz 2>/dev/null` | known before the database move |

If the server dies completely before the backup server exists: rebuild from a snapshot or backup (`docs/backup-restore.md`). A recent `backend/auth/` in the backup means **no QR**. Manual, about 30–60 min.

---

## What to buy

Only **server B**. The vote runs on the owner's Windows RDP server, and DigitalOcean DNS is free.

| | What | Why |
|---|---|---|
| **Server B** | **DigitalOcean** Droplet, region **London (LON1)**, **Ubuntu 24.04 (LTS) x64**, Basic → Regular SSD: **$24/mo** (2 vCPU, 4 GB, 80 GB) or **$48/mo** (4 vCPU, 8 GB, 160 GB). SSH-key login, weekly backups on, monitoring on, hostname `4xbo-backup` | Same city as A (low latency for replication), different provider (survives an UltaHost outage). A has 3 vCPU / 3.8 GiB and uses 41 GB; the $24 size can be resized to $48 later without touching A |
| **DNS** | **DigitalOcean DNS** (Networking → Domains), free, in the same account | Has an API, so the new leader can update the records itself; 60 s TTL. GoDaddy's DNS is slow to change and its API is restricted |

Prices from 2026 price lists ([example](https://cloudpicked.com/digitalocean-droplets-review-en.html)); DigitalOcean charges the same in every region. Check the price shown before creating.

### Server C on the Windows RDP

etcd only: no portal, no database, no WhatsApp. All of these must be true:

1. It is **not at UltaHost** and **not at DigitalOcean** (one provider outage must never take two of the three votes).
2. It is **on 24/7** with a **fixed public IP** (not a home or office PC).
3. It can run **WSL2 or Docker**. etcd on Windows itself is experimental, so it runs inside Linux there. Which of the two (and how its ports reach WSL2: mirrored networking, or a Windows port proxy) depends on the Windows version.
4. Its firewall opens etcd's ports (2379 client, 2380 peer) **only** to A and B, or etcd listens only on the encrypted link (below).
5. Windows Update restarts it only in a **fixed maintenance window**, never at random. If C is restarting at the moment A dies, the failover waits until C is back (A and B alone are only 2 of 3 votes when one of them is the dead one).

If it fails any of these, use a small Linux VPS at a third provider instead (e.g. Hetzner Germany, about EUR 6/mo); nothing else in this plan changes.

### The encrypted link between A, B and C

A and B are at different providers with no private network, and C is a Windows machine elsewhere. Everything between them (etcd, Postgres replication, Patroni's REST API, file sync, request forwarding) goes over **WireGuard** (private addresses, e.g. `10.44.0.1` A, `.2` B, `.3` C), or over TLS where WireGuard can't reach (decided when C's Windows version is known). Nothing of this is open to the internet.

---

## Code changes, in stages

Every stage works on today's single server and ships on its own, in this order. Each one gets a PLAN / ROOT CAUSE / RISKS / EDGE CASES / ROLLBACK note and an approval before any code.

### Stage 1: logout and disconnect keep the data (do this first)

- **Root cause:** the five delete paths in *Why* (8).
- **Change:**
  - `WhatsAppSession.destroy()`, `SessionManager.destroy()` and the `loggedOut` handler: stop the socket and clear the Baileys login, but **don't** call `purgeSessionData()`. Chats, messages and contacts stay, as the Telegram Disconnect already does.
  - The legacy `DELETE /api/wa/sessions/:sessionId` (`routes.js`): stop deleting the `whatsapp_sessions` row (that row's FK cascade is a delete path too). Or remove the route if nothing calls it any more.
  - Wiping stored chats becomes a separate admin action, **Delete WhatsApp data**: refused while connected, the admin types the phone number to confirm (like "Delete Telegram data").
  - The identity-change guard keeps its purge (a different phone really is a different inbox), but first logs the row counts it is about to delete.
  - Every disconnect, repair and logout records who triggered it (`recordConnectionEvent` metadata: user id and action). The 2026-11-16 wipe left no trace of which button was pressed.
  - The `wa_alert` `dataLoss` field and the admin banner text change to "chats kept".
- **Edge cases:** re-pairing the **same** phone brings history sync rows that already exist (they dedupe on the message primary key); a **different** phone still purges (identity guard); a logout caused by WhatsApp itself (ban, split-brain) now keeps the data.
- **Rollback:** revert the commit. No schema change.

### Stage 2: never fight over the WhatsApp connection

- **Root cause:** *Why* (2): a `connectionReplaced` (440) close reconnects.
- **Change:** on 440, don't call `_scheduleReconnect()`. Log `wa_connection_replaced`, send the admins a `wa_alert`, and (after stage 4) self-fence. It also helps today: a dev copy started by mistake with the live login can't trigger a reconnect war.
- **Rollback:** revert. No schema change.

### Stage 3: the WhatsApp login in Postgres

- **Change:**
  - New table `wa_auth_state(session_id, kind, key_id, value, updated_at)`, PK `(session_id, kind, key_id)`, created in the WhatsApp `init*Schema` like every other table.
  - New `src/whatsapp/auth-store.js`, with the same shape as `useMultiFileAuthState`: `{ state: { creds, keys: { get, set } }, saveCreds }`. Values go through Baileys' `BufferJSON`, `keys.set` writes in one transaction, and the store is still wrapped by `makeCacheableSignalKeyStore`.
  - Switch `WA_AUTH_STORE=postgres|files` (default `files` until verified). During the change-over it **writes both** and reads from Postgres, so going back to `files` is instant and needs no QR.
  - **One-time import** of the current `backend/auth/` files on first boot with `postgres`, so the existing pairing is kept. The files stay as the rollback.
  - Update everything that reads the files: the boot resume (`server.js` ~1244 checks `creds.json`), `health-detector.js` (its `credsless_connected` check), `/api/whatsapp/repair` and the destroy paths (clear the rows, not a folder), and the `backup.sh` notes (the DB dump now holds the login).
- **Risk:** the highest of all stages: a mistake here means a QR re-scan. Hence the dual-write switch and a test that importing from files gives identical creds.
- **Rollback:** `WA_AUTH_STORE=files` + restart.

### Stage 4: the leader lock and the standby mode

- **Change:**
  - New `src/ha/leader.js`. One dedicated `pg.Client` (not the pool, `keepAlive: true`) runs `pg_try_advisory_lock(<constant>)`, retried every 2 s while standby. The *follow the primary* rule: try at once if the local Patroni says primary (`HA_PATRONI_URL`, e.g. `http://127.0.0.1:8008/primary`), otherwise only after the lock has been free for 30 s. Without `HA_PATRONI_URL` (today's single server) it tries at once.
  - Heartbeat every 2 s on that connection (statement timeout 3 s): the lock is still held **and** `pg_is_in_recovery()` is false. A failure → log `ha_fence` → `process.exit(1)`. PM2 restarts the process, which comes back as standby.
  - `server.js`: Phases 1–3 run as today on both servers. **Phase 4** (session resume, every background job, `telegramService.boot()`) waits for the lock.
  - On a standby, `/api/*` and the Socket.IO handshake answer **503 `standby`**, except `/healthz` and `/readyz`. Telegram pairing and every send are refused for free. Users never see these 503s once forwarding is on (stage 6): the forwarder skips a standby.
  - `/readyz` adds `leader: true|false` and returns 200 only on the leader (with WhatsApp up). `/healthz` stays plain liveness.
  - Requests may now pass through two proxies (the other server's nginx/HAProxy, then the leader's nginx): check Express `trust proxy` so the client IP in audit rows stays the real one.
  - Postgres (both servers): `tcp_keepalives_idle = 5`, `tcp_keepalives_interval = 2`, `tcp_keepalives_count = 3`, so a vanished leader's lock is freed in about 11 s.
- **Bonus on the single server:** a second backend started by mistake against the same database (e.g. the dev box with a copy of the prod `.env`) just waits as standby instead of connecting to WhatsApp.
- **Rollback:** revert. No schema change; the lock lives only while the process runs.

### Stage 5: deploys and switchover

- `pm2 restart whatsapp-backend` on a standby is harmless after stage 4 (it can't get the lock), so `scripts/deploy.sh` needs no special standby mode. Until stage 4 ships, **never run it on B**.
- New `scripts/ha-switchover.sh <a|b>`: runs `patronictl switchover --primary <current> --candidate <target> --force`. The WhatsApp leader follows the primary by itself, and the ha-agent updates DNS.
- **Deploying with no long break:** deploy B (standby, nobody notices) → switch over to B → deploy A (now standby) → the 10-minute failback moves it back to A. Two blips of a few seconds instead of a full restart; forwarding hides the DNS change.
- **Schema rule:** the new version boots against the shared DB while the old version still runs. Keep schema changes backward-compatible (add columns and tables now, drop them in a later release), and check boot-time rewrites (e.g. `retireWaitingFinance`) before each release.

### Stage 6: the ha-agent (DNS, forwarding, failback, leader-only jobs)

A small script, `scripts/ha-agent.sh`, run every 30 s by a systemd timer on A and B. It writes every action to `/var/log/4xbo-ha.log`.

- **DNS:** if the local `/readyz` says leader and `chat.` / `meetings.4xbo.com` don't point at this server, update both records through the DigitalOcean API (token in a root-only file, scoped to DNS write; never in the repo or logs).
- **Forwarding:** each server's nginx sends `/api`, `/media`, `/socket.io` and `/meet` to a local HAProxy front-end that checks both servers' `/readyz` over the encrypted link and forwards only to the leader. The frontend (`next start`) is stateless and runs on both servers.
- **Leader-only services:** if the local `/readyz` says leader, it starts `lsyncd` (file sync to the other server) and `meet-scheduler`; otherwise it stops them.
- **Failback (A only, `HA_PREFERRED=1`).** It runs the switchover back to A when **all** of these have held for **10 minutes in a row**:
  - A's Patroni member is a replica, state `streaming`, lag under 1 MB;
  - A's backend answers `/healthz`;
  - no switch happened in the last 30 minutes (stops flapping on a shaky server).
- **Certificates:** both servers get their own Let's Encrypt certificate for `chat.` and `meetings.4xbo.com` through the **DNS-01** challenge (`certbot-dns-digitalocean`), so B can renew while DNS points at A.

### Tests (before trusting it)

Automated (backend `node:test`, against a throwaway DB):
- two backends on one DB: only one takes the lock and connects;
- killing the leader's lock connection makes it exit;
- importing the login from files gives the same creds;
- a 440 close doesn't reconnect;
- logout and disconnect keep chats, messages and contacts.

---

## Server setup

Order:
1. Phase 0 on A.
2. Ship stages 1–4 on the single server, one at a time.
3. Buy B. Check C against *Server C on the Windows RDP*.
4. WireGuard between A, B and C.
5. Install B like A: same repo path (`/root/4xbo-chat`), same Node, PostgreSQL and nginx versions, same `backend/.env`, same nginx sites. PM2 may start everything: the backend waits as standby.
6. etcd on A, B and C (3 members).
7. Move Postgres into Patroni during a **planned window** (about 30–60 min of downtime `[estimate]`, at a quiet hour): `pg_dump` from today's Postgres, restore into the new Patroni primary on A, then add B as a replica. Taking over a live data dir is possible but riskier.
8. HAProxy on A and B, and `DATABASE_URL` pointing at `localhost:5000` on both.
9. Stages 5–6: switchover script, ha-agent, forwarding, file sync, certificates.
10. DNS: copy **every** record of `4xbo.com` from GoDaddy into DigitalOcean DNS (the website, `chat`, `meetings`, `www`, **MX / email**, TXT / SPF / DKIM / verification records), set TTL 60 s on `chat` and `meetings`, check them with `dig @ns1.digitalocean.com`, and only then switch the nameservers at GoDaddy to `ns1/ns2/ns3.digitalocean.com`. The domain stays registered at GoDaddy.
11. The test plan below, then the switch is live.

**Must be identical on A and B** (else logins and encrypted data break): `AUTH_PEPPER`, `CREDENTIALS_ENC_KEY`, `FACE_ENC_KEY`, `TELEGRAM_ENC_KEY` (it opens the Telegram session and the stored api_hash), `MEET_TOKEN_KEY`, and the rest of `backend/.env` (`TELEGRAM_ENABLED`, `DAILY_LOCK`, …). Never change these keys once data exists.

Patroni timing for a failover in about 15 s (Patroni requires `loop_wait + 2 × retry_timeout ≤ ttl`; that inequality is also what makes a cut-off old primary step down **before** the new one is promoted):

```yaml
# patroni.yml (excerpt; one per node, name/addresses differ; addresses are the WireGuard ones)
scope: 4xbo
name: a                      # b on server B
restapi: { listen: 10.44.0.1:8008, connect_address: 10.44.0.1:8008 }
etcd3: { hosts: 10.44.0.1:2379,10.44.0.2:2379,10.44.0.3:2379 }
bootstrap:
  dcs:
    ttl: 15
    loop_wait: 3
    retry_timeout: 5
    maximum_lag_on_failover: 1048576
    postgresql:
      use_pg_rewind: true    # a recovered old primary rejoins as a replica by itself
      parameters:
        tcp_keepalives_idle: 5
        tcp_keepalives_interval: 2
        tcp_keepalives_count: 3
postgresql:
  listen: 127.0.0.1,10.44.0.1:5432
  connect_address: 10.44.0.1:5432
  data_dir: /var/lib/postgresql/<ver>/main
  authentication:
    replication: { username: replicator, password: <STRONG> }
    superuser:   { username: postgres,   password: <STRONG> }
```

The database is created UTF8, as today (`CLAUDE.md` → Commands).

HAProxy on A and B (the app always connects to `localhost:5000`; Patroni's REST API says which node is primary):

```haproxy
listen pg_primary
    bind 127.0.0.1:5000
    option httpchk OPTIONS /primary
    http-check expect status 200
    default-server inter 2s fall 2 rise 2 on-marked-down shutdown-sessions
    server a 10.44.0.1:5432 check port 8008
    server b 10.44.0.2:5432 check port 8008
```

Data-loss window: asynchronous replication can lose the last moment of writes on a hard crash. `synchronous_mode: true` in Patroni brings that to zero, at the cost of slightly slower writes (A and B are both in London, 1–2 ms apart).

---

## Leader-only sync

Only the current leader pushes to the other server, so the sync direction follows leadership by itself (the ha-agent starts and stops it). It runs over the encrypted link.

| What | How | Note |
|---|---|---|
| `backend/media/`, `backend/uploads/`, `backend/dlq/` | `lsyncd` (rsync over SSH), **no deletes** for media | Persistent dirs are **repo-relative on the VPS** (`backend/…`), not `/srv/4xbo`. The outbox replays with the same message id, so an entry synced after it was already sent is delivered once |
| `backend/media-telegram/` (`TELEGRAM_MEDIA_DIR`) | `lsyncd`, **no deletes** | Telegram files. Kept outside `MEDIA_DIR` on purpose (the WhatsApp sweeper must not see them); sync it as its own folder |
| `Meet Scheduler/data/scheduler.db` | every minute: `sqlite3 scheduler.db ".backup /tmp/s.db"`, then rsync | Never rsync the live SQLite file. `meet-scheduler` runs only on the leader. At most about 1 min of new bookings is lost on a hard crash |

Media cleanup rules from `docs/backup-restore.md` still apply: never use an age-based `find -delete`.

---

## Test plan (before trusting it)

1. **Power off A** in the UltaHost panel. Expect WhatsApp and Telegram on B within about 30 s, the DNS records updated to B, users back within about 1–5 min, no QR, nobody signed out.
2. **Power A back on.** It must come back as standby, forward requests to B, and after 10 healthy minutes take over again, with only a few seconds of "Reconnecting…". **Two WhatsApp connections must never appear**: check `wa_connected` in both servers' logs, and that only one `wa_connected` follows each switch.
3. **Cut A off from B and C** (firewall rule on A). A must self-fence (`ha_fence` in its log) **before** B connects.
4. **Kill only Postgres on A.** The DB fails over, A's backend self-fences, B's connects.
5. **Restart C (the Windows RDP)** while A and B are fine. Nothing must switch.
6. **Deploy plus switchover** during traffic. Expect a few seconds of "Reconnecting…", no lost sends (check the outbox), and the frontend serving the new build.
7. **Send a message during a switch.** It is delivered once.
8. **Telegram:** after each switch, Telegram shows Connected on the new leader with no QR, a message sent to the company Telegram account during the switch appears once, and **two Telegram connections never appear** (only the leader logs `tg_connected`).
9. **Logout safety:** disconnect WhatsApp on the leader and check that chats, messages and contacts are still in the database.
10. **Flapping:** reboot A twice within 30 min. The failback must wait, not bounce.
11. **DNS and email:** after the nameserver move, the website, `chat`, `meetings` and email all still work.

---

## Not covered

- `4x-backoffice` (third PM2 app on A, `/root/4XBO-WEBSITE`) needs its own plan. Its DNS records move to DigitalOcean DNS with the rest, unchanged.
- The Android APK and desktop app load the live site, so they follow whichever server is main; no rebuild needed.
- A full **Cloudflare** outage doesn't matter here (Cloudflare isn't used). A **DigitalOcean DNS** outage would make the site unreachable by name, as a GoDaddy DNS outage would today.

## Words used here

- **Leader / standby:** the server that holds the lock and connects to WhatsApp, and the one waiting to take over.
- **Primary / replica:** the Postgres copy that takes writes, and the copy that follows it.
- **Tie-breaker / vote:** server C (the Windows RDP), the third etcd vote, so only one side can ever be main.
- **Split-brain:** both servers acting as main at once. The design exists to prevent it.
- **Self-fence:** a leader that loses the lock exits at once, which cuts its WhatsApp connection.
- **Failback:** the main server taking over again after it recovers.
- **Forwarding:** each server passing requests on to the leader, so the DNS change only matters when a server is really dead.
