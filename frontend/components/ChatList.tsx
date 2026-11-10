"use client";
import clsx from "clsx";
import { Check, CheckCheck, Clock, Eye, Lock, CircleDot } from "lucide-react";
import type { Chat, ChatStatus } from "@/lib/types";
import { formatMessageTime } from "@/lib/datetime";
import { prettyChatName, chatInitials, formatMessagePreview } from "@/lib/sender";
import { useViewingByChat } from "@/lib/hooks/useViewingByChat";
import { useWaTyping } from "@/lib/hooks/useWaTyping";
import { useNotifications } from "@/lib/hooks/useNotifications";
import Avatar from "./Avatar";
import { useSelfDigits } from "@/lib/company-session";
import { useDrafts } from "@/lib/drafts";
import { useAuth } from "./AuthGate";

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
  return prettyChatName(name);
}

function initials(name: string) {
  return chatInitials(prettyName(name));
}

function formatTime(ts: number) {
  const ms = ts * (ts < 1e12 ? 1000 : 1);
  const d = new Date(ms);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return formatMessageTime(ms);
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  const week = (now.getTime() - d.getTime()) / 86_400_000;
  if (week < 7) return d.toLocaleDateString([], { weekday: "short" });
  return d.toLocaleDateString([], { day: "2-digit", month: "2-digit", year: "2-digit" });
}

// Tailwind palette mirrors backend support-routes.js TAG_COLORS.
const TAG_COLOR_MAP: Record<string, string> = {
  gray: "bg-bg-elevated text-text-tertiary border-border-subtle",
  red: "bg-status-error/15 text-status-error border-status-error/40",
  orange: "bg-status-warning/15 text-status-warning border-status-warning/40",
  yellow: "bg-yellow-500/15 text-yellow-500 border-yellow-500/40",
  green: "bg-status-online/15 text-status-online border-status-online/40",
  blue: "bg-text-accent/15 text-text-accent border-text-accent/40",
  purple: "bg-purple-500/15 text-purple-500 border-purple-500/40",
  pink: "bg-pink-500/15 text-pink-500 border-pink-500/40",
};

const STATUS_DOT: Record<ChatStatus, string> = {
  open: "bg-text-accent",
  in_progress: "bg-status-warning",
  resolved: "bg-status-online",
  closed: "bg-text-tertiary",
};

export default function ChatList({
  chats,
  activeId,
  onSelect,
  selectMode = false,
  selectedIds,
  onToggleSelect,
}: {
  chats: Chat[];
  activeId: string | null;
  onSelect: (id: string) => void;
  selectMode?: boolean;
  selectedIds?: Set<string>;
  onToggleSelect?: (id: string) => void;
}) {
  const { viewersFor } = useViewingByChat();
  // WhatsApp-side typing (the contact, not a teammate) — replaces the message
  // preview with "typing…" the way WhatsApp Web does.
  const waTyping = useWaTyping();
  // Per-employee unread (from NotificationProvider). Replaces the shared
  // chats.unread for the badge so each agent sees their own count.
  const { unreadByChat } = useNotifications();
  // Company number, so a tag of it previews as "@You".
  const selfDigits = useSelfDigits();
  // Unsent composer text per chat (lib/drafts.ts): "Draft: …" like WhatsApp.
  const { user } = useAuth();
  const drafts = useDrafts(user?.id);
  return (
    <div className="flex-1 overflow-y-auto overflow-x-hidden bg-wa-panel">
      {chats.length === 0 && (
        <div className="p-8 text-center text-wa-text-muted text-sm">No chats yet</div>
      )}
      <ul role="list">
        {chats.map((c) => {
          const active = activeId === c.id;
          const viewers = viewersFor(c.id);
          const selected = !!selectedIds?.has(c.id);
          const status = (c.status || "open") as ChatStatus;
          // Per-employee unread for this chat (falls back to the shared count
          // only if the per-user map hasn't seeded yet).
          const unread = unreadByChat.get(c.id) ?? c.unread ?? 0;
          // Not on the open chat: its draft is right there in the composer.
          const draft = !active ? drafts[c.id] : undefined;
          return (
            <li key={c.id}>
              <button
                onClick={() => {
                  if (selectMode) onToggleSelect?.(c.id);
                  else onSelect(c.id);
                }}
                className={clsx(
                  "w-full text-left pl-4 pr-3 py-2.5 min-h-[72px] flex items-center gap-3 overflow-hidden transition-colors active:bg-wa-hover",
                  "hover:bg-wa-hover",
                  active && !selectMode ? "bg-wa-header" : "bg-transparent",
                  selectMode && selected && "bg-text-accent/10"
                )}
                aria-current={active ? "true" : undefined}
              >
                {selectMode && (
                  <span
                    className={clsx(
                      "w-5 h-5 rounded-full border-2 inline-flex items-center justify-center shrink-0 transition-colors",
                      selected
                        ? "bg-text-accent border-text-accent"
                        : "border-border-subtle"
                    )}
                  >
                    {selected && <Check size={12} className="text-bg-base" />}
                  </span>
                )}
                <Avatar
                  src={c.avatarUrl}
                  alt={c.name || c.id}
                  initials={initials(c.name || c.id)}
                  isGroup={c.isGroup}
                  size={48}
                />
                <div className="flex-1 min-w-0 border-b border-wa-divider light:border-transparent py-2 -my-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[16px] min-w-0 truncate text-wa-text flex items-center gap-1.5">
                      {/* Status dot only when not "open" so we don't pollute
                          every row's identity line. */}
                      {status !== "open" && (
                        <span
                          className={clsx(
                            "w-2 h-2 rounded-full shrink-0",
                            STATUS_DOT[status]
                          )}
                          title={`Status: ${status.replace("_", " ")}`}
                        />
                      )}
                      <span className="truncate">{prettyName(c.name || c.id)}</span>
                    </span>
                    {c.lastTs ? (
                      <span
                        className={clsx(
                          "text-[12px] shrink-0",
                          unread
                            ? "text-status-online light:text-[var(--wa-primary)] font-semibold"
                            : "text-wa-text-muted"
                        )}
                      >
                        {formatTime(c.lastTs)}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex items-center justify-between mt-0.5 gap-2">
                    <div className="flex items-center gap-1 min-w-0 flex-1 text-[14px] text-wa-text-muted">
                      {waTyping[c.id]?.length ? (
                        <span className="truncate text-status-online light:text-[var(--wa-primary)] font-medium">
                          {(() => {
                            const list = waTyping[c.id];
                            const verb = list[0].recording
                              ? "recording audio…"
                              : "typing…";
                            // A 1:1 row is already titled with the contact's
                            // name, so the bare verb is right there. In a group
                            // the row title is the GROUP, so name who it is —
                            // and name all of them when several are typing.
                            if (!c.isGroup) return verb;
                            const names = list
                              .map((t) => t.name)
                              .filter(Boolean) as string[];
                            if (names.length === 0) return verb;
                            if (names.length === 1)
                              return `${names[0]} is ${verb}`;
                            if (names.length === 2)
                              return `${names[0]} and ${names[1]} are ${verb}`;
                            return `${names[0]} and ${names.length - 1} others are ${verb}`;
                          })()}
                        </span>
                      ) : draft ? (
                        <span className="truncate" title={draft.text}>
                          <span className="font-semibold text-status-online light:text-[var(--wa-primary)]">Draft:</span>{" "}
                          {draft.text.replace(/\s+/g, " ")}
                        </span>
                      ) : (
                        <>
                          {c.lastFromMe && <PreviewTick status={c.lastStatus} />}
                          <span className="truncate">
                            {formatMessagePreview(c, selfDigits)}
                          </span>
                        </>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {viewers.length > 0 && (
                        <span
                          className="inline-flex items-center gap-0.5 text-[10.5px] text-text-accent font-medium"
                          title={`Being viewed by ${viewers
                            .map((v) => v.userName || `User ${v.userId}`)
                            .join(", ")}`}
                        >
                          <Eye size={11} className="opacity-80" />
                          {viewers.length}
                        </span>
                      )}
                      {unread ? (
                        <span className="ml-1 bg-status-online text-wa-text light:bg-[var(--wa-primary)] light:text-[var(--wa-primary-fg)] text-[11px] font-semibold rounded-full px-1.5 py-0.5 min-w-[20px] h-5 inline-flex items-center justify-center">
                          {unread > 99 ? "99+" : unread}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  {/* Claim + tags row. Rendered only when present so default
                      rows look identical to before. */}
                  {(c.claimedByUserId || (c.tags && c.tags.length > 0)) && (
                    <div className="mt-1 flex items-center gap-1 flex-wrap">
                      {c.claimedByUserId && (
                        <span className="inline-flex items-center gap-1 text-[10.5px] px-1.5 py-0.5 rounded-full border border-status-warning/40 bg-status-warning/10 text-status-warning font-medium max-w-[55%] min-w-0">
                          <Lock size={9} className="shrink-0" />
                          <span className="truncate">
                            {c.claimedByName || `User ${c.claimedByUserId}`}
                          </span>
                        </span>
                      )}
                      {c.tags?.slice(0, 2).map((t) => (
                        <span
                          key={t.id}
                          className={clsx(
                            "inline-flex items-center text-[10.5px] px-1.5 py-0.5 rounded-full border font-medium max-w-[40%] truncate",
                            TAG_COLOR_MAP[t.color] || TAG_COLOR_MAP.gray
                          )}
                        >
                          {t.name}
                        </span>
                      ))}
                      {(c.tags?.length || 0) > 2 && (
                        <span className="text-[10.5px] text-wa-text-muted">
                          +{(c.tags?.length || 0) - 2}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export { TAG_COLOR_MAP, STATUS_DOT };
