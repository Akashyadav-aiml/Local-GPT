"use client";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import clsx from "clsx";
import {
  Paperclip,
  Send,
  FileText,
  Users,
  User,
  Check,
  CheckCheck,
  Clock,
  Image as ImageIcon,
  Download,
  Smile,
  Search,
  Film,
  Music,
  Play,
} from "lucide-react";
import type { Chat, Message } from "@/lib/types";
import { postJSON, postForm, mediaUrl, lazyMediaUrl } from "@/lib/api";
import { useMessages } from "@/lib/hooks/useMessages";
import {
  formatDateSeparator,
  formatMessageTime,
  isValidTs,
} from "@/lib/datetime";
import { senderDisplayLabel, chatInitials } from "@/lib/sender";
import Avatar from "./Avatar";
import { useAuth } from "./AuthGate";
import ChatHeaderMenu from "./ChatHeaderMenu";

const SUPPORTED_TYPES = new Set(["text", "image", "document"]);

const ACCEPT_FILES =
  "image/png,image/jpeg,image/webp,image/gif," +
  "application/pdf," +
  "application/msword," +
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document," +
  "application/vnd.ms-excel," +
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet," +
  "application/vnd.ms-powerpoint," +
  "application/vnd.openxmlformats-officedocument.presentationml.presentation," +
  "text/plain,text/csv";

function isAllowedFile(f: File) {
  const m = f.type || "";
  if (m.startsWith("image/")) return true;
  if (m === "application/pdf") return true;
  if (m === "application/msword") return true;
  if (m === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") return true;
  if (m === "application/vnd.ms-excel") return true;
  if (m === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") return true;
  if (m === "application/vnd.ms-powerpoint") return true;
  if (m === "application/vnd.openxmlformats-officedocument.presentationml.presentation") return true;
  if (m === "text/plain" || m === "text/csv") return true;
  return false;
}

function prettyName(name: string) {
  if (!name) return "";
  if (!name.includes("@")) return name;
  const local = name.split("@")[0];
  if (/^\d+$/.test(local)) return "+" + local;
  return local;
}

// Renders the portal-side label on outgoing bubbles:
//   admin              → "Admin"
//   anything else      → bare frozen sender_name (e.g. "Test", "John")
// Returns null for messages with no role attribution (pre-feature history or
// out-of-band sends) so we don't show a useless label. "Employee" placeholder
// covers the edge case where role is set but sender_name was never frozen
// (legacy rows pre-INSERT-time attribution); new sends always carry a name.
function portalSenderLabel(m: Message): string | null {
  const role = m.senderRole;
  if (!role) return null;
  if (role === "admin") return "Admin";
  return m.senderName || "Employee";
}

function initials(name: string) {
  // Shared rule lives in @/lib/sender — names → first letters, phone-only
  // labels → last two digits, raw JIDs sanitized via prettyName first.
  return chatInitials(prettyName(name));
}

export default function ChatPanel({
  sessionId,
  chat,
  embedded = false,
}: {
  sessionId: string;
  chat: Chat;
  embedded?: boolean;
}) {
  const {
    messages,
    refetch,
    optimisticAdd,
    rollback,
    reconcileId,
  } = useMessages(sessionId, chat.id);
  const { user } = useAuth();
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  // Per-chat history-load state. Reset on chat.id change below so a
  // pending load in Chat A never leaks "Loading…" into Chat B if the
  // user navigates away mid-fetch.
  const [loadingHistory, setLoadingHistory] = useState(false);
  // `hasMoreHistory` flips false after a load-earlier call that yielded
  // zero new rows — i.e. WhatsApp has nothing older for this chat.
  // Reset on chat switch.
  const [hasMoreHistory, setHasMoreHistory] = useState(true);
  const fileRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  // Snapshot of scroll geometry taken right before a load-earlier
  // request fires. Consumed by the auto-scroll effect AFTER the
  // prepended messages render so we can adjust scrollTop by the height
  // delta — without this, prepending 50 messages would visually yank
  // the user away from the message they were reading.
  const prependScrollRef = useRef<{ height: number; top: number } | null>(null);
  // Synchronous mirror of `messages` so the deferred load-earlier
  // post-check can observe the latest length without waiting for React
  // to re-render the captured closure.
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  // Clear unread on open. Fire-and-forget — UI doesn't block on it.
  // 403 (viewer role) is silently ignored so viewers can still open chats.
  useEffect(() => {
    postJSON(`/api/wa/company/read/${encodeURIComponent(chat.id)}`, {}).catch(() => {});
  }, [chat.id]);

  // Auto-scroll only when the user is already near the bottom (200px
  // threshold). Without this, every incoming message yanks the viewport
  // away from older messages the user is currently reading.
  //
  // The ref tracks the user's last-known scroll position. On the very
  // first render `wasNearBottomRef.current` is true (default) so the
  // initial chat-open snap-to-bottom still works; once the user scrolls
  // up, the onScroll handler flips the flag false and subsequent appends
  // leave the scroll position alone.
  const wasNearBottomRef = useRef(true);
  // Switching chats: reset to "stick to bottom" so opening a new chat
  // snaps to the latest message regardless of where the user had
  // scrolled in the previous chat. Also clear per-chat history state
  // — a "Loading…" indicator from the previous chat must never bleed
  // into the new chat's button.
  useEffect(() => {
    wasNearBottomRef.current = true;
    setLoadingHistory(false);
    setHasMoreHistory(true);
    prependScrollRef.current = null;
  }, [chat.id]);
  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    wasNearBottomRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight < 200;
  }, []);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (process.env.NEXT_PUBLIC_DEBUG_MESSAGES === "1") {
      // eslint-disable-next-line no-console
      console.debug(
        `[RENDERED] chatId=${chat.id} count=${messages.length} stickToBottom=${wasNearBottomRef.current}`
      );
    }
    // Scroll-preservation path. When a "Load earlier" prepend lands,
    // the buffer's scrollHeight grew at the TOP — we shift scrollTop by
    // the delta so the message the user was reading stays under their
    // cursor. Skips the snap-to-bottom branch entirely on this pass.
    const prep = prependScrollRef.current;
    if (prep) {
      const delta = el.scrollHeight - prep.height;
      if (delta > 0) {
        el.scrollTop = prep.top + delta;
      }
      prependScrollRef.current = null;
      return;
    }
    if (wasNearBottomRef.current) {
      el.scrollTo({ top: el.scrollHeight });
    }
  }, [messages.length, chat.id]);

  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = Math.min(ta.scrollHeight, 120) + "px";
  }, [text]);

  async function loadEarlier() {
    if (loadingHistory) return;
    // Pin the chat id at click time. Every subsequent step re-checks
    // against it so a user who switches to Chat B mid-fetch never sees
    // Chat A's older messages appear in Chat B and never sees Chat A's
    // "Loading…" indicator stuck on Chat B's button.
    const requestedChatId = chat.id;
    const el = scrollRef.current;
    if (el) {
      prependScrollRef.current = { height: el.scrollHeight, top: el.scrollTop };
    }
    const lengthBefore = messagesRef.current.length;
    setLoadingHistory(true);
    try {
      await postJSON(
        `/api/wa/company/history/${encodeURIComponent(requestedChatId)}?count=50`,
        {}
      );
      // Baileys streams the history page back through `messaging-history.set`
      // → `_persistIncomingMessage` → DB. Give it a short window then
      // refetch from REST so the new rows surface in this chat panel.
      setTimeout(async () => {
        if (chat.id !== requestedChatId) {
          // User switched chats while we were waiting. Bail without
          // touching the new chat's state.
          prependScrollRef.current = null;
          setLoadingHistory(false);
          return;
        }
        try {
          await refetch();
        } finally {
          if (chat.id !== requestedChatId) {
            // Late switch during the refetch round-trip.
            prependScrollRef.current = null;
            setLoadingHistory(false);
            return;
          }
          // Defer the no-more-history check to next paint so React has
          // a tick to commit the refetch's setMessages. messagesRef
          // mirrors state synchronously, so reading .length here will
          // reflect the post-commit count.
          setTimeout(() => {
            if (chat.id !== requestedChatId) {
              prependScrollRef.current = null;
              setLoadingHistory(false);
              return;
            }
            if (messagesRef.current.length <= lengthBefore) {
              // Zero rows added → WhatsApp has nothing older for this
              // chat. Hide the button.
              setHasMoreHistory(false);
              prependScrollRef.current = null;
            }
            setLoadingHistory(false);
          }, 200);
        }
      }, 1500);
    } catch (e: any) {
      alert("load failed: " + e.message);
      setLoadingHistory(false);
      prependScrollRef.current = null;
    }
  }

  async function sendText() {
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    // Optimistic insert: render the bubble immediately. The server-side
    // `message` event will dedupe by id when it arrives.
    const tempId = `local-${Date.now()}`;
    const optimistic: Message = {
      id: tempId,
      chatId: chat.id,
      fromMe: true,
      ts: Date.now(),
      type: "text",
      text: body,
      status: 1,
      // Mirror the attribution the backend will freeze on this row so the
      // sender label renders instantly. The hr_employees.name (friendlier
      // than `username`) lands on the next refetch via mergeBatch.
      senderRole: user?.role,
      senderId: user?.id,
      senderName: user?.username,
    };
    optimisticAdd(optimistic);
    setText("");
    try {
      const resp = await postJSON<{ ok: boolean; id?: string | null }>(
        `/api/wa/company/send/text`,
        { chatId: chat.id, text: body }
      );
      // Adopt the Baileys-assigned id so the upsert echo dedupes cleanly
      // instead of producing a duplicate bubble.
      if (resp?.id) reconcileId(tempId, resp.id);
    } catch (e: any) {
      rollback(tempId);
      alert("send failed: " + e.message);
      setText(body);
    } finally {
      setSending(false);
    }
  }

  async function sendFile(file: File) {
    if (!isAllowedFile(file)) {
      alert("Only images and documents are supported.");
      if (fileRef.current) fileRef.current.value = "";
      return;
    }
    setSending(true);
    const caption = text.trim();
    const tempId = `local-${Date.now()}`;
    const isImage = (file.type || "").startsWith("image/");
    const optimistic: Message = {
      id: tempId,
      chatId: chat.id,
      fromMe: true,
      ts: Date.now(),
      type: isImage ? "image" : "document",
      text: caption,
      filename: file.name,
      mimetype: file.type,
      status: 1,
      mediaDownloaded: false,
      senderRole: user?.role,
      senderId: user?.id,
      senderName: user?.username,
    };
    optimisticAdd(optimistic);
    setText("");
    try {
      const fd = new FormData();
      fd.append("chatId", chat.id);
      fd.append("file", file);
      if (caption) fd.append("caption", caption);
      const resp = (await postForm(
        `/api/wa/company/send/media`,
        fd
      )) as { ok?: boolean; id?: string | null } | undefined;
      if (resp?.id) reconcileId(tempId, resp.id);
    } catch (e: any) {
      rollback(tempId);
      alert("upload failed: " + e.message);
    } finally {
      setSending(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  const displayName = prettyName(chat.name || chat.id);

  return (
    <div className="flex-1 min-w-0 flex flex-col min-h-0 bg-wa-chat">
      {!embedded && (
        <div className="h-[60px] px-4 flex items-center gap-3 border-b border-wa-divider bg-wa-header">
          <Avatar
            src={chat.avatarUrl}
            alt={displayName}
            initials={initials(displayName)}
            isGroup={chat.isGroup}
            size={40}
          />
          <div className="flex-1 min-w-0">
            <div className="font-semibold text-[15px] text-wa-text truncate">{displayName}</div>
            {/* See WhatsAppWidget header — same subtitle hide for personal chats. */}
            {chat.isGroup && (
              <div className="text-[12px] text-wa-text-muted truncate">
                group
              </div>
            )}
          </div>
          <div className="flex items-center gap-1">
            <button
              className="min-w-11 min-h-11 inline-flex items-center justify-center rounded-full text-wa-text-muted hover:bg-wa-hover hover:text-wa-text transition-colors"
              title="search"
              aria-label="search in chat"
            >
              <Search size={18} />
            </button>
            <ChatHeaderMenu chat={chat} />
          </div>
        </div>
      )}

      <div
        ref={scrollRef}
        onScroll={onScroll}
        // Tight side padding on mobile so a 360px viewport gives bubbles
        // room to breathe. Desktop keeps the WhatsApp-Web-style 8% gutter.
        className="flex-1 min-w-0 overflow-y-auto overflow-x-hidden px-2 sm:px-4 md:px-[8%] py-4 wa-chat-bg overscroll-contain"
      >
        {messages.length > 0 && hasMoreHistory && (
          <div className="flex justify-center pb-3">
            <button
              onClick={loadEarlier}
              disabled={loadingHistory}
              aria-busy={loadingHistory}
              className="text-xs px-3 py-1.5 rounded-full bg-wa-header text-wa-text-muted hover:bg-wa-out hover:text-wa-text disabled:opacity-50 transition-colors"
            >
              {loadingHistory ? "Loading…" : "Load earlier messages"}
            </button>
          </div>
        )}
        {messages.length === 0 && (
          <div className="h-full flex items-center justify-center text-wa-text-muted text-sm">
            No messages yet
          </div>
        )}
        <div className="space-y-1">
          {messages.map((m, i) => {
            const prev = messages[i - 1];
            const showDate = shouldShowDateSeparator(m, prev);
            // Day boundary breaks the visual grouping — a "TODAY" pill in
            // the middle of a same-author run would look wrong if the
            // bubble below it inherited the tail-less rounded-bubble shape
            // from its predecessor.
            const grouped =
              !!prev &&
              !showDate &&
              prev.fromMe === m.fromMe &&
              m.ts - prev.ts < 60_000;
            return (
              <Fragment key={m.id}>
                {showDate && <DateSeparator label={formatDateSeparator(m.ts)} />}
                <Bubble
                  sessionId={sessionId}
                  m={m}
                  isGroup={!!chat.isGroup}
                  grouped={grouped}
                />
              </Fragment>
            );
          })}
        </div>
      </div>

      {/*
        Sticky composer. Sits at the bottom of the chat-thread flex column;
        `min-h-[3.5rem]` + flexbox keeps the row stable as the textarea
        grows. The bottom padding uses `env(safe-area-inset-bottom)` so on
        iPhones with a home indicator the row sits above the bar instead
        of behind it. On Android / desktop the env value is 0 and the
        normal 0.625rem (≈py-2.5) padding applies.

        Inputs/buttons are sized for touch:
          * icon buttons → min 44×44 (iOS HIG / WCAG 2.5.5)
          * textarea on mobile → 16px font-size (set globally in
            globals.css) so iOS doesn't auto-zoom on focus.
      */}
      <div className="bg-wa-header flex items-end gap-1.5 sm:gap-2 px-2 sm:px-4 pt-2.5 pb-[max(env(safe-area-inset-bottom),0.625rem)]">
        <button
          className="min-w-11 min-h-11 inline-flex items-center justify-center rounded-full text-wa-text-muted hover:text-wa-text hover:bg-wa-hover transition-colors"
          title="emoji"
          aria-label="emoji"
          type="button"
        >
          <Smile size={22} />
        </button>
        <button
          onClick={() => fileRef.current?.click()}
          className="min-w-11 min-h-11 inline-flex items-center justify-center rounded-full text-wa-text-muted hover:text-wa-text hover:bg-wa-hover transition-colors"
          title="attach image or document"
          aria-label="attach"
          type="button"
        >
          <Paperclip size={22} />
        </button>
        <input
          ref={fileRef}
          type="file"
          className="hidden"
          accept={ACCEPT_FILES}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) sendFile(f);
          }}
        />
        <textarea
          ref={taRef}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              sendText();
            }
          }}
          rows={1}
          placeholder="Type a message"
          aria-label="message"
          // globals.css forces 16px on small viewports so iOS doesn't
          // auto-zoom; the `md:text-[15px]` override restores the compact
          // desktop density. min-h-11 keeps the resting height aligned
          // with the icon-button row.
          className="flex-1 resize-none bg-wa-panel rounded-lg px-3 sm:px-4 py-2 text-base md:text-[15px] leading-5 outline-none text-wa-text placeholder:text-wa-text-muted border border-wa-divider focus:border-wa-out min-h-11 max-h-[120px]"
        />
        <button
          onClick={sendText}
          disabled={sending || !text.trim()}
          // `--wa-primary` resolves to WhatsApp green (#00A884) in light
          // mode and the same deep teal in dark, so the send affordance
          // reads as a real CTA in both themes. `--wa-primary-fg` is
          // always white for guaranteed contrast on the green disc.
          className="w-11 h-11 shrink-0 rounded-full bg-[var(--wa-primary)] text-[var(--wa-primary-fg)] flex items-center justify-center hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed transition-opacity"
          title="send"
          aria-label="send message"
          type="button"
        >
          <Send size={18} />
        </button>
      </div>
    </div>
  );
}

// -----------------------------------------------------------------------
// Chat-thread-specific helpers. Generic date/time formatters live in
// `@/lib/datetime` so the chat list and any future quoted/reply preview
// pull from the same source of truth.
// -----------------------------------------------------------------------

/**
 * True when this message should be preceded by a date separator. First
 * message in the list always shows a separator. Subsequent messages show
 * a separator only when the local date differs from the previous row.
 *
 * Designed for incremental paged loads: the calling map() walks the
 * combined messages array, so a "previous" message exists whenever the
 * boundary is internal. The boundary at the top of an older page becomes
 * the new "first" position on its render pass and naturally shows a
 * fresh separator.
 */
function shouldShowDateSeparator(curr: Message, prev?: Message): boolean {
  if (!curr || !isValidTs(curr.ts)) return false;
  if (!prev || !isValidTs(prev.ts)) return true;
  const c = new Date(curr.ts);
  const p = new Date(prev.ts);
  return c.toDateString() !== p.toDateString();
}

// Sender label resolution lives in `@/lib/sender` so the chat list, this
// header, and any future quoted/reply preview all consume one source of
// truth. The shared helper rejects WhatsApp internal IDs (120363*) so a
// group/community/newsletter JID never leaks into the bubble as a
// fake-looking "+120363..." phone number.

/**
 * Centered date pill, WhatsApp-Web style. Light translucent badge with
 * uppercase tracking. Skips render on empty label so an invalid
 * timestamp doesn't produce an empty pill.
 */
function DateSeparator({ label }: { label: string }) {
  if (!label) return null;
  return (
    <div className="flex justify-center my-3">
      <div className="px-3 py-1 rounded-md bg-wa-panel/80 text-[12px] tracking-wide text-wa-text-muted font-medium shadow-sm">
        {label}
      </div>
    </div>
  );
}

function StatusTick({ status, me }: { status?: number; me: boolean }) {
  if (!me || status === undefined) return null;
  if (status <= 1) return <Clock size={13} className="text-wa-text-muted" />;
  if (status === 2) return <Check size={15} className="text-wa-text-muted" />;
  if (status === 3) return <CheckCheck size={15} className="text-wa-text-muted" />;
  return <CheckCheck size={15} className="text-wa-out-tick" />;
}

function Bubble({
  sessionId,
  m,
  isGroup,
  grouped,
}: {
  sessionId: string;
  m: Message;
  isGroup: boolean;
  grouped: boolean;
}) {
  const me = m.fromMe;
  const time = formatMessageTime(m.ts);
  // Media bubbles hug their content with tight padding (WhatsApp-style); text
  // bubbles keep the roomier text padding. MediaSlot renders nothing for type
  // "text", so this also answers "is there a media card in this bubble?".
  const isMedia = m.type !== "text";
  // Incoming group bubbles get a "+<phone> ~<name>" header matching the
  // WhatsApp Web style. Outgoing bubbles never show a phone label —
  // portalSenderLabel still drives the operator badge below.
  const senderLabel = !me && isGroup
    ? senderDisplayLabel(m.sender, m.senderName, m.pushName)
    : null;
  // A saved/renamed contact resolves into m.senderName (custom_name wins in the
  // backend COALESCE) and that resolved name differs from the raw message
  // pushName. WhatsApp shows such address-book contacts by their clean name —
  // no phone, no "~" unsaved-pushname marker. Unknown/unsaved senders keep the
  // "+phone ~pushName" form. (Phone-JID participants; a participant that only
  // ever arrives as an unmapped @lid is a separate identity-mapping gap.)
  const resolvedSenderName = (m.senderName || "").trim();
  const savedSender =
    !!senderLabel &&
    !senderLabel.system &&
    !!resolvedSenderName &&
    resolvedSenderName.toLowerCase() !== (m.pushName || "").trim().toLowerCase();

  return (
    <div className={clsx("flex", me ? "justify-end" : "justify-start")}>
      <div
        className={clsx(
          // overflow-wrap:anywhere instead of break-words so long URLs and
          // unbroken tokens wrap inside the bubble instead of pushing the
          // bubble past max-w and overflowing the chat-panel right edge.
          // Mobile cap is 85% of the chat-panel width (matches WhatsApp's
          // own mobile bubble width); desktop tightens to 65% so a wide
          // screen doesn't render a single-row bubble that spans half the
          // monitor.
          "relative max-w-[85%] md:max-w-[65%] min-w-0 text-[14.2px] leading-[19px] whitespace-pre-wrap [overflow-wrap:anywhere]",
          // Tight padding for media so the bubble wraps the preview/tile
          // instead of framing it in empty space; text keeps its roomier pad.
          isMedia ? "p-1" : "px-2.5 py-1.5",
          me ? "bg-wa-out text-wa-text" : "bg-wa-in text-wa-text",
          grouped
            ? "rounded-bubble"
            : me
              ? "rounded-bubble rounded-tr-sm bubble-tail-r"
              : "rounded-bubble rounded-tl-sm bubble-tail-l"
        )}
      >
        {senderLabel && (savedSender || senderLabel.phone || senderLabel.name) && (
          <div className="mb-0.5 flex items-baseline gap-1.5 text-[13px] leading-tight">
            {savedSender ? (
              // Address-book / renamed contact → clean name (custom_name first),
              // no phone and no "~" marker, matching WhatsApp's saved-contact UI.
              <span className="font-semibold text-wa-out-tick">
                {resolvedSenderName}
              </span>
            ) : (
              <>
                {senderLabel.phone && (
                  <span className="font-semibold text-wa-out-tick">
                    {senderLabel.phone}
                  </span>
                )}
                {senderLabel.name && (
                  <span
                    className={clsx(
                      "text-wa-text-muted",
                      senderLabel.system && "italic",
                    )}
                  >
                    {/* Unsaved sender → WhatsApp-style "~pushName". A rendered
                        group message always has a real participant (system
                        events are filtered server-side), so an unresolved
                        sender shows "Unknown", never "WhatsApp System". */}
                    {senderLabel.system ? "Unknown" : `~${senderLabel.name}`}
                  </span>
                )}
              </>
            )}
          </div>
        )}
        {me && portalSenderLabel(m) && (
          <div className="text-[12px] font-semibold text-wa-out-tick mb-0.5">
            {portalSenderLabel(m)}
          </div>
        )}
        <MediaSlot sessionId={sessionId} m={m} me={me} />
        {m.text && <div className={clsx("pr-14", isMedia && "px-1.5 pb-0.5")}>{m.text}</div>}
        <div className="float-right -mb-1 ml-2 mt-0.5 flex items-center gap-1 text-[11px] text-wa-text-muted leading-none">
          <span>{time}</span>
          <StatusTick status={m.status} me={me} />
        </div>
        <div className="clear-both" />
      </div>
    </div>
  );
}

function MediaSlot({
  sessionId,
  m,
  me,
}: {
  sessionId: string;
  m: Message;
  me: boolean;
}) {
  const [loaded, setLoaded] = useState(false);

  if (m.type === "text") return null;

  const hasCached = !!m.mediaUrl && m.mediaDownloaded !== false;
  if (hasCached) return <CachedMedia m={m} me={me} />;

  // Not cached on disk yet (older / TTL-expired media). Defer the on-demand
  // byte fetch behind a tap — mirrors the prior image behavior, now for every
  // viewable/playable type — then render the inline player from the lazy URL.
  const lazy = lazyMediaUrl(sessionId, m.chatId, m.id);
  const dl = lazyMediaUrl(sessionId, m.chatId, m.id, true);
  if (loaded) return <InlineMedia m={m} src={lazy} />;

  const playable =
    m.type === "image" || m.type === "video" || m.type === "audio" || m.type === "sticker";
  const isPlay = m.type === "video" || m.type === "audio";
  const Icon =
    m.type === "image" || m.type === "sticker"
      ? ImageIcon
      : m.type === "video"
        ? Film
        : m.type === "audio"
          ? Music
          : FileText;
  const label =
    m.filename ||
    (m.type === "image"
      ? "Photo"
      : m.type === "video"
        ? "Video"
        : m.type === "audio"
          ? "Audio"
          : m.type === "sticker"
            ? "Sticker"
            : "Document");

  return (
    <div className="flex items-center gap-2.5 rounded-md p-2 mb-1 bg-wa-panel">
      <Icon size={18} className="text-wa-text shrink-0" />
      <span className="text-[13px] truncate max-w-[180px] text-wa-text">{label}</span>
      <div className="ml-auto flex gap-1">
        {playable && (
          <button
            onClick={() => setLoaded(true)}
            className="text-[11.5px] font-medium px-2.5 py-1 rounded bg-wa-out text-wa-text hover:opacity-90 transition-opacity inline-flex items-center gap-1"
            title={isPlay ? "play" : "open"}
            type="button"
          >
            {isPlay ? (
              <>
                <Play size={12} /> Play
              </>
            ) : (
              "Open"
            )}
          </button>
        )}
        {m.type === "document" && (
          <a
            href={lazy}
            target="_blank"
            rel="noreferrer"
            className="text-[11.5px] font-medium px-2.5 py-1 rounded bg-wa-out text-wa-text hover:opacity-90 transition-opacity inline-flex items-center gap-1"
            title="open"
          >
            Open
          </a>
        )}
        <a
          href={dl}
          className="text-[11.5px] font-medium px-2.5 py-1 rounded bg-wa-header text-wa-text hover:bg-wa-out inline-flex items-center gap-1 transition-colors"
          title="download"
        >
          <Download size={12} /> Download
        </a>
      </div>
    </div>
  );
}

// Renders a downloaded/served media URL inline by type. Shared by CachedMedia
// (disk-cached `/media/...` URL) and the tap-to-load lazy path so the per-type
// markup lives in exactly one place.
function InlineMedia({ m, src }: { m: Message; src: string }) {
  if (m.type === "image") return <ImageMedia src={src} />;
  if (m.type === "sticker") {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={src}
        alt="sticker"
        loading="lazy"
        className="mb-1 h-32 w-32 object-contain"
      />
    );
  }
  if (m.type === "video") {
    return (
      <video
        src={src}
        controls
        preload="metadata"
        playsInline
        className="rounded-md mb-1 max-h-80 max-w-full bg-black"
      />
    );
  }
  if (m.type === "audio") {
    return (
      <audio src={src} controls preload="metadata" className="mb-1 w-60 max-w-full" />
    );
  }
  // document + any unknown type → clickable WhatsApp-style file tile. Clicking
  // the name or "Open" views the file inline in a new tab (the /media route
  // serves an inline content-type, so the browser renders PDFs); "Download"
  // forces a save. Never a raw "Unsupported media type" label.
  const ext = String(m.filename || "").split(".").pop() || "";
  const kind = ext && ext.length <= 5 ? ext.toUpperCase() : "FILE";
  return (
    <div className="flex items-center gap-2.5 rounded-md p-2.5 mb-1 bg-wa-panel max-w-[260px]">
      <FileText size={24} className="text-wa-text-muted shrink-0" />
      <div className="min-w-0 flex-1">
        <a
          href={src}
          target="_blank"
          rel="noreferrer"
          title={m.filename || "Document"}
          className="block text-[13px] truncate text-wa-text hover:underline"
        >
          {m.filename || (m.type === "document" ? "Document" : "Attachment")}
        </a>
        <div className="mt-0.5 flex items-center gap-2 text-[11px] text-wa-text-muted">
          <span>{kind}</span>
          <a
            href={src}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-0.5 hover:text-wa-text"
          >
            Open
          </a>
          <a
            href={src}
            download={m.filename || ""}
            className="inline-flex items-center gap-0.5 hover:text-wa-text"
          >
            <Download size={11} /> Download
          </a>
        </div>
      </div>
    </div>
  );
}

function ImageMedia({ src }: { src: string }) {
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt=""
      loading="lazy"
      onClick={() => {
        if (src) window.open(src, "_blank", "noopener,noreferrer");
      }}
      className="rounded-md mb-1 max-h-80 max-w-full object-contain cursor-pointer"
    />
  );
}

function CachedMedia({ m, me }: { m: Message; me: boolean }) {
  void me;
  return <InlineMedia m={m} src={mediaUrl(m.mediaUrl)} />;
}
