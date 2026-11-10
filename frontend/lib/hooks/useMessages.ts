"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { getJSON } from "@/lib/api";
import {
  useOnReconnect,
  useRealtime,
  useSocketEvent,
} from "@/lib/realtime";
import type { Message } from "@/lib/types";

type Update = {
  id: string;
  chatId: string;
  // Backend emits any subset of these on a single message-update event
  // (delivery-status change, delete-for-everyone revoke, delete-for-me
  // toggle, reaction change, protocol MESSAGE_EDIT). Each field is patched
  // only when present so a delete event doesn't wipe a previously-set
  // status, and a status event doesn't wipe a previously-set deleted flag.
  status?: number;
  // Outbound send-failure flag. true when the outbox dead-lettered the send,
  // false when a retry returns it to the in-flight state. Patched only when
  // present so an unrelated update (status/reaction/edit) never toggles it.
  failed?: boolean;
  deletedForEveryoneAt?: number | null;
  deletedForUserIds?: number[];
  reactions?: Message["reactions"];
  // Protocol MESSAGE_EDIT — new text + edit timestamp from the WhatsApp
  // edit envelope. id stays the same so the bubble updates in place.
  text?: string;
  preview?: string;
  editedAt?: number | null;
};

/**
 * Socket emits from sessionManager._normalize ship the quoted-reply
 * fields FLAT on the row (quotedId / quotedChatId / quotedSender /
 * quotedPreview / quotedType). REST getMessages returns them as a nested
 * `quoted` object. Normalise here so display code (ChatPanel / QuotedBlock)
 * always reads `m.quoted` regardless of source — without this shim the
 * optimistic-echo reconciliation replaces the optimistic bubble (which
 * had a nested `quoted`) with the socket echo (which doesn't), and the
 * QuotedBlock disappears from outgoing replies.
 */
function normalizeMessageShape(m: any): Message {
  if (m && m.quoted === undefined && m.quotedId) {
    return {
      ...m,
      quoted: {
        id: m.quotedId,
        chatId: m.quotedChatId || null,
        sender: m.quotedSender || null,
        preview: m.quotedPreview || "",
        type: m.quotedType || "text",
      },
    };
  }
  return m;
}

// Stable order = (ts ASC, id ASC). The id tiebreak matters when multiple
// users hit send within the same Baileys batch — without it, the same set
// of messages can render in a different order on each client (browser /
// React reconcile dependent on socket arrival order). With (ts, id) every
// client converges to the identical sequence.
//
// IMPORTANT: do NOT `| 0` the timestamps. Bitwise OR coerces to 32-bit
// signed int, which wraps any value > 2^31 ms (~1970-01-25). Every real
// WhatsApp timestamp blows that ceiling, so `a.ts | 0` returns garbage
// and `mergeIncoming` inserts new messages at the wrong index — leaving
// `messages.at(-1)` pointing at a stale row and the scroll-to-bottom
// effect parking the viewport away from the just-arrived bubble.
function compareMessages(a: Message, b: Message): number {
  const ta = Number(a.ts) || 0;
  const tb = Number(b.ts) || 0;
  if (ta !== tb) return ta - tb;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

// Insert a single incoming message into the existing buffer. Dedup by id
// (idempotent against socket replay + REST race + reconnect history). Find
// the correct (ts, id) slot via linear scan from the tail — fast for the
// common case of "appending the newest message". Returns the same array
// reference when the message is a duplicate so React skips the re-render.
function mergeIncoming(cur: Message[], m: Message): Message[] {
  if (cur.some((x) => x.id === m.id)) return cur;

  // Optimistic-echo reconciliation. A message we just sent comes back from the
  // socket with its real (Baileys) id while our temporary `local-*` bubble is
  // still on screen — and BEFORE the /send POST response's reconcileId runs.
  // Dedup-by-id alone would render a second identical bubble for 1-2s (the
  // "ghost bubble"). Match the echo to the pending local bubble by content and
  // replace it in place, keeping the sender fields the echo lacks
  // (senderRole/Id/Name, set at optimistic-add time). Guarded to real-id
  // fromMe rows so optimisticAdd (which passes a local-* id) still inserts
  // normally and two distinct identical sends stay two bubbles.
  if (m.fromMe && !String(m.id).startsWith("local-")) {
    const mi = cur.findIndex(
      (x) =>
        x.fromMe &&
        typeof x.id === "string" &&
        x.id.startsWith("local-") &&
        x.type === m.type &&
        (x.text || "") === (m.text || "") &&
        Math.abs((Number(x.ts) || 0) - (Number(m.ts) || 0)) < 60_000
    );
    if (mi !== -1) {
      const optim = cur[mi];
      const next = cur.slice();
      next[mi] = {
        ...m,
        senderRole: m.senderRole ?? optim.senderRole,
        senderId: m.senderId ?? optim.senderId,
        senderName: m.senderName ?? optim.senderName,
        // Safety net: if the echo somehow lacks `quoted` (older Baileys
        // build / contextInfo stripped), keep the optimistic snapshot so
        // the QuotedBlock survives the replace.
        quoted: m.quoted ?? optim.quoted,
      };
      return next;
    }
  }

  let i = cur.length;
  while (i > 0 && compareMessages(cur[i - 1], m) > 0) i--;
  if (i === cur.length) return [...cur, m];
  const next = cur.slice();
  next.splice(i, 0, m);
  return next;
}

// Merge a server snapshot (REST GET /messages/:id) with the current buffer.
// Refetch race: between the request and the response, new messages can
// arrive via socket. A plain `setMessages(serverRows)` would clobber them
// until the next emit. Instead, union by id with server-row preference
// (server is canonical for any row it knows about; current state keeps
// optimistic local-* rows + post-snapshot echoes), then sort by (ts, id).
//
// Sender-field preservation: when the server returns a row with NULL
// senderName/Role/Id but our local state already has them (set during
// optimistic add, before the backend attribution backfill ran), keep the
// local values. A REST refetch must never visually erase an attribution
// the client knows about — the only durable source of truth is the DB,
// but during the few-second window where the backend is healing a NULL
// row, we should not regress the bubble label.
function mergeBatch(cur: Message[], serverRows: Message[]): Message[] {
  const byId = new Map<string, Message>();
  for (const m of cur) byId.set(m.id, m);
  for (const s of serverRows) {
    const local = byId.get(s.id);
    if (!local) {
      byId.set(s.id, s);
      continue;
    }
    // The attribution-preservation below exists for OUTBOUND rows: an
    // optimistic bubble knows its sender before the backend has finished
    // stamping replied_by_user_id, and a refetch must not blank that out.
    // It must NOT apply to inbound rows. getMessages deliberately resolves
    // senderName to NULL when the stored sender is the chat's own jid (the
    // broken group-history shape), while the socket path ships the raw
    // stored value — the group's own subject. With a blanket `??`, that
    // null reads as "no answer", the socket's group name wins, and the
    // group renders as the author of its members' messages forever.
    // Server is canonical for inbound; only outbound keeps the local value.
    const keepLocalAttribution = !!local.fromMe || String(local.id).startsWith("local-");
    byId.set(s.id, {
      ...s,
      senderName: keepLocalAttribution ? (s.senderName ?? local.senderName) : s.senderName,
      senderRole: s.senderRole ?? local.senderRole,
      senderId: s.senderId ?? local.senderId,
    });
  }
  const out = Array.from(byId.values());
  out.sort(compareMessages);
  return out;
}

/**
 * Live messages for a single chat, scoped to a WhatsApp session.
 *
 * When sessionId OR chatId changes, the current message buffer is dropped
 * immediately so the user never sees mixing of two sessions' messages.
 */
export function useMessages(sessionId: string | null, chatId: string | null) {
  const rt = useRealtime();
  const [messages, setMessages] = useState<Message[]>([]);
  const [loading, setLoading] = useState(false);
  // The chat whose first REST load has finished (success or failure). Until
  // it matches the open chat, an empty list means "not loaded yet", not
  // "no messages" — the panel shows its skeleton instead.
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const keyRef = useRef<string | null>(null);
  keyRef.current = sessionId && chatId ? `${sessionId}::${chatId}` : null;
  // Synchronous ref of the active chatId. Used inside socket handlers so
  // they always see the LATEST chat without having to re-register the
  // listener every time the user switches chats (closing the off/on gap
  // that was silently dropping messages arriving mid-switch).
  const chatIdRef = useRef<string | null>(chatId);
  chatIdRef.current = chatId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // messagesRef tracks current state without re-running refetch when state
  // changes. Used to decide whether to flip `loading=true` — only when the
  // buffer is empty (first paint), never on tab-return / reconnect refetches
  // where we already have data. Prevents the skeleton-spinner from flashing
  // every time the user alt-tabs back to the window.
  const messagesRef = useRef<Message[]>(messages);
  messagesRef.current = messages;

  const refetch = useCallback(async () => {
    if (!sessionId || !chatId) return;
    const myKey = `${sessionId}::${chatId}`;
    const isFirstLoad = messagesRef.current.length === 0;
    if (isFirstLoad) setLoading(true);
    try {
      const m = await getJSON<Message[]>(
        `/api/wa/company/messages/${encodeURIComponent(chatId)}`
      );
      if (!mountedRef.current || keyRef.current !== myKey) return;
      // Functional setState + mergeBatch. Critical for the concurrent
      // multi-user case: if 4 messages arrive via socket during the time
      // this refetch was in flight, a plain `setMessages(m)` would drop
      // any rows the server didn't know about at query time. mergeBatch
      // takes the union by id, sorts deterministically, and preserves
      // any optimistic local-* rows that haven't been reconciled yet.
      setMessages((cur) => mergeBatch(cur, m));
    } catch {
      // Sockets will repopulate.
    } finally {
      if (isFirstLoad && mountedRef.current && keyRef.current === myKey) {
        setLoading(false);
      }
      if (mountedRef.current && keyRef.current === myKey) setLoadedKey(myKey);
    }
  }, [sessionId, chatId]);

  /**
   * Page older rows straight out of Postgres, keyset-style (`?before=<ts>`).
   *
   * This is deliberately NOT the same thing as the "Load earlier" history
   * fetch: that one calls POST /history, which asks WhatsApp to re-deliver
   * messages over the wire — an anti-ban-sensitive operation (see the
   * 2026-08-17 incident). For any message the DB already holds, going back
   * to WhatsApp is both slower and riskier than a plain indexed query.
   * So: read from Postgres first, and only fall back to the WhatsApp fetch
   * once the DB genuinely has nothing older.
   *
   * Returns the number of NEW rows added, so the caller can distinguish
   * "got a page" from "the DB is exhausted".
   */
  const loadOlder = useCallback(
    async (limit = 200): Promise<number> => {
      if (!sessionId || !chatId) return 0;
      const myKey = `${sessionId}::${chatId}`;
      const cur = messagesRef.current;
      // Buffer is kept sorted by (ts, id), so [0] is the oldest row we hold.
      const oldestTs = cur.length ? Number(cur[0]?.ts) || 0 : 0;
      if (!oldestTs) return 0;
      try {
        const older = await getJSON<Message[]>(
          `/api/wa/company/messages/${encodeURIComponent(chatId)}?before=${oldestTs}&limit=${limit}`
        );
        if (!mountedRef.current || keyRef.current !== myKey) return 0;
        if (!Array.isArray(older) || older.length === 0) return 0;
        const known = new Set(cur.map((x) => x.id));
        const fresh = older.filter((x) => !known.has(x.id)).length;
        if (fresh > 0) setMessages((c) => mergeBatch(c, older));
        return fresh;
      } catch {
        return 0;
      }
    },
    [sessionId, chatId]
  );

  // Drop stale buffer immediately on key change.
  useEffect(() => {
    setMessages([]);
  }, [sessionId, chatId]);

  useEffect(() => {
    if (!sessionId || !chatId) return;
    refetch();
    // A new message can be committed to the DB AFTER the initial REST
    // snapshot ran but BEFORE its response lands. mergeBatch dedups, so a
    // single delayed second refetch is idempotent and closes that narrow
    // race window without polling forever.
    const key = `${sessionId}::${chatId}`;
    const t = setTimeout(() => {
      if (keyRef.current === key) refetch();
    }, 750);
    return () => clearTimeout(t);
  }, [sessionId, chatId, refetch]);

  useOnReconnect(() => {
    if (sessionId && chatId) refetch();
  }, [sessionId, chatId]);

  // Tab returning to foreground: refetch from DB so messages that landed
  // while hidden are surfaced. Socket events alone are not enough — a tab
  // can be backgrounded long enough for the websocket to disconnect and
  // miss live emits, even when the backend persisted them fine.
  // Both visibilitychange AND window.focus, debounced to 5s so rapid
  // alt-tabs / dev-tools toggles don't cause a flicker storm.
  const lastRefetchAtRef = useRef(0);
  useEffect(() => {
    if (!sessionId || !chatId) return;
    const guarded = () => {
      const now = Date.now();
      if (now - lastRefetchAtRef.current < 5000) return;
      lastRefetchAtRef.current = now;
      refetch();
    };
    const onVis = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        guarded();
      }
    };
    const onFocus = () => guarded();
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("focus", onFocus);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("focus", onFocus);
    };
  }, [sessionId, chatId, refetch]);

  // Empty deps + chatIdRef comparison. The listener stays attached for the
  // lifetime of the hook so a message arriving during a chat switch is
  // never dropped in the off/on gap that deps-driven re-registration used
  // to create. chatIdRef is updated synchronously on every render so the
  // handler always sees the current active chat.
  //
  // useSocketEvent itself does `sock.on(event, cb)` + cleanup `sock.off`
  // so there's no duplicate-listener accumulation across re-renders.
  //
  // Subscribes to BOTH event names — backend emits `message` (legacy) +
  // `new_message` (canonical) for the same payload. mergeIncoming dedupes
  // by id, so a duplicate from either event lands as a no-op.
  const onIncoming = (source: string) => (raw: Message) => {
    const m = normalizeMessageShape(raw);
    if (!m || m.chatId !== chatIdRef.current) return;
    if (process.env.NEXT_PUBLIC_DEBUG_MESSAGES === "1") {
      // eslint-disable-next-line no-console
      console.debug(
        `[SOCKET_RECEIVED] event=${source} id=${m.id} chatId=${m.chatId} ts=${m.ts}`
      );
    }
    setMessages((cur) => {
      const next = mergeIncoming(cur, m);
      if (
        process.env.NEXT_PUBLIC_DEBUG_MESSAGES === "1" &&
        next !== cur
      ) {
        // eslint-disable-next-line no-console
        console.debug(
          `[STATE_UPDATED] id=${m.id} count=${next.length}`
        );
      }
      return next;
    });
  };
  useSocketEvent<Message>("message", onIncoming("message"), []);
  useSocketEvent<Message>("new_message", onIncoming("new_message"), []);

  useSocketEvent<Update>(
    "message-update",
    (u) => {
      if (!u || u.chatId !== chatIdRef.current) return;
      // Edit events carry `text`/`editedAt`. Log the full lifecycle so an
      // incoming-edit that fails to repaint can be diagnosed from the console
      // alone. Outgoing and incoming edits take the IDENTICAL path here —
      // matching is by message id only, with NO fromMe condition.
      const isEdit = u.text !== undefined || u.editedAt !== undefined;
      if (isEdit) {
        // eslint-disable-next-line no-console
        console.log(
          `[EDIT_EVENT_RECEIVED] id=${u.id} chatId=${u.chatId} editedAt=${u.editedAt} text=${JSON.stringify(u.text)}`
        );
      }
      setMessages((cur) => {
        const found = cur.some((m) => m.id === u.id);
        if (isEdit && !found) {
          // eslint-disable-next-line no-console
          console.warn(`[EDIT_MESSAGE_NOT_FOUND] id=${u.id} (not in current buffer)`);
        }
        return cur.map((m) => {
          if (m.id !== u.id) return m;
          if (isEdit) {
            // eslint-disable-next-line no-console
            console.log(`[EDIT_MESSAGE_FOUND] id=${m.id} fromMe=${m.fromMe} oldText=${JSON.stringify(m.text)}`);
          }
          // Edit idempotency: a late/out-of-order edit must not overwrite
          // a newer one already shown. Mirrors the WHERE-clause guard in
          // applyMessageEdit on the backend. Only gates the text/preview
          // swap — status/reaction/delete patches still apply because
          // their freshness is tracked elsewhere.
          if (
            u.text !== undefined &&
            u.editedAt !== undefined &&
            m.editedAt &&
            u.editedAt <= m.editedAt
          ) {
            return m;
          }
          const patched: Message = { ...m };
          if (u.status !== undefined) {
            patched.status = u.status;
            // Any forward status advance (SERVER_ACK+) means the send did go
            // out — clear a stale failed marker so the bubble can't show both
            // a check and a failure. Mirrors the backend send_failed_at reset.
            if (u.status >= 2) patched.failed = false;
          }
          if (u.failed !== undefined) patched.failed = u.failed;
          if (u.deletedForEveryoneAt !== undefined) {
            patched.deletedForEveryoneAt = u.deletedForEveryoneAt;
          }
          if (u.deletedForUserIds !== undefined) {
            patched.deletedForUserIds = u.deletedForUserIds;
          }
          if (u.reactions !== undefined) patched.reactions = u.reactions;
          // Protocol MESSAGE_EDIT: swap text in place + stamp editedAt so
          // the WhatsApp-style "edited" tag renders next to the time.
          if (u.text !== undefined) patched.text = u.text;
          if (u.preview !== undefined) patched.preview = u.preview;
          if (u.editedAt !== undefined) patched.editedAt = u.editedAt;
          if (isEdit) {
            // eslint-disable-next-line no-console
            console.log(
              `[EDIT_MESSAGE_UPDATED] id=${patched.id} fromMe=${patched.fromMe} newText=${JSON.stringify(patched.text)} editedAt=${patched.editedAt}`
            );
          }
          return patched;
        });
      });
    },
    []
  );

  // `history_updated` (from /api/whatsapp/{resync,recover}) signals that
  // a batch of older messages has been replayed into PG. Live socket
  // events alone don't cover the catchup — those messages land via
  // messaging-history.set with emit:false. Pull the current thread from
  // REST so the timeline backfills without a manual scroll-to-load.
  useSocketEvent(
    "history_updated",
    () => {
      if (chatIdRef.current) refetch();
    },
    []
  );

  // Polling fallback ONLY while the socket is disconnected. Without this,
  // an open thread goes stale whenever the websocket drops — sidebar still
  // updates via useChats' own disconnect-poll (see useChats.ts), so the
  // user sees a fresh preview in the list but a frozen thread on the
  // right. 10s cadence is tight enough to feel live without hammering the
  // server while reconnect is being attempted.
  useEffect(() => {
    if (!sessionId || !chatId) return;
    if (rt?.state === "connected") return;
    const t = setInterval(refetch, 10_000);
    return () => clearInterval(t);
  }, [sessionId, chatId, rt?.state, refetch]);

  const optimisticAdd = useCallback((m: Message) => {
    setMessages((cur) => mergeIncoming(cur, m));
  }, []);

  const rollback = useCallback((id: string) => {
    setMessages((cur) => cur.filter((m) => m.id !== id));
  }, []);

  // Mark an outgoing bubble failed (sticky) instead of removing it — the
  // agent keeps a visible record + a retry affordance rather than a vanishing
  // message. Used when the /send POST itself errors (backend unreachable).
  const markFailed = useCallback((id: string) => {
    setMessages((cur) =>
      cur.map((m) => (m.id === id ? { ...m, failed: true } : m))
    );
  }, []);

  // Return a failed bubble to the in-flight ("sending") state on retry.
  const markPending = useCallback((id: string) => {
    setMessages((cur) =>
      cur.map((m) => (m.id === id ? { ...m, failed: false } : m))
    );
  }, []);

  // Reconcile the optimistic bubble's local id with the Baileys-assigned
  // id returned by /send/text or /send/media. Without this, when the WA
  // server echoes the same message back via `messages.upsert`, mergeIncoming
  // sees a different id and appends a duplicate — the user briefly sees
  // their own message twice (ghost bubble).
  const reconcileId = useCallback((tempId: string, realId: string) => {
    if (!realId || tempId === realId) return;
    setMessages((cur) => {
      const optim = cur.find((m) => m.id === tempId);
      if (!optim) return cur;
      const realExists = cur.some((m) => m.id === realId);
      if (realExists) {
        // Socket echo beat the POST response, so a row with the real id
        // already exists. The echo payload usually lacks fields only the
        // sender's client knows (senderRole/Id/Name from useAuth in the
        // optimistic add). Layer those onto the real row instead of dropping
        // them, then drop the temp. `?? optim.X` keeps server-provided
        // values intact when they're already populated.
        return cur
          .filter((m) => m.id !== tempId)
          .map((m) =>
            m.id === realId
              ? {
                  ...m,
                  senderRole: m.senderRole ?? optim.senderRole,
                  senderId: m.senderId ?? optim.senderId,
                  senderName: m.senderName ?? optim.senderName,
                }
              : m
          );
      }
      return cur.map((m) => (m.id === tempId ? { ...m, id: realId } : m));
    });
  }, []);

  return {
    messages,
    loading,
    ready: loadedKey !== null && loadedKey === keyRef.current,
    connection: rt?.state ?? "disconnected",
    refetch,
    loadOlder,
    optimisticAdd,
    rollback,
    reconcileId,
    markFailed,
    markPending,
  };
}
