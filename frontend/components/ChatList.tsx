"use client";
import clsx from "clsx";
import { Check, CheckCheck, Clock } from "lucide-react";
import type { Chat } from "@/lib/types";
import { formatMessageTime } from "@/lib/datetime";
import { prettyChatName, chatInitials } from "@/lib/sender";
import Avatar from "./Avatar";

function PreviewTick({ status }: { status?: number }) {
  if (status === undefined) return null;
  if (status <= 1) return <Clock size={12} className="text-wa-text-muted shrink-0" />;
  if (status === 2) return <Check size={14} className="text-wa-text-muted shrink-0" />;
  if (status === 3) return <CheckCheck size={14} className="text-wa-text-muted shrink-0" />;
  return <CheckCheck size={14} className="text-wa-out-tick shrink-0" />;
}

function prettyName(name: string) {
  if (!name) return "";
  if (!name.includes("@")) return name;
  // Anything with an @ slipped past the backend display_name COALESCE —
  // route through the shared sanitizer so we don't leak raw group IDs
  // (e.g. 120363*@g.us) or unknown JIDs to the chat-list row.
  return prettyChatName(name);
}

function initials(name: string) {
  // Delegate to the shared helper so the chat-list, chat-header, and
  // any future avatar fallback agree on the rule. `prettyName` first
  // strips a long JID down to a readable label; `chatInitials` then
  // picks 2 chars (initials for names, last 2 digits for phones).
  return chatInitials(prettyName(name));
}

function formatTime(ts: number) {
  // Legacy rows stored seconds; new rows store ms. Normalize to ms.
  const ms = ts * (ts < 1e12 ? 1000 : 1);
  const d = new Date(ms);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    // Same-day → 12-hour "9:21 AM" via shared helper.
    return formatMessageTime(ms);
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  const week = (now.getTime() - d.getTime()) / 86_400_000;
  if (week < 7) return d.toLocaleDateString([], { weekday: "short" });
  return d.toLocaleDateString([], { day: "2-digit", month: "2-digit", year: "2-digit" });
}

export default function ChatList({
  chats,
  activeId,
  onSelect,
}: {
  chats: Chat[];
  activeId: string | null;
  onSelect: (id: string) => void;
}) {
  return (
    <div className="flex-1 overflow-y-auto bg-wa-panel">
      {chats.length === 0 && (
        <div className="p-8 text-center text-wa-text-muted text-sm">No chats yet</div>
      )}
      <ul role="list">
        {chats.map((c) => {
          const active = activeId === c.id;
          return (
            <li key={c.id}>
              <button
                onClick={() => onSelect(c.id)}
                className={clsx(
                  // min-h-[68px] gives the row a comfortable 44px+ tap
                  // target including the avatar + meta line. py-2.5 stays
                  // for desktop density; the min-h is the load-bearing
                  // rule for touch.
                  "w-full text-left pl-4 pr-3 py-2.5 min-h-[68px] flex items-center gap-3 transition-colors active:bg-wa-hover",
                  "hover:bg-wa-hover",
                  active ? "bg-wa-header" : "bg-transparent"
                )}
                aria-current={active ? "true" : undefined}
              >
                <Avatar
                  src={c.avatarUrl}
                  alt={c.name || c.id}
                  initials={initials(c.name || c.id)}
                  isGroup={c.isGroup}
                  size={48}
                />
                <div className="flex-1 min-w-0 border-b border-wa-divider py-2 -my-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-[15px] truncate text-wa-text">
                      {prettyName(c.name || c.id)}
                    </span>
                    {c.lastTs ? (
                      <span
                        className={clsx(
                          "text-[12px] shrink-0",
                          c.unread ? "text-status-online font-semibold" : "text-wa-text-muted"
                        )}
                      >
                        {formatTime(c.lastTs)}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex items-center justify-between mt-0.5 gap-2">
                    <div className="flex items-center gap-1 min-w-0 flex-1 text-[13.5px] text-wa-text-muted">
                      {c.lastFromMe && <PreviewTick status={c.lastStatus} />}
                      <span className="truncate">{c.lastMessage || ""}</span>
                    </div>
                    {c.unread ? (
                      <span className="ml-2 bg-status-online text-wa-text text-[11px] font-semibold rounded-full px-1.5 py-0.5 min-w-[20px] h-5 inline-flex items-center justify-center shrink-0">
                        {c.unread > 99 ? "99+" : c.unread}
                      </span>
                    ) : null}
                  </div>
                </div>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
