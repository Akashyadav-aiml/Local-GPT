"use client";
// Telegram chat list: search (instant on titles, plus the server's message
// search after a pause), rows with photo, kind icon, preview, time, unread pill.

import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { Megaphone, Pin, Search, Users, X } from "lucide-react";
import { listTgChats, tgListTime, tgTypeLabel, type TgChat } from "@/lib/telegram";
import { TgAvatar } from "./TgAvatar";
import { TgChatListSkeleton } from "./TgSkeleton";

const SEARCH_DEBOUNCE_MS = 300;

export function TgChatList({
  chats,
  loaded,
  selected,
  onSelect,
}: {
  chats: TgChat[];
  /** The first page arrived (until then: skeleton rows). */
  loaded: boolean;
  selected: string | null;
  onSelect: (peerId: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [server, setServer] = useState<{ q: string; chats: TgChat[] } | null>(null);
  const q = query.trim();

  useEffect(() => {
    if (!q) {
      setServer(null);
      return;
    }
    let alive = true;
    const id = window.setTimeout(() => {
      listTgChats({ q, limit: 100 })
        .then((r) => {
          if (alive) setServer({ q, chats: r.chats });
        })
        .catch(() => {});
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      alive = false;
      window.clearTimeout(id);
    };
  }, [q]);

  const shown = useMemo(() => {
    if (!q) return chats;
    const needle = q.toLowerCase();
    const local = chats.filter(
      (c) => c.title.toLowerCase().includes(needle) || (c.username ?? "").toLowerCase().includes(needle),
    );
    if (!server || server.q !== q) return local;
    // Server hits (message text too) after the title matches; live rows win.
    const have = new Set(local.map((c) => c.peerId));
    const live = new Map(chats.map((c) => [c.peerId, c] as const));
    const extra = server.chats.filter((c) => !have.has(c.peerId)).map((c) => live.get(c.peerId) ?? c);
    return [...local, ...extra];
  }, [chats, q, server]);

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="p-2.5">
        <div className="relative">
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-wa-text-muted pointer-events-none" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && query) {
                e.preventDefault();
                setQuery("");
              }
            }}
            placeholder="Search chats"
            aria-label="Search Telegram chats"
            className="w-full h-9 pl-9 pr-8 rounded-lg bg-wa-panel border border-wa-divider text-[13.5px] text-wa-text placeholder:text-wa-text-muted outline-none focus:border-text-accent [&::-webkit-search-cancel-button]:hidden"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="Clear search"
              className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 rounded-full text-wa-text-muted hover:text-wa-text"
            >
              <X size={14} />
            </button>
          )}
        </div>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto">
        {!loaded ? (
          <TgChatListSkeleton />
        ) : shown.length === 0 ? (
          <div className="px-6 py-10 text-center text-[13px] text-wa-text-muted">
            {q ? "No chats match your search." : "No Telegram chats yet."}
          </div>
        ) : (
          shown.map((c) => <Row key={c.peerId} chat={c} active={c.peerId === selected} onSelect={onSelect} />)
        )}
      </div>
    </div>
  );
}

function Row({ chat, active, onSelect }: { chat: TgChat; active: boolean; onSelect: (peerId: string) => void }) {
  const last = chat.lastMessage;
  const unread = chat.unreadCount;
  const preview = last ? last.text || tgTypeLabel(last.type) : "";
  return (
    <button
      type="button"
      onClick={() => onSelect(chat.peerId)}
      aria-current={active ? "true" : undefined}
      className={clsx(
        "w-full flex items-center gap-3 px-3 py-2.5 text-left transition-colors",
        active ? "bg-wa-hover" : "hover:bg-wa-hover/60",
      )}
    >
      <TgAvatar peerId={chat.peerId} title={chat.title} hasPhoto={chat.hasPhoto} size={48} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          {chat.kind === "group" && <Users size={13} className="shrink-0 text-wa-text-muted" aria-label="Group" />}
          {chat.kind === "channel" && <Megaphone size={13} className="shrink-0 text-wa-text-muted" aria-label="Channel" />}
          <span className="flex-1 min-w-0 truncate text-[15px] text-wa-text">{chat.title}</span>
          <span className={clsx("shrink-0 text-[11.5px]", unread > 0 ? "text-status-online" : "text-wa-text-muted")}>
            {tgListTime(chat.lastMessageAt)}
          </span>
        </div>
        <div className="mt-0.5 flex items-center gap-1.5">
          <span
            className={clsx(
              "flex-1 min-w-0 truncate text-[13px]",
              last?.deleted ? "text-red-500" : "text-wa-text-muted",
            )}
          >
            {last?.fromMe && <span className="text-wa-text-muted">You: </span>}
            {preview}
            {last?.deleted && <span className="italic text-wa-text-muted"> · deleted</span>}
          </span>
          {chat.pinned && <Pin size={13} className="shrink-0 text-wa-text-muted" aria-label="Pinned" />}
          {unread > 0 && (
            <span
              className="shrink-0 min-w-[20px] h-5 px-1.5 rounded-full bg-status-online text-bg-base text-[11px] font-bold inline-flex items-center justify-center"
              aria-label={`${unread} unread`}
            >
              {unread > 999 ? "999+" : unread}
            </span>
          )}
        </div>
      </div>
    </button>
  );
}
