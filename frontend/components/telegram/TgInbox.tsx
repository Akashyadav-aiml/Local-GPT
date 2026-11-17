"use client";
// The Telegram inbox: chat list | open chat on desktop, one pane at a time on
// mobile. Chats come from REST (on open and on socket reconnect) and are merged
// with `tg:chats` pushes.

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import clsx from "clsx";
import { Send } from "lucide-react";
import { useOnReconnect, useSocketEvent } from "@/lib/realtime";
import {
  listTgChats,
  mergeTgChats,
  sortTgChats,
  type TgAccount,
  type TgChat,
  type TgChatsEvent,
  type TgStatus,
  type TgSyncProgress,
} from "@/lib/telegram";
import { TgAccountMenu } from "./TgAccountMenu";
import { TgChatList } from "./TgChatList";
import { TgChatPanel } from "./TgChatPanel";
import { TgMessagesSkeleton } from "./TgSkeleton";

const STATUS_DOT: Record<TgStatus, string> = {
  connected: "bg-status-online",
  connecting: "bg-status-away",
  disconnected: "bg-status-offline",
  logged_out: "bg-status-offline",
};
const STATUS_LABEL: Record<TgStatus, string> = {
  connected: "Connected",
  connecting: "Connecting…",
  disconnected: "Disconnected",
  logged_out: "Logged out",
};

export function TgInbox({
  account,
  status,
  isAdmin,
  me,
  initialPeerId,
  onConfigChanged,
  onConnect,
}: {
  account: TgAccount | null;
  status: TgStatus;
  isAdmin: boolean;
  me: { id: number; name: string } | null;
  initialPeerId: string | null;
  onConfigChanged: () => void;
  onConnect: () => void;
}) {
  const router = useRouter();
  const [chats, setChats] = useState<TgChat[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [selected, setSelected] = useState<string | null>(initialPeerId);
  const [sync, setSync] = useState<TgSyncProgress | null>(null);
  const connected = status === "connected";

  const load = useCallback(async () => {
    try {
      const r = await listTgChats();
      setChats(sortTgChats(r.chats));
      setLoadError(false);
    } catch {
      setLoadError(true);
    } finally {
      setLoaded(true);
    }
  }, []);

  // On open, and again whenever Telegram comes back online (whatever arrived meanwhile).
  const wasConnected = useRef<boolean | null>(null);
  useEffect(() => {
    if (wasConnected.current === null || (connected && !wasConnected.current)) load();
    wasConnected.current = connected;
  }, [connected, load]);
  useOnReconnect(() => {
    load();
  }, [load]);

  useSocketEvent<TgChatsEvent>(
    "tg:chats",
    (p) => {
      if (Array.isArray(p?.chats)) setChats((cur) => mergeTgChats(cur, p.chats));
    },
    [],
  );
  useSocketEvent<TgSyncProgress>(
    "tg:sync",
    (p) => {
      if (!p) return;
      setSync(p.active ? p : null);
      if (!p.active) load();
    },
    [load],
  );

  // A deep link that changes while the page is open (notification click).
  useEffect(() => {
    if (initialPeerId) setSelected(initialPeerId);
  }, [initialPeerId]);

  const select = useCallback(
    (peerId: string | null) => {
      setSelected(peerId);
      router.replace(peerId ? `/telegram?chat=${encodeURIComponent(peerId)}` : "/telegram", { scroll: false });
    },
    [router],
  );

  const onRead = useCallback((peerId: string) => {
    setChats((cur) => cur.map((c) => (c.peerId === peerId && c.unreadCount > 0 ? { ...c, unreadCount: 0 } : c)));
  }, []);

  // Esc closes the open chat, unless something inside (composer, dialog, menu)
  // claimed it first. Bound on window so those document/React handlers run first.
  useEffect(() => {
    if (!selected) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      select(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selected, select]);

  const chat = selected ? chats.find((c) => c.peerId === selected) ?? null : null;

  const banner =
    status === "connected"
      ? null
      : status === "connecting"
        ? "Reconnecting to Telegram…"
        : status === "logged_out"
          ? "Telegram ended this login (the session was closed on the phone). Saved chats stay readable."
          : "Telegram is disconnected. Saved chats stay readable.";

  return (
    <div className="h-full w-full flex bg-wa-panel text-wa-text min-h-0">
      <aside
        className={clsx(
          "flex-col w-full md:w-[360px] md:shrink-0 border-r border-wa-divider min-h-0",
          selected ? "hidden md:flex" : "flex",
        )}
      >
        <div className="h-16 shrink-0 flex items-center gap-3 px-4 bg-wa-header border-b border-wa-divider">
          <span className="w-9 h-9 shrink-0 rounded-full bg-text-accent/10 text-text-accent inline-flex items-center justify-center">
            <Send size={17} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[14.5px] font-medium text-wa-text truncate">{account?.name ?? "Telegram"}</div>
            <div className="flex items-center gap-1.5 text-[12px] text-wa-text-muted">
              <span className={clsx("w-2 h-2 rounded-full shrink-0", STATUS_DOT[status])} aria-hidden />
              <span className="truncate">
                {STATUS_LABEL[status]}
                {account?.username ? ` · @${account.username}` : ""}
              </span>
            </div>
          </div>
          {isAdmin && (
            <TgAccountMenu account={account} status={status} onChanged={onConfigChanged} onConnect={onConnect} />
          )}
        </div>
        {sync && (
          <div className="shrink-0 px-4 py-1.5 border-b border-wa-divider">
            <div className="text-[11.5px] text-wa-text-muted">
              Syncing chats… {sync.done}/{sync.total}
            </div>
            <div className="mt-1 h-0.5 rounded-full bg-wa-divider overflow-hidden">
              <div
                className="h-full bg-text-accent transition-[width] duration-300"
                style={{ width: `${sync.total > 0 ? Math.min(100, (sync.done / sync.total) * 100) : 0}%` }}
              />
            </div>
          </div>
        )}
        {banner && (
          <div className="shrink-0 px-4 py-2 border-b border-wa-divider text-[12px] text-wa-text-muted flex items-center gap-2">
            <span className="flex-1">{banner}</span>
            {isAdmin && status !== "connecting" && (
              <button
                type="button"
                onClick={onConnect}
                className="shrink-0 font-semibold text-text-accent hover:underline"
              >
                Connect
              </button>
            )}
          </div>
        )}
        {loadError && loaded && chats.length === 0 ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-3 px-6 text-center">
            <p className="text-[13px] text-wa-text-muted">Couldn&apos;t load the chats.</p>
            <button
              type="button"
              onClick={load}
              className="h-8 px-3 rounded-md text-[13px] font-medium text-text-accent hover:bg-wa-hover"
            >
              Try again
            </button>
          </div>
        ) : (
          <TgChatList chats={chats} loaded={loaded} selected={selected} onSelect={select} />
        )}
      </aside>

      <section className={clsx("flex-1 min-w-0 min-h-0", selected ? "flex" : "hidden md:flex")}>
        {chat ? (
          <TgChatPanel
            key={chat.peerId}
            chat={chat}
            me={me}
            connected={connected}
            onBack={() => select(null)}
            onRead={onRead}
          />
        ) : selected && !loaded ? (
          <div className="flex-1 bg-wa-chat">
            <TgMessagesSkeleton />
          </div>
        ) : (
          <div className="flex-1 flex flex-col items-center justify-center gap-2 px-6 text-center bg-wa-chat">
            <Send size={36} className="text-wa-text-muted" />
            <p className="text-[14px] text-wa-text-muted">
              {selected && loaded ? "This chat isn't in the saved list." : "Select a chat to read and reply."}
            </p>
            {selected && loaded && (
              <button
                type="button"
                onClick={() => select(null)}
                className="md:hidden mt-2 h-8 px-3 rounded-md text-[13px] font-medium text-text-accent hover:bg-wa-hover"
              >
                Back to chats
              </button>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
