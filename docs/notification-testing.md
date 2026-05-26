# Notification system — manual acceptance test

Repeatable two-device QA pass for the shared-inbox notification system
(sound + desktop popup + unread badge + tab title). Pairs with the automated
24×7 persistence harness (`scripts/verify-24x7.ps1`), which this does **not**
duplicate — that one proves messages persist; this one proves people get
*alerted*.

Code under test:
- Backend trigger: `backend/src/notifications/service.js` (`shouldNotify`,
  `maybeEmitNotification`) called from `_persistIncomingMessage`.
- Frontend: `frontend/lib/notification-context.tsx` (single `new_notification`
  subscriber), `notification-sound.ts`, `notification-desktop.ts`.

---

## Setup

| Role | Browser | Account |
|------|---------|---------|
| A | Window/profile 1 | **admin** |
| B | Window/profile 2 (separate profile or device) | **operator or viewer** ("employee") |

> Use two different browser **profiles** (or two machines). Two tabs in the
> same profile share one Notification permission and one audio element, which
> hides per-user behaviour. Notifications reach **every** logged-in role — B
> can be operator *or* viewer; viewers can't send but still get alerted.

You also need: the company WhatsApp paired & connected, and a **separate
customer phone** to send from (never message yourself).

### Pre-flight in BOTH browsers (do this once, A and B)

1. Sign in, then open **`/settings/notifications`**.
2. **Desktop notifications** → toggle **on** → click **"Allow browser
   notifications"** → accept the OS/browser prompt. The toggle stays on only
   if the browser grants permission.
3. **Notification sound** → on, volume up. Click **"Test"**.
   - ⚠️ **Autoplay unlock gotcha:** browsers block sound until the page has
     seen a user gesture. Clicking **Test** both verifies the chime *and*
     unlocks audio for the socket-driven plays. If you skip this, the first
     real alert may be silent until you click somewhere.
4. Open **`/whatsapp`** at least once so the chat list + unread counts seed.

### Where to watch the objective signals

- **Frontend (DevTools → Console)** in each browser:
  - `[SOUND_PLAYED]` — chime fired
  - `[POPUP_SHOWN]` `{tag, title}` — desktop card fired (tag = chatId)
  - `[NOTIFICATION_SKIPPED]` `{channel, reason}` — suppressed (reason:
    `reading` | `muted` | `quiet_hours` | `disabled` | `no_permission`)
- **Backend** (`pm2 logs` or stdout):
  - `[NOTIFICATION_SENT]` `{chatId, messageId}` — server broadcast one alert
  - For DEBUG-level skip lines set `LOG_LEVEL=debug`.

A passing test should show the matching log line, not just a remembered ding.

---

## Test 1 — Shared notification (everyone alerts)

**Action:** customer sends `hello`.

**Expect:**

| | Popup | Sound | Console |
|---|---|---|---|
| Browser A (admin) | ✅ | ✅ | `[SOUND_PLAYED]`, `[POPUP_SHOWN]` |
| Browser B (employee) | ✅ | ✅ | `[SOUND_PLAYED]`, `[POPUP_SHOWN]` |

Backend logs **one** `[NOTIFICATION_SENT]`. Popup body: `Rahul: hello`.

- [ ] A alerts  - [ ] B alerts  - [ ] one `[NOTIFICATION_SENT]`

---

## Test 2 — Active-reader suppression

**Action:** In **A**, open the customer's (Rahul) chat at `/whatsapp` and keep
that tab focused/visible. In **B**, stay on any other page (or another chat).
Customer sends `test message`.

**Expect:**

| | Message in thread | Popup | Sound | Console |
|---|---|---|---|---|
| Browser A | ✅ appears live | ❌ | ❌ | `[NOTIFICATION_SKIPPED] reason: reading` (×2: sound + desktop) |
| Browser B | — | ✅ | ✅ | `[SOUND_PLAYED]`, `[POPUP_SHOWN]` |

> Suppression needs the chat **open AND the tab visible** in A. If A's tab is
> minimized/backgrounded, A *will* alert (that's Test 4) — by design.

- [ ] A: live append, no sound/popup  - [ ] B: alerts

---

## Test 3 — Notification flood (aggregation)

**Action:** customer sends `1` `2` `3` `4` `5` as fast as possible.

**Expect (each browser that isn't actively reading that chat):**

- 🔊 **one** sound only (1500 ms debounce) — a single `[SOUND_PLAYED]`,
  later ones absent or `reason: ` n/a (debounce is silent).
- 🔔 **one** desktop card that updates to: **`Rahul (5 new messages)`**
  — *not* five stacked `Rahul: 1` … `Rahul: 5`.

Backend logs five `[NOTIFICATION_SENT]` (one per message — correct); the
*frontend* collapses them via the per-chat `chatId` tag + running count.

> The count resets when you open/read that chat or after ~30 s of quiet, so a
> later lone message shows `Rahul: <text>` again.

- [ ] exactly one sound  - [ ] single card reading `(5 new messages)`

---

## Test 4 — Browser minimized

**Action:** minimize the portal window (or switch to another app so the tab is
hidden). Customer sends `hello`.

**Expect:** Windows shows the popup **bottom-right** (Chrome/Edge default;
position is OS-controlled). Sound also plays. `[POPUP_SHOWN]` logs when you
re-open DevTools.

> This is the inverse of Test 2: hidden tab ⇒ `reading=false` ⇒ **not**
> suppressed, even on the chat you last had open.

- [ ] popup appears while minimized  - [ ] sound plays

---

## Test 5 — PM2 restart (persistence of the service)

**Action (on the VPS):**

```bash
pm2 restart all      # prod host behind TLS; see CLAUDE.md for the
                     # `--env development` caveat on plain-HTTP localhost
pm2 logs --lines 50  # watch boot
```

**Expect in backend logs (no QR scan needed):**
- `boot_resume_scheduled {sessionId}` — Phase-4 reattaches Baileys from
  on-disk creds in `$AUTH_DIR`.
- `wa_connected {phoneNumber}` — socket back up.

Then customer sends `hello` →

**Expect:** both browsers alert again (sockets auto-reconnected and re-joined
the `wa:` room); backend logs `[NOTIFICATION_SENT]`. **No QR** because
`$AUTH_DIR` persisted.

- [ ] reconnects without QR  - [ ] `[NOTIFICATION_SENT]` after restart  - [ ] A & B alert

---

## Test 6 — WhatsApp reconnect (no storm)

**Action:** turn the **customer**/paired phone's internet off ~30 s, send a
couple of messages from the customer in that window if possible, then turn
internet back on.

**Expect in backend logs:**
- `wa_connection_close` → `wa_reconnect_scheduled` → `wa_connected`.
- History replay arrives as `wa_history_set` (`source:"history"`) and produces
  **zero** `[NOTIFICATION_SENT]` — bulk history is excluded by the trigger.

**Expect in browsers:** no flood of old-message alerts. Only messages that are
**genuinely new and delivered live** (`source:"live", type:"notify"`) alert —
which is correct, not a regression.

> If you sent messages during the outage, expect *those* (and only those) to
> alert once when delivered live after reconnect.

- [ ] reconnects  - [ ] no storm of old alerts  - [ ] new-during-outage messages alert once

---

## Test 7 — Mute + quiet hours

**Action:** in one browser, `/settings/notifications` → **Mute for… → 30
minutes** (and/or set **Quiet hours** to a window covering now, e.g. start =
current hour, end = current hour + 1). Customer sends `hello`.

**Expect (the muted browser):**

| Popup | Sound | Unread badge | Console |
|---|---|---|---|
| ❌ | ❌ | ✅ still increments | `[NOTIFICATION_SKIPPED] reason: muted` (or `quiet_hours`), both channels |

> The **badge/tab title still update** while muted — they're driven by the
> authoritative `chat:update` count, independent of the alert policy. That's
> intended: "don't disturb me" ≠ "hide that messages arrived."

**Cleanup:** click **Unmute** and clear quiet hours, or later tests will be
silent.

- [ ] no popup  - [ ] no sound  - [ ] badge still goes up

---

## Results

| Test | Pass | Notes |
|------|------|-------|
| 1 Shared notification | ☐ | |
| 2 Active-reader suppression | ☐ | |
| 3 Flood aggregation | ☐ | |
| 4 Minimized popup | ☐ | |
| 5 PM2 restart | ☐ | |
| 6 WhatsApp reconnect | ☐ | |
| 7 Mute + quiet hours | ☐ | |
| 8 Mobile push (closed browser) | ☐ | |
| 9 Mobile push active-chat suppression | ☐ | |
| 10 iOS installed-PWA push | ☐ | |

---

## Mobile push (Phase 1A) — additional acceptance pass

Code under test:
- Backend: `backend/src/notifications/push.js` + `push-routes.js`; push
  fan-out inside `maybeEmitNotification`.
- Frontend: `frontend/public/sw.js`, `frontend/lib/push.ts`,
  Mobile Push section in `frontend/components/NotificationSettings.tsx`.

### Pre-flight (one-time)

1. Backend `.env`: set `VAPID_PUBLIC`, `VAPID_PRIVATE`, `VAPID_SUBJECT`.
   - Generate once: `npx web-push generate-vapid-keys`.
   - `VAPID_SUBJECT` is a `mailto:` or `https://` URL push services can
     reach (e.g. `mailto:ops@your-domain.example`).
2. `npm --prefix backend install` (picks up `web-push` dep).
3. Restart backend. Expect `boot_push_schema_ready` in logs.
4. Frontend served over **HTTPS** (or `localhost`) — service workers refuse
   non-secure contexts. The Next dev server on `localhost:3000` is fine.

### 8. Mobile push on a closed browser

**Setup:**
- Device A (mobile phone or laptop): sign in, open `/settings/notifications`,
  scroll to **Mobile push** section, tap **Enable push on this device**.
  Permission pill should flip to **Allowed**.
- Tap **Send test push** — a notification should appear within a few seconds.
- Device A: close the browser entirely (not just background — fully close
  the app on iPhone; quit on desktop).
- Device B (separate customer phone): send a WhatsApp message to the paired
  company number.

**Expect on Device A:**
- [ ] Lock-screen / OS-tray push appears within 5 seconds.
- [ ] Tapping the push opens (or focuses) `/whatsapp?chat=...` on the right chat.
- [ ] Backend log: `[PUSH_SENT] {userId, chatId, sent: ≥1}`.
- [ ] Browser DevTools (after reopening): `push_subscriptions` row's
  `last_push_at` advanced.

### 9. Active-chat suppression (push vs in-app)

**Setup:**
- Device A: keep the browser open AND keep chat X visible (don't switch tabs).
- Device B: send to chat X.

**Expect on Device A:**
- [ ] In-app sound + popup as before.
- [ ] **NO** lock-screen push (the backend skipped this user because their
  socket reported active chat = X).
- [ ] Backend log: `[PUSH_SKIPPED] {userId, chatId, reason: "active_chat"}`.

**Then on Device A:**
- Switch to a different chat OR background the browser.
- Device B: send a NEW message to chat X.

**Expect:**
- [ ] Push lands (no longer suppressed).

### 10. iOS installed-PWA push

iOS Safari refuses Web Push subscriptions OUTSIDE the installed PWA context
(Apple requirement, iOS 16.4+).

**Setup:**
- On iPhone Safari: load the portal, sign in.
- Tap the **Share** icon → **Add to Home Screen** → confirm.
- Open the new **4XBO** icon from the Home Screen (not Safari).
- Sign in inside the installed app.
- Open **Settings → Notifications**, tap **Enable push on this device**,
  accept the iOS permission prompt.
- Fully background the app.
- Send a WhatsApp message from another phone.

**Expect:**
- [ ] Lock-screen push appears (looks identical to native WhatsApp).
- [ ] Tapping the push opens the PWA on the right chat.

If push fails to subscribe even inside the PWA, check `iOS Settings → Safari
→ Advanced → Experimental WebKit Features → Notifications` is enabled, and
that iOS version is ≥ 16.4.

### Push log signals (greppable)

| Key | Level | Meaning |
|---|---|---|
| `[PUSH_SENT]` | INFO | one or more subscriptions accepted the push |
| `[PUSH_SKIPPED]` | DEBUG | gate fired — see `reason` (`active_chat`, `global_muted`, `chat_muted`, `quiet_hours`) |
| `[PUSH_SEND_FAILED]` | WARN | push service returned 4xx/5xx; `fail_count` incremented |
| `[PUSH_SUB_PURGED]` | INFO | endpoint dropped on 410/404 (browser revoked) or `fail_count >= 5` |
| `push_subscribed` | INFO | new browser subscription registered |
| `push_unsubscribed` | INFO | user revoked subscription on a device |

### Verify-push automation

Pair this manual pass with `pwsh scripts/verify-push.ps1` — that script
asserts the DB-side invariants (subscription rows, last_push_at advancing,
no stuck fail_count >= 5) so the human only owns the physical send step.

Tester: ______________  Date: ____________  Build/commit: ____________
