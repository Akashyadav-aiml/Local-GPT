# WhatsApp Edited-Message Propagation — Surgical Fix Guide

> **Goal:** When a WhatsApp user edits a message, the portal must update the **existing** message bubble in place (same ID, same sender, same timestamps, same reactions/reply/ack) and show **only** the latest edited text plus an `Edited` label — never insert a new message, never keep stale text.
>
> **Mode:** STRICT SURGICAL. Touch only: edit-event handling, message-update mapping, reconciliation-by-ID, frontend update/render. Do **not** touch sending, notifications, auth, RBAC, reply logic, mention logic, media logic, socket architecture, or contact resolution.

---

## 0. Read this first — why your previous attempts failed

An incoming edit from WhatsApp/Baileys is **not** a normal message. It is a *protocol message* that carries the **original** message's key. It reaches your code through **one of two paths**, and which one depends on your Baileys version and config:

**Path A — inside `messages.upsert`** (most common cause of the "new message appears" bug):
```jsonc
{
  "key": { "id": "WRAPPER_ID", "remoteJid": "...", "fromMe": false },
  "message": {
    "protocolMessage": {
      "key": { "id": "ORIGINAL_MESSAGE_ID", "remoteJid": "...", "fromMe": false },
      "type": 14,                       // proto.Message.ProtocolMessage.Type.MESSAGE_EDIT
      "editedMessage": {                // <-- the NEW content lives here
        "conversation": "new text",
        // or: "extendedTextMessage": { "text": "...", "contextInfo": { ... } }
      },
      "timestampMs": 1730000000000
    }
  }
}
```

**Path B — via `messages.update`**:
```jsonc
[
  {
    "key": { "id": "ORIGINAL_MESSAGE_ID", "remoteJid": "...", "fromMe": false },
    "update": {
      "message": { /* the edited content, shape varies by version */ }
    }
  }
]
```

The three classic failure modes, in order of likelihood:

1. **Insert instead of update.** Your `messages.upsert` handler runs `normalize(msg)` → `db.insert(...)` for every item. The edit wrapper has its own outer `key.id` (`WRAPPER_ID`), so it gets inserted as a *new* row — or, if your normalizer can't extract text from a `protocolMessage`, it's dropped silently. Either way the original row is never updated.
2. **ID mismatch.** Even if you do try to update, you match on the wrong id. The id you must match is **`protocolMessage.key.id`** (Path A) or **`update` entry's `key.id`** (Path B) — the *original* message id — not the wrapper id, and not a client-generated UUID the frontend assigned at render time.
3. **Frontend ignores updates.** The backend emits the edit correctly, but the frontend either has no `message:edited` handler, or its store is keyed by something other than the WhatsApp `key.id`, so the incoming update can't find the bubble to mutate.

> **Do step 1 below before writing any patch.** You have already "tried many times" — the reason is almost always that the real payload shape in *your* Baileys version differs from what you assumed. Confirm the shape with a log line first, then patch.

---

## 1. ROOT CAUSE ANALYSIS

| Layer | What should happen | Common defect |
|---|---|---|
| Baileys event | Edit arrives as `protocolMessage.type === MESSAGE_EDIT` (in `upsert`) or as a `messages.update` entry, carrying the **original** `key.id`. | Handler only reads `conversation` / `extendedTextMessage`; `protocolMessage` falls through and is treated as a new message or dropped. |
| Backend normalization | Detect the edit, extract `{ targetId, newText, editTs }`, and route to an **update** path. | No branch for `protocolMessage`; normalizer returns `null` or a junk record. |
| Database | `UPDATE message SET text=?, is_edited=1, edited_at=? WHERE id = targetId AND remote_jid = ?`. | `INSERT` is called (new row), or `UPDATE` matches on wrong id / wrong scope and affects 0 rows. |
| Socket emit | Emit an **update** event (`message:edited`) with `{ id, text, isEdited, editedAt }`. | Emits `message:new`, so frontend appends a duplicate. |
| Frontend state | Find message by `id`, mutate text + `isEdited` in place. | No edit handler; or keyed by UUID; or replaces whole object and loses reactions/reply/ack. |
| Render | Show latest text + `Edited` badge. | Renders stale text; no `Edited` indicator. |

**Primary root cause (high confidence):** the edit payload is processed by the **insert/new-message path** instead of an **update-by-original-id path**, because `protocolMessage` (type 14) is not detected during normalization. The frontend never receives a targeted update for the existing bubble.

---

## 2. CONFIDENCE LEVEL

- **Root cause is in the insert-vs-update branch + ID matching:** **High (~85%).** This is the dominant pattern for "edit shows old text / appears as new message" in Baileys portals.
- **Exact file/line locations:** **Medium**, because they depend on your repo layout. Section 3 gives `grep` commands to pinpoint them deterministically.
- **Whether the edit arrives via Path A vs Path B in your build:** **Unknown until you log it (Step 1 of Section 4).** The patch below handles **both** defensively, so you are covered either way.

---

## 3. FILES TO MODIFY (how to locate yours)

You will touch **4 files** (names are illustrative — find the real ones with grep):

```bash
# 1) Baileys event wiring (where messages.upsert / messages.update are bound)
grep -rn "messages.upsert" src/ | grep -vi node_modules
grep -rn "messages.update" src/ | grep -vi node_modules

# 2) Message normalizer (turns an IWebMessageInfo into your DB/DTO shape)
grep -rni "conversation\|extendedTextMessage\|getContentType" src/ | grep -vi node_modules

# 3) Message repository / DAO (insert + update)
grep -rni "insert.*message\|messages.*insert\|INSERT INTO messages\|prisma.message" src/ | grep -vi node_modules

# 4) Frontend message store/reducer + bubble component
grep -rni "message:new\|messageNew\|addMessage\|MESSAGE_RECEIVED" frontend/src/
grep -rni "isEdited\|edited\|message bubble\|MessageBubble" frontend/src/
```

Typical mapping:
- `src/whatsapp/socket.handler.ts` (or `baileys.service.ts`) → **edit detection + routing**
- `src/whatsapp/message.normalizer.ts` → **edit extraction helper**
- `src/messages/message.repository.ts` → **`updateEditedMessage()`**
- `src/realtime/emitter.ts` → **emit `message:edited`**
- `frontend/src/store/messagesSlice.ts` (or context/reducer) → **`applyEdit` reducer**
- `frontend/src/components/MessageBubble.tsx` → **`Edited` badge**

---

## 4. EXACT CHANGES

All snippets are TypeScript/Node + a generic socket layer + a React/Redux-style store. Adapt names to your stack; the **logic** is what matters. Each patch is additive — it adds branches/handlers and does not alter existing send/reply/media/mention paths.

### Step 0 (mandatory) — log the real shape once

Add this at the **top** of your `messages.upsert` and `messages.update` handlers, run an edit on WhatsApp, capture the log, then remove it.

```ts
import { proto } from '@whiskeysockets/baileys' // or '@adiwajshing/baileys' depending on your install

sock.ev.on('messages.upsert', ({ type, messages }) => {
  for (const m of messages) {
    if (m?.message?.protocolMessage) {
      console.log('[EDIT-DEBUG upsert] type=', m.message.protocolMessage.type,
        JSON.stringify(m.message.protocolMessage, null, 2))
    }
  }
  // ...existing logic
})

sock.ev.on('messages.update', (updates) => {
  console.log('[EDIT-DEBUG update]', JSON.stringify(updates, null, 2))
  // ...existing logic
})
```

Confirm whether `type` is `14` (`MESSAGE_EDIT`) and where the new text sits. Then proceed.

---

### Step A — a single, defensive edit extractor (new code, no existing logic touched)

Create `src/whatsapp/edit.util.ts`:

```ts
import { proto } from '@whiskeysockets/baileys'

const MESSAGE_EDIT =
  proto.Message.ProtocolMessage.Type.MESSAGE_EDIT // === 14

export interface EditPayload {
  targetId: string        // ORIGINAL message id to update
  remoteJid: string       // chat scope
  fromMe: boolean
  newText: string
  newRawMessage: proto.IMessage | null // keep for media/caption edits if needed later
  editTs: number          // ms, for idempotency / ordering
}

/** Pulls plain text out of any text-bearing IMessage without touching mention/reply parsing. */
function extractText(msg: proto.IMessage | null | undefined): string {
  if (!msg) return ''
  return (
    msg.conversation ||
    msg.extendedTextMessage?.text ||
    msg.imageMessage?.caption ||
    msg.videoMessage?.caption ||
    msg.documentMessage?.caption ||
    ''
  )
}

/** Path A: an edit riding inside messages.upsert as a protocolMessage. */
export function extractEditFromUpsert(m: proto.IWebMessageInfo): EditPayload | null {
  const pm = m?.message?.protocolMessage
  if (!pm || pm.type !== MESSAGE_EDIT) return null
  const originalKey = pm.key
  if (!originalKey?.id) return null

  const edited = pm.editedMessage?.message ?? (pm.editedMessage as proto.IMessage) ?? null
  return {
    targetId: originalKey.id,
    remoteJid: originalKey.remoteJid || m.key?.remoteJid || '',
    fromMe: !!(originalKey.fromMe ?? m.key?.fromMe),
    newText: extractText(edited),
    newRawMessage: edited,
    editTs: pm.timestampMs ? Number(pm.timestampMs) : Date.now(),
  }
}

/** Path B: an edit arriving via messages.update. Shape varies by version, so be defensive. */
export function extractEditFromUpdate(
  entry: { key: proto.IMessageKey; update: Partial<proto.IWebMessageInfo> }
): EditPayload | null {
  const u = entry?.update as any
  const candidate: proto.IMessage | undefined =
    u?.message?.protocolMessage?.editedMessage?.message ?? // edit wrapped again
    u?.message?.editedMessage?.message ??
    u?.message?.editedMessage ??
    u?.message                                            // some versions put edited content directly here
  if (!entry?.key?.id || !candidate) return null

  // Only treat as an edit if it actually carries text content or an explicit edit marker.
  const text = extractText(candidate)
  const isExplicitEdit =
    u?.message?.protocolMessage?.type === MESSAGE_EDIT || u?.messageStubType != null
  if (!text && !isExplicitEdit) return null

  return {
    targetId: entry.key.id,
    remoteJid: entry.key.remoteJid || '',
    fromMe: !!entry.key.fromMe,
    newText: text,
    newRawMessage: candidate,
    editTs: Date.now(),
  }
}
```

---

### Step B — route edits to UPDATE, and skip the new-message path

In your `messages.upsert` handler, **before** the normal "treat as new message" code:

```ts
import { extractEditFromUpsert, extractEditFromUpdate } from './edit.util'

sock.ev.on('messages.upsert', async ({ type, messages }) => {
  for (const m of messages) {
    // --- EDIT BRANCH (new) ---
    const edit = extractEditFromUpsert(m)
    if (edit) {
      await applyEdit(edit)   // see Step C
      continue                // CRITICAL: do not fall through to insert-as-new
    }
    // --- existing new-message handling unchanged below ---
    // await handleNewMessage(m)
  }
})

sock.ev.on('messages.update', async (updates) => {
  for (const entry of updates) {
    const edit = extractEditFromUpdate(entry as any)
    if (edit) {
      await applyEdit(edit)
      continue
    }
    // --- existing ack/receipt/delete handling unchanged below ---
  }
})
```

> If a single edit triggers **both** events in your version, that's fine — `applyEdit` is idempotent (Step C guards on `editTs`).

---

### Step C — `applyEdit`: update-by-id, preserve everything, emit an update

```ts
import { messageRepo } from '../messages/message.repository'
import { emitToChat } from '../realtime/emitter'

export async function applyEdit(edit: EditPayload): Promise<void> {
  // 1) Find existing row by ORIGINAL id, scoped to the chat (and your session/account).
  const existing = await messageRepo.findByWaId(edit.targetId, edit.remoteJid)

  // 2) Race guard: edit may arrive before the original was stored.
  if (!existing) {
    await messageRepo.bufferPendingEdit(edit)   // store; apply when the original lands
    return
  }

  // 3) Idempotency: ignore stale/duplicate edits.
  if (existing.editedAt && existing.editedAt >= edit.editTs) return

  // 4) UPDATE ONLY the editable fields. Never overwrite preserved metadata.
  await messageRepo.updateEditedMessage(existing.id, {
    text: edit.newText,
    isEdited: true,
    editedAt: edit.editTs,
    // DO NOT set: senderName, createdAt/sentAt, reactions, replyTo/quoted, ackStatus, mediaUrl, mentions
  })

  // 5) Emit a TARGETED UPDATE (not a new-message event).
  emitToChat(edit.remoteJid, 'message:edited', {
    id: existing.id,            // the id your frontend already uses as the key
    waId: edit.targetId,
    text: edit.newText,
    isEdited: true,
    editedAt: edit.editTs,
  })
}
```

**Repository** (`message.repository.ts`) — add `updateEditedMessage`, `findByWaId`, and (optional) pending-edit buffer. Match SQL/ORM to yours:

```ts
// SQL example
async updateEditedMessage(id: string, p: { text: string; isEdited: boolean; editedAt: number }) {
  await db.query(
    `UPDATE messages
        SET text = $1, is_edited = $2, edited_at = $3, updated_at = now()
      WHERE id = $4`,
    [p.text, p.isEdited, p.editedAt, id]
  )
}

async findByWaId(waId: string, remoteJid: string) {
  // Match on the WhatsApp message id within the chat scope.
  // Add session_id/account_id to the WHERE clause if you are multi-tenant.
  const { rows } = await db.query(
    `SELECT * FROM messages WHERE wa_id = $1 AND remote_jid = $2 LIMIT 1`,
    [waId, remoteJid]
  )
  return rows[0] ?? null
}
```

> **Schema:** if you don't already store `wa_id` (the Baileys `key.id`) and `is_edited` / `edited_at`, add them. `wa_id` is what makes reconciliation deterministic.
>
> ```sql
> ALTER TABLE messages ADD COLUMN IF NOT EXISTS wa_id     TEXT;
> ALTER TABLE messages ADD COLUMN IF NOT EXISTS is_edited BOOLEAN DEFAULT FALSE;
> ALTER TABLE messages ADD COLUMN IF NOT EXISTS edited_at BIGINT;
> CREATE INDEX IF NOT EXISTS idx_messages_wa_id ON messages (wa_id, remote_jid);
> ```
> When inserting **new** messages (existing path, leave the rest alone), make sure `wa_id` is populated from `msg.key.id`. If it already is, no change needed.

---

### Step D — frontend: update in place, never append

**Store / reducer** (`messagesSlice.ts`). Add an `applyEdit` case keyed by the **same id** the backend emits:

```ts
// reducer
applyEdit(state, action: { payload: { id: string; text: string; isEdited: boolean; editedAt: number } }) {
  const msg = state.byId[action.payload.id]   // <-- must be keyed by the same id used everywhere
  if (!msg) return                              // unknown -> ignore (or buffer; see edge cases)
  if (msg.editedAt && msg.editedAt >= action.payload.editedAt) return // idempotent
  // Mutate ONLY text + edit flags. Spread preserves sender, timestamps, reactions, replyTo, ack.
  state.byId[action.payload.id] = {
    ...msg,
    text: action.payload.text,
    isEdited: true,
    editedAt: action.payload.editedAt,
  }
}
```

**Socket binding** (wherever you bind incoming socket events):

```ts
socket.on('message:edited', (p) => dispatch(applyEdit(p)))
// IMPORTANT: do NOT route this through your 'message:new' / addMessage handler.
```

> **Keying must be consistent.** If your store currently keys messages by a client-generated UUID instead of the server/WhatsApp id, the edit will never match. Make the new-message path key by the **same** id the backend uses (the DB `id`, which is tied to `wa_id`). This is within allowed scope (reconciliation by ID) and does not change send/reply/media logic.

**Bubble component** (`MessageBubble.tsx`) — show the badge, render latest text only:

```tsx
<div className="bubble">
  <span className="text">{message.text}</span>
  {message.isEdited && <span className="edited-label">Edited</span>}
  <span className="time">{formatTime(message.editedAt ?? message.sentAt)}</span>
</div>
```

Render the **single** `message.text` field — do not concatenate or keep an `originalText`. The old text must not be displayed anywhere.

---

## 5. RISKS

1. **Falling through to insert.** If you forget `continue` after `applyEdit`, the edit is *also* inserted as a new message → duplicate. (Guarded by the `continue` in Step B.)
2. **Wrong id scope in multi-tenant setups.** `findByWaId` must include `session_id`/`account_id` if `wa_id` can collide across accounts. Add it to the WHERE clause.
3. **Overwriting preserved fields.** Using a full-object replace instead of a partial update wipes reactions/reply/ack. Both backend (`updateEditedMessage`) and frontend (spread) update **only** text + edit flags — keep it that way.
4. **Double-fire (upsert *and* update).** Some versions emit both. The `editedAt` idempotency guard makes the second one a no-op. Don't remove it.
5. **Media/caption edits.** This guide updates text/caption. If a media edit changes the media itself, that's media logic (out of scope) — leave it untouched; only the caption text updates.
6. **Frontend key drift.** If new messages and edits are keyed differently, edits silently miss. Verify both paths use the identical id.

---

## 6. EDGE CASES

| Case | Handling |
|---|---|
| Edit arrives **before** original is stored (race) | `bufferPendingEdit`; flush when the original is inserted (apply latest buffered edit on insert). Or no-op and rely on a later full sync — but buffering is more correct. |
| **Multiple edits** in sequence | Always update in place; `editedAt` guard ensures only the newest wins, regardless of arrival order. |
| Edit of a **reply** message | Update text only; `replyTo`/quoted metadata is never written → reply preserved. |
| Edit of a **mention** message | Pass through `newText` (and `newRawMessage` for contextInfo) into your *existing* mention renderer; do not re-implement mention parsing. |
| Edit on a **group** message | Same flow; `remoteJid` is the group JID. `findByWaId` scoping by `remoteJid` already covers it. |
| Edit **expired window** (~15 min) | <cite index="1-1">Message edits are limited to approximately 15 minutes after sending</cite>, so late edits simply won't arrive — no special handling needed. |
| Empty/whitespace edited text | If `newText` is empty and it's not a media caption, ignore (likely a non-text protocol message), to avoid blanking a bubble. |
| **Refresh / re-login** | Because the DB row is updated (text + `is_edited` + `edited_at`), the edited version is what loads from history. No client-only state means it survives reload and logout/login. |
| Own (`fromMe`) message edited from another device | Same path; `fromMe` is preserved from the original key. |

---

## 7. TEST CASES

Map directly to your acceptance list:

1. **Edit propagates instantly.** Send a message → confirm it renders → edit on WhatsApp within 15 min → portal bubble text changes in place, no duplicate appears, `Edited` shows. ✅
2. **Edit mention message.** Original `hello @Akash` → edit to `@Akash Yadav hi` → only the latest mention renders; mention styling still applied by existing renderer. ✅
3. **Edit reply message.** Reply to a message, then edit the reply text → quoted/reply preview unchanged, only reply text updates. ✅
4. **Refresh persistence.** After edit, hard-refresh the portal → edited text + `Edited` still shown (proves DB was updated, not just socket state). ✅
5. **Logout/login persistence.** Log out, log back in → edited version loads from history. ✅
6. **Group messages.** Edit a message in a group chat → edited version shows for that bubble only. ✅

**Additional regression checks (must stay green — proves nothing out of scope broke):**
- Sending a brand-new message still inserts and renders normally.
- Reactions/ack/delivery ticks on the edited message are unchanged after edit.
- Deleting a message still works (separate `REVOKE` protocol type, untouched).
- Notifications fire on new messages but **not** on edits (edits go through `message:edited`, not `message:new`).

**Unit-level assertions:**
```ts
expect(extractEditFromUpsert(editFixture)).toEqual({
  targetId: 'ORIGINAL_MESSAGE_ID',
  remoteJid: '...',
  fromMe: false,
  newText: '@Akash Yadav hi',
  newRawMessage: expect.anything(),
  editTs: expect.any(Number),
})
// applyEdit twice with same editTs -> single DB update, single emit (idempotent)
```

---

## Implementation order (fastest path to green)

1. **Step 0** — log the real edit payload in *your* Baileys version (5 min). Confirm Path A vs B and the text location.
2. **Schema** — ensure `wa_id`, `is_edited`, `edited_at` exist and `wa_id` is populated on insert.
3. **Step A + C** — add `edit.util.ts`, `applyEdit`, and repo methods.
4. **Step B** — wire detection into `messages.upsert` *and* `messages.update` (with `continue`).
5. **Step D** — add the frontend `applyEdit` reducer, bind `message:edited`, add the `Edited` badge; verify keying is consistent.
6. Run Test Cases 1–6 + regressions. Remove the Step 0 debug logs.

The single most likely line that fixes your specific bug: adding the `extractEditFromUpsert` branch with `continue` in `messages.upsert`, plus matching the frontend store key to the backend `id`. Everything else hardens it against the edge cases.
