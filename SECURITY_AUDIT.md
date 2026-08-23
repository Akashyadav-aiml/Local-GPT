# SECURITY_AUDIT.md — 4XBO Portal backend

**Phase 0. Audit only — no code was changed.**
Working tree audited **2026-08-23**, branch `feat/notifications-hardening`.

Every finding below was read in the source, and the two criticals were
reproduced empirically. Anything I could not verify is in
[Needs manual verification](#needs-manual-verification) rather than asserted.

---

## Three premises in the task that do not hold

Flagging before anything else, because two of them block later phases.

| Premise | Reality |
|---|---|
| "`PROJECT_AND_RATE_LIMITING.md` at the repo root" | It is at **`docs/PROJECT_AND_RATE_LIMITING.md`**. Audited that file. |
| "run the existing test suite" | **There is no test suite.** `test` script is absent from all three `package.json` files; no runner is installed. "Add tests for every new limiter" needs a framework decision from you first — my recommendation is `node:test` (built into Node 20, zero new deps, no bundler config). |
| "new tables go in a numbered `.sql` under `backend/sql/` following the existing convention" | **`backend/sql/` does not exist** and there is no numbered-migration convention. Schema is created at boot by `initSchema()` in `backend/db.js` via `CREATE TABLE IF NOT EXISTS` / `ALTER … ADD COLUMN IF NOT EXISTS`. Creating `backend/sql/001_*.sql` means introducing a convention nothing applies — the file would never run. Tell me which you want: a real (tiny) migration runner, or the existing `initSchema` idiom. |

Also relevant to Phase 2: **`auth_users.must_change_password` already exists**
(`backend/src/auth/db.js`, `SCHEMA_SQL`), as does a CSPRNG
`generateTempPassword()` (`backend/src/auth/password.js`). Adding
`must_change_on_next_login` would duplicate a live column.

---

## Findings by severity

| ID | Severity | Title |
|---|---|---|
| [C1](#c1) | **Critical** | Stored XSS — search snippets rendered as raw HTML |
| [C2](#c2) | **Critical** | Stored XSS — attacker-supplied files served inline from the app origin |
| [H1](#h1) | High | 1 critical + 5 high CVEs in the dependency tree |
| [H2](#h2) | High | Heap exhaustion — 200 MB buffered uploads inside a 20-burst budget |
| [H3](#h3) | High | Login 429 breaks the documented rate-limit contract |
| [M1](#m1) | Medium | Login timing oracle enables username enumeration |
| [M2](#m2) | Medium | `/recover-*` is unauthenticated dead surface with no bucket limiter |
| [M3](#m3) | Medium | Upload type trusted from the client; no magic-byte validation |
| [M4](#m4) | Medium | `logs/edit-debug.jsonl` — unbounded, unrotated firehose of message content |
| [M5](#m5) | Medium | Baileys credentials and DLQ readable by every local user (0644) |
| [M6](#m6) | Medium | `TRUST_PROXY` correctness is unverified and silently load-bearing |
| [L1](#l1) | Low | CORS accepts requests with no `Origin` |
| [L2](#l2) | Low | Password maximum length capped at 24 |

---

### C1 — Stored XSS: search snippets rendered as raw HTML {#c1}

**`frontend/components/WhatsAppWidget.tsx:486`**

```jsx
<div
  className="text-[12.5px] text-wa-text-muted truncate"
  dangerouslySetInnerHTML={{ __html: r.snippet }}
/>
```

`r.snippet` comes from `GET /api/wa/company/search`
(`backend/src/whatsapp/company-routes.js:1826`), which builds it with:

```sql
ts_headline('simple', COALESCE(m.text, m.filename, ''),
            plainto_tsquery('simple', $2),
            'StartSel=<b>, StopSel=</b>, …')
```

**`ts_headline` does not HTML-escape the source document.** Reproduced against
the live database:

```
input : hello <img src=x onerror=alert(1)> world
output: <b>hello</b> <img src=x onerror=alert(1)> world
```

The document here is `messages.text` — **attacker-supplied by definition**. Any
WhatsApp customer can send a message containing markup; the moment an agent runs
a global search matching a word in it, the payload executes in the agent's
browser on the portal origin, with the `portal_session` cookie in scope.

The CSP does not mitigate this: `securityHeaders.js` ships
`script-src 'self' 'unsafe-inline'`, and `'unsafe-inline'` permits inline event
handlers such as `onerror`.

**Severity: Critical.** Unauthenticated attacker (a customer messaging the
business number) → script execution in an authenticated admin session.

**Fix.** Stop shipping HTML. Return the match offsets and let React render text
nodes — the pattern already used by the in-chat search panel added this session
(`MessageSearchPanel.tsx`, `Highlighted`), which computes `matchRanges`
server-side and is **not** vulnerable. Concretely: drop `ts_headline`, reuse
`buildMatch()` from `company-routes.js`, return `{snippet, matchRanges}`, and
replace the `dangerouslySetInnerHTML` with the `Highlighted` component. This
also removes the last `dangerouslySetInnerHTML` in the message-render path.

> The other two occurrences (`app/layout.tsx:72,74`) are build-time constant
> scripts (`nativeAppDetectScript`, `themeInitScript`) with no user input. Not
> findings.

---

### C2 — Stored XSS: attacker-supplied files served inline from the app origin {#c2}

**`backend/server.js:177-186`**

```js
app.use("/media", requireAuth(), mediaTraversalGuard,
  express.static(MEDIA_DIR, { maxAge: "30d", immutable: true, fallthrough: true }));
```

`express.static` sets `Content-Type` from the file extension and **no
`Content-Disposition`**, so the browser renders rather than downloads. An
inbound `.html` or `.svg` attachment therefore executes on the portal's own
origin, with the session cookie attached. `nosniff` does not help — the type is
declared correctly as `text/html`, and `'unsafe-inline'` permits the script.

The REST route `/api/wa/company/media/:chatId/:msgId`
(`company-routes.js`) has the same shape: it sets `Content-Disposition`
**only when `?download=1`**, and otherwise serves `result.mimetype` inline.

**I widened this earlier today.** At your instruction I removed the upload
type allow-list on both sides (`classifyMedia` now returns `"document"` for
anything unrecognised) so every file type can be sent. HTML was already
allowed before that change; the removal means SVG, XHTML and anything else
now flow in too. Recording it plainly because the audit has to reflect what
the code does now, not what it did this morning.

**Severity: Critical**, same impact as C1 but needs one agent to open the
attachment.

**Fix.** Serve every media response as an attachment unless it is on a short
render allow-list (images except SVG, video, audio, PDF):

1. Add `setHeaders` to the `express.static` mount that sets
   `Content-Disposition: attachment` plus `X-Content-Type-Options: nosniff`
   for any type not on that list.
2. Do the same in the REST route — make `attachment` the default and `inline`
   the opt-in, rather than the reverse.
3. Consider forcing `Content-Type: application/octet-stream` for
   non-allow-listed types.

A stronger, more invasive option is serving media from a separate origin; not
recommended here, since it would break the cookie-forwarding rewrite in
`next.config.js`.

---

### H1 — 1 critical + 5 high CVEs in the dependency tree {#h1}

`npm --prefix backend audit --omit=dev` → **19 vulnerabilities (1 critical, 5 high, 11 moderate, 2 low)**.

| Severity | Package | Direct? | Issue |
|---|---|---|---|
| critical | `websocket-driver` | no | resource-limit bypass via message compression |
| high | `ws` | no | uninitialised memory disclosure; memory-exhaustion DoS |
| high | `socket.io-parser` | no | zero-attachment memory exhaustion |
| high | `form-data` | no | CRLF injection via unescaped multipart boundary |
| high | `protobufjs` | no | DoS via unbounded recursive JSON |
| high | `sharp` | **yes** | inherited libvips CVEs incl. CVE-2026-33327 |

`ws`, `engine.io` and `socket.io-parser` sit directly under Socket.IO — i.e. on
the **network-facing** path this app exposes to every browser. `protobufjs` and
`form-data` come in via the Baileys/Firebase trees.

**Severity: High** — network-reachable memory-disclosure and DoS.

**Fix.** `npm audit fix` (non-breaking) first, then re-audit; the Socket.IO
chain usually resolves without a major bump. `sharp` is a direct dependency and
may need a deliberate upgrade. Do **not** run `--force` blind: Baileys pins parts
of its tree, and a forced major there risks the WhatsApp session.

---

### H2 — Heap exhaustion: 200 MB buffered uploads inside a 20-burst budget {#h2}

This is the bug your Phase 1 describes, and it verifies.

- `UPLOAD_MAX_BYTES` default is now **200 MB** (`company-routes.js:85`,
  `server.js:197`) — I raised it from 25 MB earlier today at your request.
- `POST /send/media` does `const buffer = await fsp.readFile(file.path)` — the
  **entire file** enters the heap.
- The route's only gate is the `send` token bucket: **capacity 20, refill 5/s**.

Twenty concurrent in-budget requests × 200 MB ≈ **4 GB of live buffers** on a
single-fork Node process whose default old-space is far below that. The rate
limiter cannot help: every one of those requests is *within* its budget. Rate
and concurrency are different quantities, and only the first is bounded.

**Severity: High** — a single authenticated operator can OOM the process, taking
the WhatsApp session down with it.

**Fix.** Exactly as scoped in Phase 1: a concurrency semaphore (not a limiter)
around the buffering step, `MEDIA_SEND_MAX_INFLIGHT` default 3, queue with
bounded depth and a wait timeout, 429 in the standard shape on timeout, modelled
on the in-flight map in `media.js`. Longer term, streaming the upload to Baileys
would remove the buffer entirely.

---

### H3 — Login 429 breaks the documented rate-limit contract {#h3}

**`backend/src/routes/auth.js:144`**

```js
return res.status(429).json({ error: "too many attempts" });
```

Every other limiter in the system returns:

```
429 + Retry-After: <integer>
{ "error": "rate limited", "retryAfter": <seconds> }
```

Login returns a **different body** and **no `Retry-After` header at all**. A
client implementing the documented contract — including this app's own
`uploadOneFile` retry logic — cannot back off correctly here.

**Severity: High** for contract integrity (not memory-safety): the one endpoint
under active brute-force pressure is the one a well-behaved client cannot pace
against.

**Fix.** Have `isRateLimited()` return the seconds remaining in its window and
emit the standard shape and header. `POST /login` is deliberately *not* on the
token-bucket middleware — its DB-backed counter must survive restarts — so the
fix is to align the response, not to swap the mechanism.

---

### M1 — Login timing oracle enables username enumeration {#m1}

**`backend/src/routes/auth.js:158`**

```js
const ok = u && u.enabled && (await verifyPassword(rawPass, u.password_hash));
```

`u &&` short-circuits: for an **unknown** username bcrypt never runs and the
request returns in ~1 ms; for a **known** username a cost-12 bcrypt runs first,
~100–300 ms. The response body is correctly uniform (`invalid credentials` for
unknown user, bad password, disabled account, and role/tab mismatch alike), but
the latency is not.

**Severity: Medium** — the account list here is a small set of employees, which
makes enumeration cheap and useful to an attacker.

**Fix.** Always perform one bcrypt comparison. Keep a module-level dummy hash of
a fixed string and verify against it when `u` is absent, discarding the result.

---

### M2 — `/recover-*` is unauthenticated dead surface with no bucket limiter {#m2}

**`backend/src/routes/auth.js`** — `GET /recover-info`, `POST /recover-password`.

You have stated password management is **admin-only, no self-service reset**.
These routes are exactly that self-service path. They are gated on
`AUTH_RECOVERY_SECRET` (unset ⇒ disabled), and they do call `isLockedOut` /
`recordAttempt` — but they carry **no `rateLimit()` middleware**, and
`/recover-info` is a GET that reflects account state to an unauthenticated
caller.

Per your instruction: **flagged as dead surface to remove, not to limit.**

**Severity: Medium** — currently reachable only if `AUTH_RECOVERY_SECRET` is
set. Confirm on prod.

**Fix.** Delete both routes, the frontend `/forgot-password` page, and the
`AUTH_RECOVERY_SECRET` env var, then remove them from `CLAUDE.md` and the
runbook. If admin self-recovery must survive, replace it with an operator-run
CLI (`backend/scripts/reset-admin-password.mjs` already exists) rather than an
HTTP surface.

---

### M3 — Upload type trusted from the client; no magic-byte validation {#m3}

`classifyMedia()` (`company-routes.js:126`) decides the WhatsApp bubble type
from `file.mimetype` — the browser-declared `Content-Type` — falling back to the
filename extension. There is **no content sniffing anywhere in the backend**
(no `file-type`, no magic-byte read).

Since the allow-list was removed, type no longer gates *whether* a file may be
sent, so the impact is narrower than it looks: mismatched types produce a wrong
bubble, not a bypass. It matters because it is the same declared type that C2
hands to the browser as `Content-Type`.

**Severity: Medium**, and it largely dissolves once C2 forces `attachment`.

**Fix.** Read the first bytes and derive the type server-side; use the sniffed
type for `classifyMedia` and for the stored `mimetype`, never the client's claim.

---

### M4 — `logs/edit-debug.jsonl`: unbounded, unrotated firehose of message content {#m4}

`sessionManager.js` appends a `BAILEYS_EVENT` line for **every** non-suppressed
Baileys event to `<cwd>/logs/edit-debug.jsonl`. It is marked "DEBUG (temporary)"
in the code and is live in production. Append-only, **no rotation, no size cap,
no retention**, and it captures raw event payloads — message bodies and customer
phone numbers among them.

By contrast the pino logger has a real redaction list (`src/util/logger.js`:
`text`, `caption`, `qr`, `password`, cookies, CSRF header). This file bypasses
it entirely by writing with `fs.appendFile`.

**Severity: Medium** — PII at rest, growing without bound, outside the log
pipeline that was designed to redact it.

**Fix.** Gate it behind an env flag defaulting **off**; if kept, cap size, rotate,
and strip message bodies. It has served its debugging purpose (the edit-envelope
investigation) and should probably just be deleted.

---

### M5 — Baileys credentials and DLQ readable by every local user {#m5}

```
-rw-r--r--  backend/auth/company-mt5yrxce/creds.json    (0644)
-rw-r--r--  backend/dlq/inbound.jsonl                    (0644)
```

`creds.json` is a **complete WhatsApp session** — possession is full control of
the business number. `dlq/inbound.jsonl` holds raw inbound messages: customer
message bodies and phone numbers.

Both are correctly `.gitignore`d (`.gitignore:24,27`) and both are captured by
`scripts/backup.sh`, so the backup tarball inherits the same sensitivity.

**Severity: Medium** on a single-tenant VPS (assumes local access), **High** on
any shared host.

**Fix.** `chmod 700` the directories and `600` the files; set the service
umask to `077` so Baileys' own writes inherit it. Confirm the backup destination
is access-controlled and ideally encrypted at rest. Note the observed
permissions above are from the **Windows dev box** — see Needs manual
verification.

---

### M6 — `TRUST_PROXY` correctness is unverified and silently load-bearing {#m6}

`server.js:143` — `app.set("trust proxy", Number(process.env.TRUST_PROXY) || 1)`.
`TRUST_PROXY` is **not set** in `backend/.env`, so the value is **1**: trust
exactly one hop.

`clientIp()` (`src/util/clientIp.js`) reads only `req.ip`, never raw
`X-Forwarded-For` — correct, and the module says why. But `req.ip` is only
trustworthy if the real hop count is exactly one.

Two failure modes, both silent:

- **Fewer real hops than trusted** (direct exposure) — a client can spoof
  `X-Forwarded-For` and `req.ip` becomes attacker-controlled. Every IP-keyed
  bucket and the `byIp` half of the login lockout can then be evaded by
  rotating the header.
- **More hops than trusted** (e.g. Cloudflare → nginx → app) — `req.ip`
  resolves to the *intermediate proxy*, so all users share one bucket and one
  lockout counter: a self-inflicted DoS where one attacker locks out everybody.

**Severity: Medium**, contingent on prod topology, which I cannot see from here.

**Fix.** Set `TRUST_PROXY` explicitly to the real hop count and add a boot-time
log line recording the resolved `req.ip` of the first request so the value is
verifiable rather than assumed.

---

### L1 — CORS accepts requests with no `Origin` {#l1}

`server.js:150` — `if (!origin) return cb(null, true);`

This is what lets the Capacitor Android shell and the Tauri desktop shell
authenticate: both load the live site in a WebView and issue same-origin
requests, and non-browser clients may omit `Origin` entirely. It is a standard
allowance and hard to avoid without breaking those shells.

The consequence worth documenting: for any client that omits `Origin`, **CSRF
protection rests entirely on the double-submit token**, not on CORS. That token
is per-session, DB-stored and constant-time compared, so the posture is sound —
but it is the only layer there.

**Severity: Low.** No fix recommended; documented so it is a decision rather
than an oversight.

---

### L2 — Password maximum length capped at 24 {#l2}

`validatePasswordPolicy()` rejects anything over 24 characters. The usual reason
for an upper bound — bcrypt's 72-byte truncation — **does not apply here** (see
Verified clean), so the cap only blocks passphrases and password managers.

**Severity: Low.** **Fix:** raise to 128, or drop the upper bound.

---

## Verified clean

Checks that were requested and came back genuinely clean. Recording them so
they are not re-audited from scratch.

**SQL injection — none found.** Every `pool.query` interpolation was traced:

| Site | Why it is safe |
|---|---|
| `hr/employees.service.js:332,368` — `SET ${sets.join(", ")}` | column names come from `ADMIN_FIELDS`/`SELF_FIELDS` **Set allow-lists**; unknown keys are rejected 400 before the query |
| `employees.service.js:126` — `LIMIT ${sizeNum} OFFSET ${offset}` | `Math.min(Math.max(Number(x) || 25, 1), 100)` — always an integer |
| `presence/db.js:340`, `routes/users.js:174`, `hr/activity.js:62` — `LIMIT ${lim}` | same `Math.min(Number(x) || d, cap)` coercion |
| `collab.js:639` — `WHERE ${cond}` | `cond` is a branch between two **fixed string literals**; values are `$N` |
| every `where.join(" AND ")` | fragments are literals; all user values are `$N` |
| in-chat search (added today) | ILIKE metacharacters escaped, `ESCAPE '\'` declared. Verified: `q=%` returns 0 results, i.e. treated as data |

No `ORDER BY` anywhere is built from a query parameter.

**`PG_STATEMENT_TIMEOUT_MS` is genuinely applied**, not merely documented.
Queried through the app's own pool:

```
statement_timeout                    = 15s
idle_in_transaction_session_timeout  = 30s
```

Delivered via libpq `options=` in the DSN (`db.js:98-105`). There is exactly
**one** `pg.Pool` in the process (`db.js:106`); `src/auth/db.js` re-exports it,
so auth shares the same timeouts.

**bcrypt 72-byte truncation — not exploitable.** `password.js` pre-hashes with
`HMAC-SHA256 → base64` before bcrypt, yielding a constant **44-character** input.
Long passwords cannot collide via truncation. Cost is 12, clamped to 10–15.

**Pepper is env-only** (`AUTH_PEPPER`, throws below 32 chars), never persisted
alongside hashes.

**CSRF is per-session, not global.** Token is generated per session
(`sessions.js:27`, `crypto.randomBytes`), stored in the `auth_sessions` row, and
compared with `crypto.timingSafeEqual` via `constantTimeEquals()`.

**Session IDs** are `crypto.randomBytes` hex; **rotated on every login** (a fresh
`createSession`), and **all sessions are invalidated** via `revokeAllForUser()`
on both `/change-password` (`auth.js:477`) and `/recover-password` (`:420`).

**Login response bodies do not leak account existence** — unknown user, bad
password, disabled account and role/tab mismatch all return the same
`401 invalid credentials`. (Timing does leak — M1.)

**CORS and Socket.IO origins are explicit allow-lists**, never `true` or `*`
(`server.js:146,215`). Socket.IO reads `SOCKET_CORS_ORIGIN`, falling back to
`FRONTEND_ORIGIN`.

**Security headers are present** via a hand-rolled `securityHeaders()`
middleware mounted at `server.js:144` — CSP, `nosniff`, `X-Frame-Options: DENY`,
`Referrer-Policy`, `Permissions-Policy`, HSTS. `helmet` is **not installed**;
the hand-rolled equivalent covers the same ground, so this is a preference, not
a gap. The CSP's `'unsafe-inline'` is the weak point, and it is what makes C1
and C2 exploitable.

**Path traversal on media is guarded twice** — `mediaTraversalGuard` before the
static mount, plus `assertUnderMediaDir()` (`media.js:118`) resolving against a
stable root on every REST path.

**IDOR on media is bounded.** `/media/:chatId/:msgId` resolves through
`downloadAndPersistMedia({sessionId: sess.id, chatId, msgId})` where `sessionId`
is **server-derived** from the company session, never taken from the client. A
forged `chatId` can only address chats in the caller's own session. This is a
*shared* inbox — every authenticated employee is meant to read every chat — so
cross-chat access is the product, not a bug. The maintenance routes
(`/api/whatsapp/{resync,recover}`, auth-only, no role gate) are deliberate and
carry the tightest limiter in the codebase (1 per 120s) precisely because RBAC
is not doing that job.

**SSRF — not reachable.** The news scraper's URL comes from the `news_sources`
table, seeded once at boot with a constant
(`https://nfs.faireconomy.media/ff_calendar_thisweek.json`). No route writes
`news_sources.url`; the admin API exposes only groups and schedules. An operator
cannot point the fetcher anywhere. Worth adding a host allow-list before that
column ever becomes writable.

**Log PII redaction is real** for the pino path: `text`, `caption`, `qr`,
`password`, `newPassword`, `currentPassword`, `recoverySecret`, cookies, auth
headers, CSRF header, plus `*.` wildcard variants. No phone numbers or message
bodies were found in the structured log key contract. The gap is the separate
`edit-debug.jsonl` writer (M4), which does not go through pino at all.

---

## Needs manual verification

I could not verify these from this machine and will not assert them.

1. **Production file permissions.** The 0644 in M5 is from the Windows dev
   checkout, where POSIX modes are largely synthetic. Check the actual VPS:
   `ls -la $AUTH_DIR $DLQ_DIR` and the service user's umask.
2. **Backup destination security.** `scripts/backup.sh` tars creds + DLQ + media.
   Where does `BACKUP_DIR` live, who can read it, is it encrypted, is it offsite?
3. **Real proxy hop count** in front of prod (M6). Needs the nginx/Caddy/CDN
   topology.
4. **Whether `AUTH_RECOVERY_SECRET` is set in production** (M2). If unset, the
   recover routes are already inert and removal is pure cleanup.
5. **Other consumers of the global-search `snippet` field.** I found the one
   render site (C1); a search of the frontend for `.snippet` should confirm
   there is no second one before changing the response shape.
6. **Whether prod runs behind TLS.** `COOKIE_SECURE`/`COOKIE_SAMESITE` are
   decoupled from `NODE_ENV` and the documented plain-HTTP prod configuration
   (`COOKIE_SAMESITE=Lax`, `COOKIE_SECURE=false`) means session cookies would
   travel in cleartext. If prod is HTTP-only, that is a finding in its own right.

---

## Recommended order

C1 and C2 first — both are unauthenticated-attacker-to-admin-session, and C1 in
particular needs no user interaction beyond an agent searching. Then H1
(`npm audit fix`, non-forced), then H2 (your Phase 1). H3/M1/M2 are small,
self-contained auth changes that can share a pass.

Awaiting your go-ahead before touching any code.
