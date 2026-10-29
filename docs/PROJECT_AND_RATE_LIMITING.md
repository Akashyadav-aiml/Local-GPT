# 4XBO Portal — What This Project Is, and Every Limit In It

Written as the source material for a rate-limiting guide. Everything below was
read out of the code, not from memory — file and line references are given so
each number can be re-checked. Verified against the working tree on
**2026-08-23**.

---

## Part 1 — What this project is

**4XBO Portal** is an internal operations portal whose core is a **shared
company WhatsApp inbox**. One WhatsApp number is paired to the backend; every
employee works that single inbox together, with a support-CRM layer on top.

| Layer | Technology |
|---|---|
| Frontend | Next.js 14 (App Router), React 18, TypeScript, Tailwind |
| Backend | Node 20, Express 4, Socket.IO, Baileys 7 (`@whiskeysockets/baileys`) |
| Database | PostgreSQL 14+ (no ORM, no migration tool) |
| Process manager | PM2, single-instance fork |
| Native shells | Capacitor (Android APK), Tauri v2 (Windows desktop) |

### The defining constraint

**One paired WhatsApp number, one backend process.** Almost every limit in this
document exists because of that sentence. The number is a real WhatsApp account
that WhatsApp can ban for behaving like a bot, and there is no second instance
to absorb load. Multiple writers would also corrupt the Baileys credential
files.

That is why the system is full of *pacing* rather than *scaling*.

### What's in the box

- **Shared WhatsApp inbox** — Baileys-driven, persists 24×7 independently of
  whether any browser is open.
- **Support CRM** — claim/unclaim/assign, status (`open|in_progress|resolved|closed`),
  tags, bulk actions, per-chat mute/pin/archive, customer profiles, canned replies.
- **Multi-agent collaboration** — advisory chat locks (90s TTL), internal notes,
  @mentions between teammates, live "who is viewing/typing" presence.
- **Auth & RBAC** — bcrypt + server pepper, httpOnly session cookie, CSRF
  double-submit, roles `admin` / `operator` / employee, audit log.
- **Notifications** — three fan-out channels (Socket.IO in-app, Web Push,
  Android FCM) behind one shared gate.
- **Forex News broadcaster** — scrapes an economic calendar and broadcasts to
  WhatsApp groups on a daily schedule.
- **Issues board** — self-contained internal tracker.
- **Observability** — structured pino logs with a documented key contract,
  admin health endpoints, connection-event audit trail.

### Durability model

Three append-only safety nets, all JSONL on disk:

| Mechanism | File | Catches |
|---|---|---|
| **DLQ** | `$DLQ_DIR/inbound.jsonl` | inbound messages that failed to persist (DB down) |
| **Outbox** | `$DLQ_DIR/outbox.jsonl` | outbound sends that couldn't reach the socket |
| **Dead-letter** | `*.dead.jsonl` | entries that exhausted their retry budget |

PostgreSQL is the source of truth; Socket.IO is only a realtime nudge. The
frontend always rehydrates from REST and never trusts websocket history.

---

## Part 2 — Rate limiting

### 2.1 The HTTP limiter

**`backend/src/middleware/rateLimit.js`** — a **token bucket**, in-process.

```js
rateLimit({ capacity, refillPerSec, scope })
```

- `capacity` — max burst. The bucket starts full.
- `refillPerSec` — steady-state rate. Tokens accrue continuously (fractional),
  not in discrete ticks.
- `scope` — namespace prefix so different routes never share a bucket.

**Key derivation** (`clientKey`): `u:<userId>` when authenticated, else
`ip:<clientIp>`. The IP comes from Express `req.ip`, which respects
`app.set("trust proxy", TRUST_PROXY)` (`server.js:143`, default `1`).

> **Guide note:** because the key prefers `userId`, limits are **per employee**,
> not per browser tab or device. One agent on three devices shares one bucket.
> Unauthenticated traffic falls back to per-IP, which behind a proxy is only as
> correct as `TRUST_PROXY`.

**Rejection shape** — every limiter returns the same thing:

```
HTTP 429
Retry-After: <seconds>          ← integer header
{ "error": "rate limited", "retryAfter": <seconds> }
```

`retryAfter = ceil((1 - tokens) / refillPerSec)` — the time until one whole
token exists.

**Memory** — buckets live in a `Map`, swept every 60s, evicting anything idle
for 10 minutes. The sweep timer is `unref()`d so it never holds the process open.

**The scaling caveat, stated in the code itself:** this is *in-process*. It is
correct for the single-node PM2 deployment and would need a Redis-backed store
(`rate-limit-redis` / `ioredis`) before running two instances. Today that's
fine, because the Baileys constraint forbids a second instance anyway.

### 2.2 Every limiter in the system

| Scope | Capacity | Refill | Effective rate | Applied to |
|---|---|---|---|---|
| `send` | **20** | **5/s** | 20 burst, then 5/s | all 9 outbound WhatsApp routes |
| `wa-chat-search` | 20 | 4/s | 20 burst, then 4/s | in-chat message search + date jump |
| `wa-search` | 6 | 1/s | 6 burst, then 1/s | global cross-chat search |
| `wa-name-repair` | **1** | **1/120s** | 1 per 2 minutes | historical sender-name backfill |
| `wa-maint` | **1** | **1/`WA_MAINT_COOLDOWN_S`** (900 s) | 1 per 15 minutes, one shared bucket | `/api/whatsapp/{resync,recover}` + `POST /api/wa/company/{sync,recover-missing}` (all admin-only + CSRF; the limiter runs before CSRF, so a CSRF failure still spends the token) |
| `news-refresh` | **3** | **1/60s** | 3 burst, then 1/min | `POST /api/news/refresh` (manual calendar scrape) |
| `ai-improve` | 10 | 0.2/s | 10 burst, then 1 per 5 s | `POST /api/ai/improve` (paid Claude API call; also capped at 2000 chars / 4096 output tokens / 15 s) |
| `cred-reveal` | 30 | 0.5/s | 30 burst, then 1 per 2 s | `GET /api/credentials/:id` and `GET /api/credentials/:id/versions/:versionId` (return decrypted client passwords) |
| `cred-audit` | 60 | 1/s | 60 burst, then 1/s | `POST /api/credentials/:id/audit` (browser-reported reveal / copy) |
| `cred-vault-login` | 10 | 0.1/s | 10 burst, then 1 per 10 s | `POST /api/credentials/vault/{enroll,verify,unlock}`; on top, 5 wrong codes lock the vault login for 15 min |
| `cred-export` | 5 | 1/60s | 5 burst, then 1/min | `POST /api/credentials/export` (whole-vault PDF; also needs a fresh authenticator code) |
| `cred-project-delete` | 5 | 1/60s | 5 burst, then 1/min | `DELETE /api/credentials/projects/:projectId` (Credentials admin + fresh authenticator code) |

**`send` covers** (`company-routes.js`): `POST /send/text`, `/send/media`,
`/send/retry`, `/send/voice`, `/send/contact`, `/send/location`,
`/messages/:chatId/:msgId/react`, `/edit`, `/forward`. Two more in `server.js`
(the legacy per-user session routes) share the same `send` scope, so a user
cannot double their budget by using the legacy surface.

Defaults are env-tunable: `SEND_RATE_CAPACITY` (20),
`SEND_RATE_REFILL_PER_SEC` (5) — `company-routes.js:98-99`.

> **Guide note — why the maintenance limiters are so brutal.** `wa-maint` is
> `capacity: 1, refillPerSec: 1/WA_MAINT_COOLDOWN_S` (default 900 s): *one call
> every 15 minutes, no burst*, raised from 120 s on 2026-08-17 after a resync
> caused a multi-hour outage. These routes fan out `fetchMessageHistory` calls
> to WhatsApp; click-spamming them would look exactly like an abusive client.
> They are also **admin-only** (`requireRole("admin")` + CSRF), and the Sync &
> Recovery menu item and page are hidden from everyone else. `wa-name-repair`
> stays at 1 per 120 s.

### 2.3 The client cooperates with the limiter

`frontend/components/ChatPanel.tsx` — `uploadOneFile`, `MAX_RATE_RETRIES = 8`.

On a **429**, the client reads `retryAfter` from the response body, waits
`clamp(500ms, (retryAfter + 0.3s), 30s)`, and **retries the same file**, up to 8
times. It does not surface an error.

This is what makes a 30-image paste work: the batch self-paces against the
bucket instead of failing. The `+0.3s` padding avoids re-arriving in the same
millisecond the token appears.

> **Guide note:** this is the pattern to document as "how a client should treat
> our 429" — honour `Retry-After`, jitter slightly past it, bound the retries,
> and only fail loudly when the budget is exhausted.

### 2.4 Login lockout (a different mechanism)

`backend/src/auth/lockout.js` — **database-backed**, not the token bucket,
because it must survive a restart and be shared across the account.

| Constant | Value | Meaning |
|---|---|---|
| `RATE_WINDOW_MS` / `RATE_MAX` | 60s / **5** | max 5 attempts per minute, by username AND by IP |
| `WINDOW_MS` / `THRESHOLD` | 15 min / **10** | 10 failures in 15 min triggers lockout |
| `COOLOFF_MS` | 15 min | duration of the lockout |

Two independent counters (`byUser`, `byIp`) — tripping *either* blocks. Attempts
are rows in `auth_login_attempts`, retained per `AUDIT_RETENTION_DAYS`.

### 2.5 Notification throttle

`src/notifications/push.js:190` and `src/notifications/fcm.js:201` — identical
`THROTTLE_WINDOW_MS = 15_000`.

Keyed by **`(userId, chatId)`**: at most **one OS push per user per chat per
15 seconds**. A burst of 10 messages in one conversation produces one lock-screen
ping, not ten. Logs `push_throttled` / `fcm_throttled`.

The map is swept on an interval at `4 × THROTTLE_WINDOW_MS`.

> **Guide note — the deliberate asymmetry.** This throttle applies **only to the
> OS-push channels**. The in-app Socket.IO `new_notification` emit is *never*
> throttled or gated server-side, so every open tab chimes consistently; the
> frontend decides whether to actually play a sound. Documenting this asymmetry
> matters — it looks like an inconsistency and is in fact the design.

### 2.5a Outbound throttle — the calendar feed

The only place this system calls **out** to a third party, and the only limit
here that is not about protecting us. It protects Forex Factory from us.

`backend/src/news/service.js` + the throttle columns on `news_sources`.

| Knob | Default | Env |
|---|---|---|
| Minimum gap between fetches | 5 min | `NEWS_MIN_FETCH_INTERVAL_MS` |
| Backoff base after a rejection | 60s | `NEWS_FETCH_BACKOFF_MS` |
| Backoff ceiling | 30 min | `NEWS_FETCH_MAX_BACKOFF_MS` |

Three properties matter:

1. **State is persisted, not in-memory.** `last_fetch_at`, `cooldown_until` and
   `fail_streak` live on the `news_sources` row. This is the whole point: the
   thing that actually earned us `HTTP 429`s was **process restarts** — every
   boot fires a warm scrape, so a `node --watch` session, a crash loop or a
   deploy issues one request per restart, and a module-level cooldown resets
   right along with the process.
2. **The attempt is stamped BEFORE the request.** A crash mid-fetch still
   consumes the budget; otherwise a crash loop is an unthrottled loop.
3. **A 429 is never retried inline.** `fetchJson` used to sleep 1.5s and fire
   again, doubling the request count against a server that had just asked us to
   slow down. It now breaks out, honours `Retry-After` when supplied, and falls
   back to exponential backoff.

Log keys: `news_fetch_throttled` (with `reason: cooldown | min_interval` and the
remaining `waitMs`), and `news_fetch_failed` now carries `status`, `streak` and
`cooldownMs`.

> **Guide note.** This is the clearest example in the codebase of the difference
> between a rate limiter and a throttle. The `news-refresh` bucket caps how
> often a *human* may ask; the persisted cooldown caps how often we may *call
> out*, regardless of who asked or how many times the process restarted. Both
> were needed — the bucket alone would not have prevented the 429s, because
> restarts never went through the route at all.

### 2.6 Backoff and retry budgets

Not rate limits, but the same family — they bound how hard the system retries.

| Mechanism | Base | Max | Budget | Where |
|---|---|---|---|---|
| **Outbox send retry** | 2s | 60s, ±20% jitter | 8 attempts or 24h | `outbox.js` |
| **WhatsApp reconnect** | 2s | 60s, jitter | unbounded | `sessionManager.js` |
| **DLQ replay** | every 5 min | — | 50 attempts or 30 days | `dlq.js` |

Both dead-letter on exhaustion rather than retrying forever.

An outbox entry for a **disconnected** session is skipped **without burning an
attempt** — a multi-hour outage must not exhaust the retry budget before a
single real send was tried.

### 2.7 Concurrency caps (parallelism, not rate)

| Cap | Value | Where |
|---|---|---|
| Media downloads in flight, per session | **3** | `media.js:57` |
| Avatar fetches in flight, per session | **3** | `avatars.js:41` |
| Presence subscriptions on connect | **50** | `WA_PRESENCE_SUBS_MAX` |
| News broadcast spacing | **600ms** between groups | `NEWS_SEND_SPACING_MS` |

Both media and avatar queues also de-duplicate in-flight work through a `Map`,
so ten viewers opening the same image trigger one download.

The news spacing exists so a multi-group broadcast **cannot starve live agent
replies** — both share the one `send` budget against the one paired number.

### 2.8 Payload size limits

| Limit | Default | Env |
|---|---|---|
| JSON body | 1 MB | `JSON_BODY_LIMIT` |
| File upload | **200 MB** | `UPLOAD_MAX_BYTES` |
| Search query | 200 chars | hard-coded |
| Search page size | 30, max 100 | `limit` param, clamped |

> Upload was raised from 25 MB. The route buffers the whole file in memory
> (`fsp.readFile`), so this is a **RAM-per-concurrent-send ceiling**, not an
> arbitrary number — going much higher wants a streaming upload instead.

---

## Part 3 — Writing the guide: the through-line

If the guide needs one organising idea, it is this:

> **Every limit in this system protects one of three things: the WhatsApp
> account, the single Node process, or the single Postgres.**

Sorted that way:

**Protecting someone else's service** (politeness, and staying unblocked)
The persisted calendar-feed cooldown and the `news-refresh` bucket.

**Protecting the AI bill** (every call is paid)
The `ai-improve` bucket plus the draft-length, output-token and timeout caps.

**Protecting the WhatsApp account** (ban risk — the existential one)
`send` bucket · maintenance limiters · news send spacing · media/avatar
concurrency · presence subscription cap · outbox backoff.

**Protecting the Node process** (memory, event loop)
`JSON_BODY_LIMIT` · `UPLOAD_MAX_BYTES` · bucket sweep · throttle-map sweep ·
LID cache eviction.

**Protecting Postgres** (query cost)
Search limiters · search page size · `PG_POOL_MAX` · `PG_STATEMENT_TIMEOUT_MS`.

**Protecting users from each other / from attackers**
Login lockout · CSRF · notification throttle.

### Three things worth calling out explicitly

1. **Limits are per-user, not per-device.** The bucket key prefers `userId`.
2. **The 429 contract is uniform.** Same status, same `Retry-After` header, same
   body shape, from every limiter. A client needs to handle exactly one case.
3. **The limiter is single-node by design and says so in its own header
   comment.** That is not technical debt to hide — it is a consequence of the
   Baileys single-writer constraint, and any guide should say so plainly rather
   than implying the system is horizontally scalable.

---

## Appendix — Where to re-verify each number

| Claim | File |
|---|---|
| Token bucket implementation, 429 shape, key derivation | `backend/src/middleware/rateLimit.js` |
| `send`, `wa-search`, `wa-chat-search`, `wa-name-repair` | `backend/src/whatsapp/company-routes.js` |
| `wa-maint` | `backend/src/whatsapp/maintenance-routes.js` |
| Login lockout constants | `backend/src/auth/lockout.js` |
| Push / FCM throttle | `backend/src/notifications/{push,fcm}.js` |
| Outbox backoff and budget | `backend/src/whatsapp/outbox.js` |
| DLQ replay budget | `backend/src/whatsapp/dlq.js` |
| Media / avatar concurrency | `backend/src/whatsapp/{media,avatars}.js` |
| Client-side 429 handling | `frontend/components/ChatPanel.tsx` (`uploadOneFile`) |
| News outbound throttle + `news-refresh` bucket | `backend/src/news/{service,routes,db}.js` |
| `ai-improve` bucket and AI caps | `backend/src/ai/{routes,improve}.js` |
| `cred-reveal`, `cred-audit`, `cred-export`, `cred-project-delete` | `backend/src/credentials/routes.js` |
| `cred-vault-login`, vault lockout | `backend/src/credentials/{vault-routes,vault}.js` |
| Body and upload size | `backend/server.js`, `backend/src/whatsapp/company-routes.js` |
