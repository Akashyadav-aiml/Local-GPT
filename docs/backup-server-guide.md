# Backup server guide: what to buy, what each server does, how it joins the app

Written 2026-11-17 for the owner, for the setup the owner chose that day. The full technical plan (timings, configs, code stages, tests) is in [`high-availability.md`](high-availability.md). This file is the short version.

Status: **plan, not built.** Nothing switches automatically yet.

---

## The goal

- Today everything runs on **one** server (UltaHost, London). If it goes down, the portal is down.
- After this setup: if the main server goes down, the **backup server takes over by itself**. WhatsApp and Telegram reconnect on the backup within about 30 seconds, **without a QR scan**. Users get there after about **1–5 minutes** of "Reconnecting…" (their phones and browsers remember the old address for a short while). Nobody has to sign in again.
- When the main server comes back and has been healthy for **10 minutes**, it **becomes main again by itself**. That switch back costs users only a few seconds.

```mermaid
flowchart LR
  U[Users, Android app, desktop app] --> DNS[DigitalOcean DNS<br/>chat.4xbo.com points at the main server]
  DNS -->|normal| A[A: MAIN<br/>UltaHost London<br/>srv172081545]
  DNS -.->|if A is down| B[B: BACKUP<br/>DigitalOcean London]
  A <-->|database and files copied live,<br/>encrypted link| B
  C[C: VOTE<br/>your Windows RDP] -.- A
  C -.- B
```

---

## Which server does what

| Server | Status | What it does |
|---|---|---|
| **A: Main** | **You already have it**: UltaHost London, `srv172081545`, IP `151.243.101.134` | Runs everything, as today: WhatsApp, Telegram, the portal, Meetings and the database |
| **B: Backup** | **Buy**: DigitalOcean, London | Holds a live copy of the database and files, and waits. Takes over only when A is down, and hands back to A once A has been healthy for 10 minutes. While it waits, it passes any user who reaches it on to A |
| **C: Vote** | **You already have it**: your Windows RDP server | Runs only a small voting program (etcd). When A and B can't see each other, C's vote decides which one is main, so **two servers are never main at once** (two servers on one WhatsApp number would fight: logout or ban risk). No portal, no database, no WhatsApp on it |
| **DNS** | **Free**: DigitalOcean DNS, same account as B | Tells users' phones and browsers where `chat.4xbo.com` and `meetings.4xbo.com` are. The server that becomes main updates it itself |

No Cloudflare, no Hetzner, no second UltaHost server.

---

## What to buy

Only **one** thing: **server B**.

### Server B: DigitalOcean Droplet

[digitalocean.com](https://www.digitalocean.com) → sign up → **Create → Droplets**:

```
Region:            London (LON1)
Image:             Ubuntu 24.04 (LTS) x64
Droplet type:      Basic -> Regular (SSD)
Size:              $24/mo: 2 vCPU, 4 GB RAM, 80 GB SSD     (minimum, works)
                   $48/mo: 4 vCPU, 8 GB RAM, 160 GB SSD    (recommended, more room)
Authentication:    SSH key (not a password)
Backups:           ON (weekly; about 20% extra [check the price shown])
Monitoring:        ON (free)
Hostname:          4xbo-backup
```

- Why these sizes: A has 3 CPU and 4 GB and uses about 41 GB of disk. B has to run everything alone when A is down.
- The $24 size can be resized to $48 later from the panel in a few minutes, without touching A.
- Prices from 2026 price lists ([example](https://cloudpicked.com/digitalocean-droplets-review-en.html)); DigitalOcean charges the same in every region. Check the price shown before creating.

### DNS: DigitalOcean DNS (free)

In the same DigitalOcean account: **Networking → Domains → add `4xbo.com`**.

**Don't change the nameservers at GoDaddy yet.** That is a later step, done together, after every existing record has been copied: the website, `www`, `chat`, `meetings`, and especially **email (MX)** and the TXT records. Switching too early can stop the website or email. The domain itself stays registered at GoDaddy.

### Monthly cost

| Item | Per month |
|---|---|
| Server A (you already pay this) | unchanged |
| Server B: DigitalOcean | **$24 or $48** (+ about 20% for backups) |
| DigitalOcean DNS | free |
| Windows RDP (you already have it) | $0 extra |

---

## The Windows RDP server as the vote

All of these must be true:

1. It is **not at UltaHost** and **not at DigitalOcean**. If one provider's outage took two of the three servers, there would be no majority left to decide.
2. It is **on 24/7** with a **fixed public IP** (not a home or office PC).
3. It can run **WSL2 or Docker**. The voting program is only experimental on Windows itself, so it runs inside Linux on that machine.
4. Ports **2379 and 2380** are open **only** to A and B (or only on the encrypted link).
5. Windows Update restarts it only at a **fixed maintenance time**, never at random. If it happens to be restarting at the very moment A dies, the switch to B waits until it is back.

If it can't meet these, a small Linux server at a third provider (about EUR 6/month) takes its place. Nothing else changes.

---

## Right after buying

1. **Don't install anything** on B, and don't copy anything from A to it.
2. **Send the developer** (never passwords, never API tokens, never the GoDaddy login):

| | Send |
|---|---|
| **Server B** | Its public IPv4 |
| **Windows RDP** | Provider, city/country, Windows version (e.g. Windows Server 2022), on 24/7 or not, what else runs on it (e.g. MT5 terminals), its public IPv4 |
| **GoDaddy** | A screenshot of the current DNS records for `4xbo.com` |

---

## How the servers join the application

The app's code is the same on every server. The servers are connected through settings and a few helper programs, in this order:

| Step | What happens | Who |
|---|---|---|
| **0. Harden A (now)** | Add 2 GB swap, make the apps start by themselves after a reboot (`pm2 startup` + `pm2 save`), install the 9 security updates and reboot at a quiet hour, set up a downtime alert and off-site backups. Commands: [`high-availability.md`](high-availability.md) → Phase 0 | Owner runs, developer checks |
| **1. Make the app ready for two servers** | Code stages 1–4, each approved before it goes live:<br/>1. Disconnect/logout **keeps** the chats (today it deletes them)<br/>2. Two servers never fight over the WhatsApp connection<br/>3. The WhatsApp login is stored in the **database**, so B can use it without a QR<br/>4. Only the **leader** server may connect to WhatsApp; the other one waits | Developer |
| **2. Encrypted link** | A private, encrypted link (WireGuard) between A, B and the Windows RDP. Everything between the servers goes through it; nothing is opened to the internet | Developer writes the steps, owner runs them (or gives access) |
| **3. Set up B like A** | Same Node, PostgreSQL, nginx and PM2. Repo copied to `/root/4xbo-chat`, `backend/.env` copied **exactly** (same secret keys, or logins and encrypted data break), same nginx sites. B's app starts but **waits** while A is alive | Developer writes the steps, owner runs them (or gives access) |
| **4. The vote and the database** | etcd on A, B and the Windows RDP (the vote). Patroni on A and B (keeps B's database a live copy and promotes it if A dies). HAProxy on A and B (the app connects to `localhost:5000`, which always reaches the main database). In `.env` only `DATABASE_URL` changes. Moving today's database into this setup takes **one planned 30–60 min window** at a quiet hour | Developer + owner |
| **5. Switching and file copy** | A small helper on A and B: updates the DNS when a server becomes main, passes users on to the main server, copies media, uploads, Telegram files and Meetings data to the backup, and switches back to A after 10 healthy minutes | Developer |
| **6. DNS** | Copy every `4xbo.com` record from GoDaddy into DigitalOcean DNS, check them, then switch GoDaddy's nameservers to DigitalOcean. The Android and desktop apps need no update | Owner + developer together |
| **7. Test** | Switch A off in the UltaHost panel: B must take over with no QR and nobody signed out. Switch A on: after 10 healthy minutes A must be main again. Email and the website must still work. The full test list is in [`high-availability.md`](high-availability.md) | Developer + owner |

---

## Rules until the setup is finished

- **Never** start the portal on B with a copy of A's WhatsApp login (`backend/auth/`) or `.env`. Two servers on one WhatsApp number fight: logout or ban risk. The same goes for Telegram.
- **Never** run `scripts/deploy.sh` on B before code stage 4 is live. It would start a second WhatsApp connection.
- Until stage 1 is live, **don't press Disconnect** on WhatsApp in the portal unless you mean to delete all chats: today it deletes the chats, messages and contacts.
- **Don't change GoDaddy's nameservers** before every record has been copied to DigitalOcean DNS.

---

## Checklist

- [ ] Phase 0 on A: swap, `pm2 startup` + `pm2 save`, updates + reboot test, downtime alert, off-site backups, disk check
- [ ] Buy B: DigitalOcean Droplet, London (LON1), Ubuntu 24.04, $24 or $48
- [ ] Add `4xbo.com` in DigitalOcean DNS (nameservers not switched yet)
- [ ] Windows RDP checked against the five conditions
- [ ] Send the developer B's IP, the Windows RDP details and a screenshot of the GoDaddy DNS records
- [ ] Code stages 1–4 approved and live
- [ ] Encrypted link between A, B and the Windows RDP
- [ ] B set up, vote + database connected, file copy running
- [ ] DNS records copied and nameservers switched
- [ ] Failover and failback tested
