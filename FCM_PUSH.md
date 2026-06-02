# Native Android Push (Firebase Cloud Messaging)

> Wakes the 4XBO Support Android app for new WhatsApp messages even when it's
> **minimized, backgrounded, fully closed, or the screen is locked** — the cases
> Web Push can't cover in the Android WebView.
>
> **Additive and gated.** No change to auth, DB schema (only a *new* table),
> Socket.IO, Baileys, the message flow, or existing APIs. FCM is a **no-op until
> a Firebase service account is configured** — exactly like the VAPID web-push
> gate — so deploying this code without Firebase keys cannot break boot.

Companion to `ARCHITECTURE.md` (notification pipeline) and `ANDROID_CAPACITOR.md`
(the app wrapper). Read the "gate lives once" rule in `CLAUDE.md` first.

---

## How it fits the existing system (the one integration seam)

The shared inbox already has **one** notification trigger:
`maybeEmitNotification` (`backend/src/notifications/service.js`), called once per
genuinely-new inbound message. It already fans out two channels behind a single
gate (`shouldNotify` + per-user mute/quiet-hours + per-chat mute + active-chat
suppression):

```
maybeEmitNotification
  ├─ session.emit("new_notification")   → in-app sound/popup (Socket.IO)
  ├─ fanOutWebPush(payload)             → browser / PWA  (Web Push, VAPID)
  └─ fanOutFcm(payload)   ← NEW         → Android app    (FCM)        ← additive
```

`fanOutFcm` is a **sibling** of `fanOutWebPush`. It reuses the *exact same*
helpers — `getAudienceUserIds`, `isUserActivelyViewing`, `getOrCreateSettings`,
`evaluatePushPolicy` — so mute, quiet hours, per-chat mute, and active-chat
suppression are decided **once** and apply identically to FCM. The web-push path
is byte-for-byte unchanged.

**Build status:** backend boots clean with `boot_fcm_schema_ready` (FCM no-op
without keys); frontend `next build` passes; signed APK builds with the
`@capacitor/push-notifications` plugin and **without** `google-services.json`.
End-to-end FCM delivery is verifiable only after you complete the Firebase setup
below + test on a device.

---

## 1. Firebase setup

You need **two** artifacts from one Firebase project:

| Artifact | Used by | Where it goes |
|---|---|---|
| `google-services.json` | Android app (client) | `frontend/android/app/google-services.json` |
| Service-account JSON (private key) | Backend sender | VPS, referenced by env (never committed) |

### Steps
1. **Create / open a Firebase project** → https://console.firebase.google.com
2. **Add an Android app**: package name **`com.fourxbo.portal`** (must match exactly). App nickname "4XBO Support".
3. **Download `google-services.json`** → place at `frontend/android/app/google-services.json`. (It's git-ignored by the Android template's `# google-services.json` rule — keep it that way; it's per-project config.)
4. **Enable Cloud Messaging**: Firebase console → Build → Cloud Messaging (FCM v1 is on by default for new projects).
5. **Create a backend service account**: Project settings → **Service accounts** → **Generate new private key** → downloads a JSON. Store it **on the VPS only**, outside the repo (e.g. `/srv/4xbo/firebase-sa.json`, `chmod 600`).

> The gradle wiring is already done — Capacitor scaffolded
> `classpath 'com.google.gms:google-services:4.4.2'` in `android/build.gradle`,
> and `android/app/build.gradle` **conditionally applies** the google-services
> plugin only when `google-services.json` is present. So adding the file is all
> that's needed on the native side; no gradle edits.

### Backend env (add to `backend/.env` on the VPS — pick ONE form)
```ini
# Inline (one line) — easiest for a single-file .env:
FIREBASE_SERVICE_ACCOUNT_JSON={"type":"service_account","project_id":"…", … }
# OR a file path:
FIREBASE_SERVICE_ACCOUNT=/srv/4xbo/firebase-sa.json
# OR the Google default-credentials path:
# GOOGLE_APPLICATION_CREDENTIALS=/srv/4xbo/firebase-sa.json
```
Treat the service-account key like `AUTH_PEPPER` — it can send push as your
project. Missing/blank → FCM stays a clean no-op (web push unaffected).

---

## 2. Backend schema changes (additive — new table only)

`device_push_tokens`, created at boot via the existing `CREATE TABLE IF NOT
EXISTS` pattern (`initFcmSchema` in `fcm.js`, wired into server.js Phase 2):

| Column | Type | Notes |
|---|---|---|
| `id` | BIGSERIAL PK | |
| `user_id` | INTEGER FK → `auth_users(id)` ON DELETE CASCADE | owner |
| `token` | TEXT, **UNIQUE** | FCM registration token (one per app install) |
| `platform` | TEXT default `'android'` | forward-compat for iOS |
| `user_agent` | TEXT | device label for the settings UI |
| `created_at` / `updated_at` | BIGINT | |
| `last_push_at` | BIGINT | stamped on successful send |
| `fail_count` | INTEGER | dead-token purge after ≥5, or on FCM "unregistered" |

No existing table is altered. `notification_settings`, `push_subscriptions`,
`chats`, `messages` — all untouched.

---

## 3. API endpoints (additive, under the existing `/api/push` router)

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `GET` | `/api/push/fcm/status` | auth | `{enabled, deviceCount, devices}` for Settings |
| `POST` | `/api/push/fcm/register` | auth + CSRF | upsert this device's token `{token, platform}` |
| `DELETE` | `/api/push/fcm/register` | auth + CSRF | drop this device's token `{token}` |
| `GET` | `/api/push/fcm/devices` | auth | list this user's registered devices |
| `POST` | `/api/push/fcm/test` | auth + CSRF | fire a test FCM to the caller's devices |

All mutating routes stack `requireAuth()` + `requireCsrf()` like every other
write surface. Existing web-push routes (`/api/push/subscribe`, `/test`, …) are
unchanged.

---

## 4. Frontend changes

| File | Change |
|---|---|
| `frontend/lib/native/push-native.ts` | **New.** FCM lifecycle: permission, channel, `register()`, token → `POST /api/push/fcm/register`, tap deep-link, status/test/disable. All gated on `isNativeApp()`. |
| `frontend/components/AuthGate.tsx` | On login (native only): bind listeners + `registerNativePushQuietly()` (re-registers token if permission already granted — **never prompts**). Plus a `4xbo:open-chat` listener for tap navigation. |
| `frontend/components/NotificationSettings.tsx` | "Mobile push" section now dispatches: **native → FCM panel** (status/device/last-refresh/test/enable), web/PWA → existing Web Push panel (unchanged). |
| `frontend/package.json` | `@capacitor/push-notifications` dependency. |

**Permission is requested once, via the Settings "Enable notifications" button**
(a real user gesture) — consistent with the project rule that the app never
auto-prompts. Once granted, every future login silently re-registers the token.

---

## 5. Notification click handling

- **App in background/closed:** Android renders the notification from the FCM
  `notification` block on the **4XBO Messages** channel. Tapping it launches the
  app and fires `pushNotificationActionPerformed`.
- `push-native.ts` reads `data.chatId` and dispatches `window` event
  **`4xbo:open-chat`**.
- `AuthGate` listens for it and `router.push('/whatsapp?chat=<chatId>')` — the
  exact same deep-link path the Web Push service-worker bridge already uses, so
  `WhatsAppWidget` opens the conversation on arrival.
- **App in foreground:** the existing Socket.IO `new_notification` already drives
  the in-app sound/popup; the OS notification is suppressed for the chat the user
  is actively viewing (active-chat suppression, shared with web push).

Data payload sent with every push: `chatId`, `messageId`, `contactId`
(+ `sessionId`, `url`, `ts`).

---

## 6. Android permission handling

- **Android 13+ runtime permission** (`POST_NOTIFICATIONS`): declared in the
  manifest (added during the Capacitor setup) and requested via
  `PushNotifications.requestPermissions()` from the Settings button.
- **Notification channel** created on enable: id **`4xbo_messages_v2`**, name
  **"4XBO Messages"**, **importance HIGH** (5 → heads-up), **sound default**,
  lock-screen visible, vibration on. FCM messages target this channel.
  > The id was bumped from `4xbo_messages` → `4xbo_messages_v2` because Android
  > notification channels are **immutable after creation** — devices that first
  > created `4xbo_messages` without a sound would ignore a later `sound:"default"`
  > on the same id. A new id forces a fresh sound-enabled channel on next launch
  > (users update the APK; no uninstall). Keep `push-native.ts` `CHANNEL_ID` and
  > the `fcm.js` `channelId` identical.
- No other permissions added. (`RECORD_AUDIO` etc. are unrelated, from the voice
  feature.)

---

## 7. Migration / rollout plan

1. **Code deploy (safe without Firebase):** merge + deploy this branch. Backend
   boots with FCM disabled (`boot_fcm_schema_ready`, then `fcm_not_configured`
   warning in prod logs). Web push + sockets keep working. The `device_push_tokens`
   table auto-creates. **No data migration; no downtime.**
2. **Add Firebase (activates FCM):**
   - Put `google-services.json` at `frontend/android/app/`, `npm run cap:sync`,
     rebuild + redistribute the APK (this is the **one** APK rebuild required —
     native config changed).
   - Put the service-account env on the VPS, `pm2 reload whatsapp-backend`.
     Backend now logs `fcm_configured`.
3. **Per employee (once):** open the app → Settings → Mobile push →
   **Enable notifications** → grant the Android prompt. Token registers
   automatically; future logins re-register silently.
4. **Rollback:** remove the Firebase env + `pm2 reload` → FCM reverts to no-op,
   everything else unaffected. To fully remove: revert the branch (the new table
   can stay; it's inert).

---

## 8. Testing checklist

**Backend (no Firebase needed):**
- [x] Boots with `boot_fcm_schema_ready`; `device_push_tokens` exists.
- [x] `POST /api/push/fcm/register` → `201 {ok:true, enabled:false}` pre-Firebase.
- [x] `GET /api/push/fcm/status` → lists the device.
- [ ] With Firebase env set: backend logs `fcm_configured` on boot.

**On device (after Firebase + APK rebuild):**
- [ ] Settings → Mobile push shows **Push status: Server configured**.
- [ ] Tap **Enable notifications** → Android 13+ permission prompt → grant.
- [ ] Status flips to **Registered**; `Last token refresh` shows "just now".
- [ ] **Test notification** button → notification appears on the **4XBO Messages**
      channel with sound.
- [ ] Send a real WhatsApp message → notification fires with **app minimized**.
- [ ] …with **app in background**, **app fully closed**, **screen locked**.
- [ ] **Tap** the notification → app opens **directly on that chat**.
- [ ] Active-chat: while viewing chat X, a new message in X gives the in-app
      chime but **no** OS notification (suppression works).
- [ ] Mute / quiet hours: muted → **no** FCM (same gate as web push).
- [ ] `!fromMe` / history sync / reconnect → **no** FCM (trigger unchanged).
- [ ] Uninstall app → backend purges the dead token on next send (`[FCM_TOKEN_PURGED]`).

**Observability log keys:** `fcm_configured`, `boot_fcm_schema_ready`,
`fcm_token_registered`, `[FCM_SENT]`, `[FCM_SEND_FAILED]`, `[FCM_TOKEN_PURGED]`,
`fcm_throttled`.

---

## Files changed (additive)

**Backend:** `src/notifications/fcm.js` (new), `src/notifications/push-routes.js`
(+FCM routes), `src/notifications/service.js` (+`fanOutFcm` + 1 call), `server.js`
(+schema/init in Phase 2), `package.json` (+`firebase-admin`).
**Frontend:** `lib/native/push-native.ts` (new), `components/AuthGate.tsx`
(native register + tap nav), `components/NotificationSettings.tsx` (native panel),
`package.json` (+`@capacitor/push-notifications`).
**Android:** plugin auto-registered via `cap sync`; needs your `google-services.json`.

**Not touched:** auth, DB schema (existing tables), Socket.IO, Baileys, message
flow, existing APIs, web-push path, the notification gate.
