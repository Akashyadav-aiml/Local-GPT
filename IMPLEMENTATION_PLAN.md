# Implement Persistent 24×7 WhatsApp Sync Architecture

## Current Stack

Frontend:

* Next.js 14
* React 18
* socket.io-client
* QR rendering

Backend:

* Express.js
* Baileys
* Socket.IO
* PostgreSQL (pg raw SQL)

Current architecture:

* PostgreSQL = source of truth
* Socket.IO = realtime nudge only

This architecture direction is correct.

However, there is still a critical issue:

---

# CURRENT BUG

When employees close the frontend/browser:

* new WhatsApp messages are not consistently stored or visible later
* reconnect recovery is incomplete
* frontend lifecycle still indirectly affects sync reliability

Current behavior acts too much like:

* temporary websocket chat app

instead of:

* persistent WhatsApp sync server

---

# MAIN GOAL

Transform system into:

# Persistent WhatsApp Sync Service

Requirements:

* backend WhatsApp service must run 24×7 independently
* frontend online/offline state must NOT affect message storage
* all incoming WhatsApp messages must persist into PostgreSQL immediately
* frontend reopening must always restore complete history from DB
* temporary frontend closure should NEVER lose messages
* reconnect recovery should replay missed messages safely

---

# CRITICAL ARCHITECTURE RULE

Frontend is NOT source of truth.

Correct flow:

WhatsApp
↓
Baileys Service
↓
Persist Into PostgreSQL
↓
Emit Socket.IO Event
↓
Frontend UI Updates

Socket.IO only provides realtime UX.

Database stores permanent history.

---

# REQUIRED IMPLEMENTATION

# 1. DECOUPLE FRONTEND FROM WHATSAPP SERVICE

Current bug likely:
frontend lifecycle indirectly affects WhatsApp sync.

Fix:

* WhatsApp service must start independently at backend boot
* frontend disconnect must NOT stop Baileys listeners
* backend must continue syncing even if all employees logout

Implement startup flow:

server.js
→ whatsappService.start()
→ attach Baileys listeners
→ keep service alive permanently

Even if:

* browser closes
* websocket disconnects
* employees offline

backend must continue:

* receiving messages
* storing messages
* syncing groups

---

# 2. IMPLEMENT CENTRAL MESSAGE PERSISTENCE PIPELINE

Create one shared function:

persistIncomingMessage(message)

This function must:

* extract text
* extract sender
* extract timestamp
* classify type
* download media
* store media path
* insert into PostgreSQL
* update groups table
* update sync_state
* emit Socket.IO event

Both:

* realtime messages
* reconnect replay messages

must use SAME persistence function.

---

# 3. HANDLE BOTH REALTIME + HISTORY EVENTS

Currently system likely processes only:

messages.upsert

This is insufficient.

Need to additionally implement:

messaging-history.set

Required implementation:

sock.ev.on("messages.upsert", async ({ messages }) => {
for (const msg of messages) {
await persistIncomingMessage(msg)
}
})

sock.ev.on("messaging-history.set", async ({ messages }) => {
for (const msg of messages) {
await persistIncomingMessage(msg)
}
})

This is critical for:

* reconnect recovery
* missed-message replay
* temporary disconnect sync

---

# 4. ENSURE SAFE REPLAY / DEDUPE

Keep DB constraint:

UNIQUE (whatsapp_message_id, group_id)

And:

INSERT ... ON CONFLICT DO NOTHING

This allows:

* replay safety
* reconnect recovery
* duplicate prevention

---

# 5. IMPLEMENT BACKEND RECONNECT LOGIC

Inside:

sock.ev.on("connection.update")

Handle:

* close
* reconnecting
* open
* loggedOut

Requirements:

* exponential reconnect retry
* automatic session restore
* no frontend dependency
* continue syncing after reconnect

Reconnect flow:
1s → 2s → 5s → 10s → 30s max

---

# 6. PERSISTENT AUTH SESSION

Use:
useMultiFileAuthState()

Store auth inside:

backend/auth_session/

Persist:

* creds.json
* keys/

Requirements:

* survive backend restart
* avoid repeated QR scans
* reconnect automatically

QR should appear ONLY:

* first login
* loggedOut session
* manual session reset

---

# 7. IMPLEMENT BACKGROUND HEARTBEAT MONITOR

Add watchdog service.

Track:

* last WhatsApp event timestamp
* last successful ping
* last received message
* connection health

If:

* stale connection
* no activity for X mins

Then:

* trigger reconnect automatically

Prevent silent dead sessions.

---

# 8. FRONTEND MUST ALWAYS FETCH FROM DATABASE

Frontend should NEVER depend on websocket history.

On:

* app load
* reconnect
* visibilitychange
* browser reopen
* socket reconnect

always:

* fetch latest groups from DB
* fetch latest messages from DB
* restore full history

Required API flow:

GET /groups
GET /groups/:id/messages?before=&limit=

Realtime websocket only:

* appends live updates

---

# 9. IMPLEMENT OFFLINE FRONTEND RECOVERY FLOW

Expected scenario:

1 PM:
employee closes browser

2 PM:
clients send messages

Backend still:
WhatsApp → Baileys → PostgreSQL

3 PM:
employee reopens portal

Frontend:

* fetches DB history
* loads missed messages
* restores full state

Result:
No messages lost.

---

# 10. BACKEND MUST RUN 24×7

Run backend independently using:

* PM2
  OR
* Docker
  OR
* systemd

Example:

pm2 start src/server.js --name whatsapp-sync

Backend must continue running:

* even if no employees online
* even if frontend closed

---

# 11. FINAL EXPECTED BEHAVIOR

After implementation:

* employees can close browser safely
* WhatsApp sync continues 24×7
* PostgreSQL continuously stores messages
* reconnect replay works
* frontend always restores missed history
* Socket.IO becomes optional UX layer only
* system behaves like persistent shared WhatsApp inbox

NOT like temporary websocket chat app.
