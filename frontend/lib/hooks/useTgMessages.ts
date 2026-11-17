"use client";
// Messages of one Telegram chat: REST seed (newest page), older pages on
// demand, live merges from `tg:message` / `tg:message-update`, and optimistic
// sends. Postgres is the truth; the socket is a nudge, so a reconnect reloads.
// Separate from the WhatsApp hooks (lib/hooks/useMessages.ts) on purpose.

import { useCallback, useEffect, useRef, useState } from "react";
import { useOnReconnect, useSocketEvent } from "@/lib/realtime";
import { notify } from "@/lib/notify";
import {
  deleteTgMessage,
  editTgMessage,
  listTgMessages,
  newClientId,
  sendTgMedia,
  sendTgText,
  tgErrorText,
  type TgMessage,
  type TgMessageEvent,
  type TgMessageType,
} from "@/lib/telegram";

const PAGE = 50;

/** A message as the inbox shows it: server rows plus local (optimistic) ones. */
export type TgUiMessage = TgMessage & {
  /** Local bubble: waiting for the server, or the send failed. */
  local?: "pending" | "failed";
  /** Object URL of the file being sent (local media bubbles). */
  localUrl?: string;
  /** Upload progress 0-100 (local media bubbles). */
  progress?: number;
};

type Outgoing =
  | { kind: "text"; text: string; replyTo?: string }
  | { kind: "media"; file: File; caption?: string; replyTo?: string; voice?: boolean };

function mediaTypeOf(file: File, voice: boolean): TgMessageType {
  if (voice) return "voice";
  const mime = file.type || "";
  if (mime.startsWith("image/") && mime !== "image/svg+xml") return "photo";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return "document";
}

function byTs(a: TgUiMessage, b: TgUiMessage): number {
  return a.ts - b.ts;
}

export function useTgMessages(peerId: string, me: { id: number; name: string } | null) {
  const [messages, setMessages] = useState<TgUiMessage[]>([]);
  const [ready, setReady] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const peerRef = useRef(peerId);
  peerRef.current = peerId;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const outgoing = useRef(new Map<string, Outgoing>());
  const loadingOlderRef = useRef(false);
  const hasMoreRef = useRef(hasMore);
  hasMoreRef.current = hasMore;

  /** Insert or replace one server row: by msgId, else the local bubble with its clientId. */
  const upsert = useCallback((msg: TgMessage, opts: { insert: boolean }) => {
    setMessages((cur) => {
      const i = cur.findIndex((m) => m.msgId === msg.msgId);
      if (i >= 0) {
        const next = cur.slice();
        next[i] = msg;
        // A server row now exists for this send: drop a leftover local twin.
        return msg.clientId ? next.filter((m, j) => j === i || !(m.local && m.clientId === msg.clientId)) : next;
      }
      if (msg.clientId) {
        const j = cur.findIndex((m) => m.local && m.clientId === msg.clientId);
        if (j >= 0) {
          const old = cur[j];
          if (old.localUrl) URL.revokeObjectURL(old.localUrl);
          outgoing.current.delete(msg.clientId);
          const next = cur.slice();
          next[j] = msg;
          return next.sort(byTs);
        }
      }
      if (!opts.insert) return cur;
      // Older than the loaded window (and more exists above): the page will bring it.
      const firstServer = cur.find((m) => !m.local);
      if (firstServer && msg.ts < firstServer.ts && hasMoreRef.current) return cur;
      return [...cur, msg].sort(byTs);
    });
  }, []);

  const load = useCallback(async () => {
    const forPeer = peerId;
    try {
      const r = await listTgMessages(forPeer, { limit: PAGE });
      if (peerRef.current !== forPeer) return;
      setMessages((cur) => {
        // Keep local bubbles that the server doesn't know yet.
        const known = new Set(r.messages.map((m) => m.clientId).filter(Boolean));
        const locals = cur.filter((m) => m.local && !known.has(m.clientId));
        return [...r.messages, ...locals].sort(byTs);
      });
      setHasMore(r.hasMore);
      setError(null);
    } catch (e) {
      if (peerRef.current !== forPeer) return;
      setError(tgErrorText(e, "Couldn't load the messages."));
    } finally {
      if (peerRef.current === forPeer) setReady(true);
    }
  }, [peerId]);

  useEffect(() => {
    setMessages([]);
    setReady(false);
    setHasMore(false);
    setError(null);
    load();
  }, [load]);

  // Free object URLs of local media bubbles when the chat closes.
  useEffect(
    () => () => {
      for (const m of messagesRef.current) if (m.localUrl) URL.revokeObjectURL(m.localUrl);
    },
    [peerId],
  );

  useOnReconnect(() => {
    load();
  }, [load]);

  /** Prepend the page before the oldest loaded message. Resolves true if rows were added. */
  const loadOlder = useCallback(async (): Promise<boolean> => {
    if (loadingOlderRef.current || !hasMoreRef.current) return false;
    const oldest = messagesRef.current.find((m) => !m.local);
    if (!oldest) return false;
    const forPeer = peerId;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      const r = await listTgMessages(forPeer, { before: oldest.msgId, limit: PAGE });
      if (peerRef.current !== forPeer) return false;
      const have = new Set(messagesRef.current.map((m) => m.msgId));
      const older = r.messages.filter((m) => !have.has(m.msgId));
      if (older.length > 0) {
        setMessages((cur) => {
          const known = new Set(cur.map((m) => m.msgId));
          return [...older.filter((m) => !known.has(m.msgId)), ...cur].sort(byTs);
        });
      }
      setHasMore(r.hasMore);
      return older.length > 0;
    } catch (e) {
      if (peerRef.current === forPeer) notify.error(tgErrorText(e, "Couldn't load older messages."));
      return false;
    } finally {
      loadingOlderRef.current = false;
      if (peerRef.current === forPeer) setLoadingOlder(false);
    }
  }, [peerId]);

  useSocketEvent<TgMessageEvent>(
    "tg:message",
    (p) => {
      if (p?.message?.peerId === peerRef.current) upsert(p.message, { insert: true });
    },
    [upsert],
  );
  useSocketEvent<TgMessageEvent>(
    "tg:message-update",
    (p) => {
      if (p?.message?.peerId === peerRef.current) upsert(p.message, { insert: false });
    },
    [upsert],
  );

  const patchLocal = useCallback((clientId: string, patch: Partial<TgUiMessage>) => {
    setMessages((cur) => cur.map((m) => (m.local && m.clientId === clientId ? { ...m, ...patch } : m)));
  }, []);

  /** Run (or re-run) the send for one local bubble. */
  const dispatch = useCallback(
    async (forPeer: string, clientId: string, out: Outgoing) => {
      try {
        const r =
          out.kind === "text"
            ? await sendTgText(forPeer, { text: out.text, replyTo: out.replyTo, clientId })
            : await sendTgMedia(
                forPeer,
                { file: out.file, caption: out.caption, replyTo: out.replyTo, clientId, voice: out.voice },
                (pct) => {
                  if (peerRef.current === forPeer) patchLocal(clientId, { progress: pct });
                },
              );
        if (peerRef.current === forPeer && r?.message) upsert(r.message, { insert: true });
        outgoing.current.delete(clientId);
      } catch (e) {
        notify.error(tgErrorText(e, "Couldn't send the message."));
        if (peerRef.current === forPeer) patchLocal(clientId, { local: "failed", progress: undefined });
      }
    },
    [patchLocal, upsert],
  );

  const addLocal = useCallback(
    (clientId: string, out: Outgoing) => {
      const base: TgUiMessage = {
        peerId,
        msgId: `local-${clientId}`,
        fromId: null,
        fromName: null,
        fromMe: true,
        ts: Date.now(),
        text: out.kind === "text" ? out.text : out.caption ?? "",
        entities: [],
        type: out.kind === "text" ? "text" : mediaTypeOf(out.file, !!out.voice),
        media:
          out.kind === "text"
            ? null
            : {
                mime: out.file.type || null,
                size: out.file.size,
                name: out.file.name,
                width: null,
                height: null,
                duration: null,
                downloaded: true,
              },
        replyToMsgId: out.replyTo ?? null,
        forwardedFrom: null,
        editedAt: null,
        deletedAt: null,
        status: null,
        clientId,
        sentBy: me,
        local: "pending",
        localUrl: out.kind === "media" ? URL.createObjectURL(out.file) : undefined,
        progress: out.kind === "media" ? 0 : undefined,
      };
      outgoing.current.set(clientId, out);
      setMessages((cur) => [...cur, base]);
      dispatch(peerId, clientId, out);
    },
    [dispatch, me, peerId],
  );

  const sendText = useCallback(
    (text: string, replyTo?: string) => addLocal(newClientId(), { kind: "text", text, replyTo }),
    [addLocal],
  );

  const sendMedia = useCallback(
    (file: File, opts: { caption?: string; replyTo?: string; voice?: boolean } = {}) =>
      addLocal(newClientId(), { kind: "media", file, ...opts }),
    [addLocal],
  );

  /** Re-send a failed bubble with the same clientId (the server dedupes on it). */
  const retry = useCallback(
    (clientId: string) => {
      const out = outgoing.current.get(clientId);
      if (!out) return;
      patchLocal(clientId, { local: "pending", progress: out.kind === "media" ? 0 : undefined });
      dispatch(peerId, clientId, out);
    },
    [dispatch, patchLocal, peerId],
  );

  /** Drop a failed local bubble. */
  const discard = useCallback((clientId: string) => {
    outgoing.current.delete(clientId);
    setMessages((cur) =>
      cur.filter((m) => {
        if (!(m.local && m.clientId === clientId)) return true;
        if (m.localUrl) URL.revokeObjectURL(m.localUrl);
        return false;
      }),
    );
  }, []);

  const edit = useCallback(
    async (msgId: string, text: string): Promise<boolean> => {
      try {
        const r = await editTgMessage(peerId, msgId, text);
        if (r?.message) upsert(r.message, { insert: false });
        return true;
      } catch (e) {
        notify.error(tgErrorText(e, "Couldn't edit the message."));
        return false;
      }
    },
    [peerId, upsert],
  );

  const remove = useCallback(
    async (msgId: string): Promise<boolean> => {
      try {
        await deleteTgMessage(peerId, msgId);
        // The server keeps the row with deletedAt and pushes tg:message-update;
        // mark it now so the bubble doesn't wait for the socket.
        setMessages((cur) => cur.map((m) => (m.msgId === msgId && !m.deletedAt ? { ...m, deletedAt: Date.now() } : m)));
        return true;
      } catch (e) {
        notify.error(tgErrorText(e, "Couldn't delete the message."));
        return false;
      }
    },
    [peerId],
  );

  return {
    messages,
    ready,
    error,
    hasMore,
    loadingOlder,
    loadOlder,
    reload: load,
    sendText,
    sendMedia,
    retry,
    discard,
    edit,
    remove,
  };
}
