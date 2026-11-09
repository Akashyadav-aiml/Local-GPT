"use client";

import { useCallback, useEffect, useState } from "react";
import clsx from "clsx";
import { Star, X } from "lucide-react";
import { toast } from "sonner";

import type { Chat } from "@/lib/types";
import { useSocketEvent } from "@/lib/realtime";
import { useSelfDigits } from "@/lib/company-session";
import {
  listStarred,
  markedMessageText,
  setMessageStar,
  type StarredMessage,
} from "@/lib/message-marks";

export type StarredScope = "chat" | "all";

function prettyName(name: string) {
  return String(name || "").replace(/@(s\.whatsapp\.net|g\.us|lid)$/, "");
}

/** "10:11 PM" today, "Yesterday", else "23 Aug 2026". */
function formatWhen(ts: number | null): string {
  if (!ts) return "";
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  const yest = new Date(now);
  yest.setDate(yest.getDate() - 1);
  if (d.toDateString() === yest.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { day: "2-digit", month: "short", year: "numeric" });
}

/**
 * The user's starred messages, WhatsApp-style: this chat's, or every chat's.
 * Stars are private to each employee. A tap opens the message in its chat.
 */
export default function StarredMessagesPanel({
  chat,
  scope,
  onScope,
  onOpen,
  onClose,
  fill = false,
}: {
  /** The open chat, if any; without one only "All chats" is offered. */
  chat: Chat | null;
  scope: StarredScope;
  onScope: (scope: StarredScope) => void;
  onOpen: (chatId: string, messageId: string) => void;
  onClose: () => void;
  /** Take the whole pane (no chat open) instead of a side column. */
  fill?: boolean;
}) {
  const selfDigits = useSelfDigits();
  const effective: StarredScope = chat ? scope : "all";
  const chatId = effective === "chat" ? chat?.id ?? null : null;
  const [items, setItems] = useState<StarredMessage[] | null>(null);
  const [error, setError] = useState(false);

  const load = useCallback(() => {
    listStarred(chatId)
      .then((r) => {
        setItems(r);
        setError(false);
      })
      .catch(() => setError(true));
  }, [chatId]);

  useEffect(() => {
    setItems(null);
    load();
  }, [load]);

  useSocketEvent("stars:changed", () => load(), [load]);

  async function unstar(it: StarredMessage) {
    setItems((cur) => cur?.filter((x) => !(x.chatId === it.chatId && x.messageId === it.messageId)) ?? cur);
    try {
      await setMessageStar(it.chatId, it.messageId, false);
    } catch {
      toast.error("Couldn't unstar the message.");
      load();
    }
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  }

  let body: React.ReactNode;
  if (error) {
    body = <p className="px-8 py-10 text-center text-[13px] text-status-error">Couldn&rsquo;t load starred messages.</p>;
  } else if (!items) {
    body = <p className="px-8 py-10 text-center text-[13px] text-wa-text-muted">Loading…</p>;
  } else if (!items.length) {
    body = (
      <div className="flex-1 flex flex-col items-center justify-center gap-3 px-8 text-center">
        <Star size={40} className="text-wa-text-muted/50" />
        <p className="text-[13.5px] text-wa-text-muted">
          No starred messages{effective === "chat" ? " in this chat" : ""}. Use Star in a
          message&rsquo;s menu to find it here later.
        </p>
      </div>
    );
  } else {
    body = (
      <div className="flex-1 overflow-y-auto">
        {items.map((it) => {
          const who = it.fromMe ? "You" : it.senderName || (it.chatIsGroup ? "Member" : prettyName(it.chatName));
          return (
            <div
              key={`${it.chatId}:${it.messageId}`}
              className="group flex items-start gap-2 px-4 py-2.5 border-b border-wa-divider hover:bg-wa-hover/40 transition-colors"
            >
              <button
                type="button"
                onClick={() => onOpen(it.chatId, it.messageId)}
                className="flex-1 min-w-0 text-left"
              >
                <div className="flex items-baseline gap-2 text-[12px] text-wa-text-muted">
                  <span className="truncate">
                    {who}
                    {effective === "all" && (it.chatIsGroup || it.fromMe) ? (
                      <>
                        {" "}
                        <span aria-hidden>▸</span> {prettyName(it.chatName)}
                      </>
                    ) : null}
                  </span>
                  <span className="ml-auto shrink-0">{formatWhen(it.ts)}</span>
                </div>
                <div className="mt-0.5 text-[13.5px] text-wa-text line-clamp-3 whitespace-pre-wrap break-words">
                  {markedMessageText(it, selfDigits)}
                </div>
              </button>
              <button
                type="button"
                onClick={() => void unstar(it)}
                className="shrink-0 mt-0.5 min-w-8 min-h-8 inline-flex items-center justify-center rounded-full text-wa-text-muted hover:text-wa-text hover:bg-wa-hover transition-colors"
                title="Unstar"
                aria-label="Unstar message"
              >
                <Star size={15} className="fill-current" />
              </button>
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <aside
      onKeyDown={onKeyDown}
      className={clsx(
        "flex flex-col min-h-0 bg-wa-panel border-l border-wa-divider",
        fill ? "flex-1 min-w-0" : "w-full sm:w-[38%] sm:min-w-[320px] sm:max-w-[460px] shrink-0"
      )}
      aria-label="Starred messages"
    >
      <div className="h-[60px] px-3 flex items-center gap-3 bg-wa-header border-b border-wa-divider shrink-0">
        <button
          type="button"
          onClick={onClose}
          className="min-w-9 min-h-9 inline-flex items-center justify-center rounded-full text-wa-text-muted hover:text-wa-text hover:bg-wa-hover transition-colors"
          aria-label="Close starred messages"
          title="Close"
        >
          <X size={20} />
        </button>
        <span className="text-[15px] text-wa-text">Starred messages</span>
      </div>
      {chat ? (
        <div className="px-3 py-2 flex gap-2 shrink-0 border-b border-wa-divider" role="tablist">
          {(
            [
              ["chat", "This chat"],
              ["all", "All chats"],
            ] as const
          ).map(([s, label]) => (
            <button
              key={s}
              type="button"
              role="tab"
              aria-selected={effective === s}
              onClick={() => onScope(s)}
              className={clsx(
                "px-3 py-1 rounded-full text-[13px] transition-colors",
                effective === s
                  ? "bg-wa-hover text-wa-text font-medium"
                  : "text-wa-text-muted hover:bg-wa-hover/60 hover:text-wa-text"
              )}
            >
              {label}
            </button>
          ))}
        </div>
      ) : null}
      {body}
    </aside>
  );
}
