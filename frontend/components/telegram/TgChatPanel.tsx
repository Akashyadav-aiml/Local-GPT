"use client";
// One open Telegram chat: header, messages (older pages on scroll-up, date
// separators, reply quotes, actions) and the composer.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { ArrowLeft, Copy, Download, Loader2, Megaphone, Pencil, Reply, Trash2, Users, X } from "lucide-react";
import { useConfirm } from "@/components/ConfirmDialog";
import { notify } from "@/lib/notify";
import { markTgRead, tgDayKey, tgDayLabel, type TgChat } from "@/lib/telegram";
import { useTgMessages, type TgUiMessage } from "@/lib/hooks/useTgMessages";
import { TgAvatar } from "./TgAvatar";
import { TgBubble, TgServicePill, type TgViewerImage } from "./TgBubble";
import { TgComposer } from "./TgComposer";
import { TgMessagesSkeleton } from "./TgSkeleton";

const NEAR_BOTTOM_PX = 120;
const LOAD_OLDER_PX = 80;
const LONG_PRESS_MS = 450;

type Actions = { reply: boolean; copy: boolean; edit: boolean; remove: boolean };

export function TgChatPanel({
  chat,
  me,
  connected,
  onBack,
  onRead,
}: {
  chat: TgChat;
  me: { id: number; name: string } | null;
  connected: boolean;
  onBack: () => void;
  onRead: (peerId: string) => void;
}) {
  const peerId = chat.peerId;
  const {
    messages,
    ready,
    error,
    hasMore,
    loadingOlder,
    loadOlder,
    reload,
    sendText,
    sendMedia,
    retry,
    discard,
    edit,
    remove,
  } = useTgMessages(peerId, me);
  const [confirm, confirmDialog] = useConfirm();
  const [reply, setReply] = useState<TgUiMessage | null>(null);
  const [editing, setEditing] = useState<TgUiMessage | null>(null);
  const [sheetFor, setSheetFor] = useState<TgUiMessage | null>(null);
  const [viewer, setViewer] = useState<TgViewerImage | null>(null);
  const [highlight, setHighlight] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);
  const restore = useRef<{ height: number; top: number; firstId: string | null } | null>(null);
  const didInitialScroll = useRef(false);
  const lastKey = useRef<string | null>(null);

  const byId = useMemo(() => new Map(messages.map((m) => [m.msgId, m] as const)), [messages]);

  // --------------------------------------------------------- scrolling

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !ready) return;
    const last = messages[messages.length - 1];
    const key = last ? last.msgId : null;
    if (restore.current && messages[0]?.msgId !== restore.current.firstId) {
      // Older page prepended: keep the reader where they were.
      el.scrollTop = el.scrollHeight - restore.current.height + restore.current.top;
      restore.current = null;
    } else if (!didInitialScroll.current) {
      didInitialScroll.current = true;
      scrollToBottom();
    } else if (key !== lastKey.current && last && (nearBottom.current || (last.fromMe && last.local))) {
      scrollToBottom();
    }
    lastKey.current = key;
  }, [messages, ready, scrollToBottom]);

  function onScroll() {
    const el = scrollRef.current;
    if (!el) return;
    nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    if (el.scrollTop < LOAD_OLDER_PX && hasMore && !loadingOlder && ready && !restore.current) {
      restore.current = { height: el.scrollHeight, top: el.scrollTop, firstId: messages[0]?.msgId ?? null };
      loadOlder().then((added) => {
        // Nothing was prepended (error / no rows): drop the pending restore.
        if (!added) restore.current = null;
      });
    }
  }

  const jumpTo = useCallback((msgId: string) => {
    const el = scrollRef.current?.querySelector<HTMLElement>(`[data-msgid="${CSS.escape(msgId)}"]`);
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    setHighlight(msgId);
    window.setTimeout(() => setHighlight((h) => (h === msgId ? null : h)), 1500);
  }, []);

  // --------------------------------------------------------- read state

  const lastIncoming = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (!m.fromMe && !m.local) return m.msgId;
    }
    return null;
  }, [messages]);
  const markedFor = useRef<string | null | undefined>(undefined);

  const markRead = useCallback(() => {
    if (!ready || document.visibilityState !== "visible") return;
    if (markedFor.current === lastIncoming) return;
    markedFor.current = lastIncoming;
    onRead(peerId);
    markTgRead(peerId).catch(() => {
      markedFor.current = undefined;
    });
  }, [lastIncoming, onRead, peerId, ready]);

  useEffect(() => {
    markRead();
    document.addEventListener("visibilitychange", markRead);
    return () => document.removeEventListener("visibilitychange", markRead);
  }, [markRead]);

  // --------------------------------------------------------- actions

  const actionsFor = useCallback(
    (m: TgUiMessage): Actions => {
      const server = !m.local;
      const live = server && connected && !m.deletedAt;
      return {
        reply: server && connected,
        copy: !!m.text,
        edit: live && m.fromMe && m.type === "text" && !!me && m.sentBy?.id === me.id,
        remove: live && m.fromMe,
      };
    },
    [connected, me],
  );

  const doCopy = useCallback(async (m: TgUiMessage) => {
    try {
      await navigator.clipboard.writeText(m.text);
      notify.success("Copied");
    } catch {
      notify.error("Couldn't copy the text.");
    }
  }, []);

  const doDelete = useCallback(
    async (m: TgUiMessage) => {
      const ok = await confirm({
        title: "Delete for everyone?",
        body: "The message is deleted on Telegram for everyone in this chat. It stays here, marked deleted.",
        confirmLabel: "Delete",
      });
      if (!ok) return;
      if (editing?.msgId === m.msgId) setEditing(null);
      await remove(m.msgId);
    },
    [confirm, editing, remove],
  );

  const run = useCallback(
    (action: keyof Actions, m: TgUiMessage) => {
      setSheetFor(null);
      if (action === "reply") {
        setEditing(null);
        setReply(m);
      } else if (action === "copy") doCopy(m);
      else if (action === "edit") {
        setReply(null);
        setEditing(m);
      } else if (action === "remove") doDelete(m);
    },
    [doCopy, doDelete],
  );

  // Long-press on touch screens opens the action sheet.
  const pressTimer = useRef<number | null>(null);
  const clearPress = () => {
    if (pressTimer.current) window.clearTimeout(pressTimer.current);
    pressTimer.current = null;
  };

  // --------------------------------------------------------- render

  const subtitle =
    chat.kind === "group"
      ? "Group"
      : chat.kind === "channel"
        ? `Channel${chat.username ? ` · @${chat.username}` : ""}`
        : chat.username
          ? `@${chat.username}`
          : "";

  const rows: React.ReactNode[] = [];
  let prev: TgUiMessage | null = null;
  for (const m of messages) {
    const day = tgDayKey(m.ts);
    const newDay = !prev || tgDayKey(prev.ts) !== day;
    if (newDay) rows.push(<DateSeparator key={`d-${day}`} label={tgDayLabel(m.ts)} />);
    if (m.type === "service") {
      rows.push(
        <div key={m.msgId} data-msgid={m.msgId}>
          <TgServicePill m={m} />
        </div>,
      );
      prev = m;
      continue;
    }
    const sameRun =
      !!prev &&
      !newDay &&
      prev.type !== "service" &&
      prev.fromMe === m.fromMe &&
      (m.fromMe ? (prev.sentBy?.id ?? null) === (m.sentBy?.id ?? null) : prev.fromId === m.fromId);
    const showSender = !sameRun && (m.fromMe || chat.kind === "group");
    const replied = m.replyToMsgId ? (byId.get(m.replyToMsgId) ?? null) : undefined;
    const acts = actionsFor(m);
    rows.push(
      <div
        key={m.msgId}
        data-msgid={m.msgId}
        className={clsx(
          "group/row flex items-center gap-1 rounded-md transition-colors",
          m.fromMe ? "flex-row-reverse" : "flex-row",
          sameRun ? "mt-0.5" : "mt-2",
          highlight === m.msgId && "bg-text-accent/10",
        )}
        onPointerDown={(e) => {
          if (e.pointerType !== "touch") return;
          clearPress();
          pressTimer.current = window.setTimeout(() => setSheetFor(m), LONG_PRESS_MS);
        }}
        onPointerUp={clearPress}
        onPointerMove={clearPress}
        onPointerCancel={clearPress}
        onContextMenu={(e) => {
          if (pressTimer.current !== null || sheetFor) e.preventDefault();
        }}
      >
        <TgBubble
          m={m}
          chatTitle={chat.title}
          showSender={showSender}
          replied={replied}
          onJumpTo={jumpTo}
          onOpenImage={setViewer}
          onRetry={m.local === "failed" && m.clientId ? () => retry(m.clientId!) : undefined}
          onDiscard={m.local === "failed" && m.clientId ? () => discard(m.clientId!) : undefined}
        />
        <HoverActions acts={acts} onAction={(a) => run(a, m)} />
      </div>,
    );
    prev = m;
  }

  return (
    <div className="h-full w-full flex flex-col min-w-0 bg-wa-chat">
      <header className="h-16 shrink-0 flex items-center gap-3 px-3 md:px-4 bg-wa-header border-b border-wa-divider">
        <button
          type="button"
          onClick={onBack}
          aria-label="Back to chats"
          className="md:hidden p-1.5 -ml-1 rounded-full text-wa-text-muted hover:bg-wa-hover hover:text-wa-text"
        >
          <ArrowLeft size={20} />
        </button>
        <TgAvatar peerId={peerId} title={chat.title} hasPhoto={chat.hasPhoto} size={40} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-[15px] font-medium text-wa-text">
            {chat.kind === "group" && <Users size={14} className="shrink-0 text-wa-text-muted" />}
            {chat.kind === "channel" && <Megaphone size={14} className="shrink-0 text-wa-text-muted" />}
            <span className="truncate">{chat.title}</span>
          </div>
          {subtitle && <div className="text-[12.5px] text-wa-text-muted truncate">{subtitle}</div>}
        </div>
      </header>

      <div className="relative flex-1 min-h-0 flex flex-col">
        {/* Overlay, not a row: a row would shift the list while the page loads. */}
        {loadingOlder && (
          <div
            className="absolute top-2 left-1/2 -translate-x-1/2 z-10 p-1.5 rounded-full bg-wa-panel shadow-sm text-wa-text-muted"
            aria-label="Loading older messages"
          >
            <Loader2 size={16} className="animate-spin" />
          </div>
        )}
        <div ref={scrollRef} onScroll={onScroll} className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
          {!ready ? (
            <TgMessagesSkeleton />
          ) : error && messages.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center gap-3 px-6 text-center">
              <p className="text-[13px] text-wa-text-muted">{error}</p>
              <button
                type="button"
                onClick={reload}
                className="h-8 px-3 rounded-md text-[13px] font-medium text-text-accent hover:bg-wa-hover"
              >
                Try again
              </button>
            </div>
          ) : (
            <div className="px-3 md:px-10 py-3">
              {!hasMore && messages.length > 0 && (
                <div className="flex justify-center py-2 text-[11.5px] text-wa-text-muted">Start of the saved history</div>
              )}
              {messages.length === 0 && (
                <div className="py-16 text-center text-[13px] text-wa-text-muted">No messages here yet.</div>
              )}
              {rows}
            </div>
          )}
        </div>
      </div>

      <TgComposer
        peerId={peerId}
        userId={me?.id ?? null}
        connected={connected}
        chatTitle={chat.title}
        reply={reply}
        onCancelReply={() => setReply(null)}
        editing={editing}
        onCancelEdit={() => setEditing(null)}
        onSendText={sendText}
        onSendMedia={sendMedia}
        onSaveEdit={edit}
      />

      {sheetFor && <ActionSheet acts={actionsFor(sheetFor)} onAction={(a) => run(a, sheetFor)} onClose={() => setSheetFor(null)} />}
      {viewer && <ImageViewer image={viewer} onClose={() => setViewer(null)} />}
      {confirmDialog}
    </div>
  );
}

function DateSeparator({ label }: { label: string }) {
  return (
    <div className="flex justify-center my-3">
      <div className="px-3 py-1 rounded-md bg-wa-panel/80 text-[12px] tracking-wide text-wa-text-muted font-medium shadow-sm">
        {label}
      </div>
    </div>
  );
}

const ACTION_META: Record<keyof Actions, { label: string; icon: typeof Reply; danger?: boolean }> = {
  reply: { label: "Reply", icon: Reply },
  copy: { label: "Copy", icon: Copy },
  edit: { label: "Edit", icon: Pencil },
  remove: { label: "Delete", icon: Trash2, danger: true },
};
const ACTION_ORDER: Array<keyof Actions> = ["reply", "copy", "edit", "remove"];

/** Desktop: small buttons beside the bubble on hover. */
function HoverActions({ acts, onAction }: { acts: Actions; onAction: (a: keyof Actions) => void }) {
  const shown = ACTION_ORDER.filter((a) => acts[a]);
  if (shown.length === 0) return null;
  return (
    <div className="hidden md:flex items-center gap-0.5 opacity-0 group-hover/row:opacity-100 focus-within:opacity-100 transition-opacity">
      {shown.map((a) => {
        const { label, icon: Icon, danger } = ACTION_META[a];
        return (
          <button
            key={a}
            type="button"
            onClick={() => onAction(a)}
            title={label}
            aria-label={label}
            className={clsx(
              "p-1.5 rounded-full hover:bg-wa-hover",
              danger ? "text-red-500" : "text-wa-text-muted hover:text-wa-text",
            )}
          >
            <Icon size={15} />
          </button>
        );
      })}
    </div>
  );
}

/** Touch: a bottom sheet after a long press. */
function ActionSheet({
  acts,
  onAction,
  onClose,
}: {
  acts: Actions;
  onAction: (a: keyof Actions) => void;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  const shown = ACTION_ORDER.filter((a) => acts[a]);
  return createPortal(
    <div
      className="fixed inset-0 z-[55] bg-[var(--scrim)] flex items-end justify-center"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label="Message actions"
    >
      <div className="w-full max-w-md bg-bg-surface border-t border-border-subtle rounded-t-xl py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
        {shown.length === 0 && <div className="px-4 py-3 text-[13px] text-text-tertiary">No actions for this message.</div>}
        {shown.map((a) => {
          const { label, icon: Icon, danger } = ACTION_META[a];
          return (
            <button
              key={a}
              type="button"
              onClick={() => onAction(a)}
              className={clsx(
                "w-full flex items-center gap-3 px-4 py-3 text-[14px] hover:bg-bg-elevated",
                danger ? "text-red-500" : "text-text-primary",
              )}
            >
              <Icon size={18} />
              {label}
            </button>
          );
        })}
      </div>
    </div>,
    document.body,
  );
}

/** Full-size photo. Escape and a click outside close it. */
function ImageViewer({ image, onClose }: { image: TgViewerImage; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return createPortal(
    <div
      className="fixed inset-0 z-[55] bg-bg-base/95 flex flex-col"
      role="dialog"
      aria-modal="true"
      aria-label={image.name}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="h-14 shrink-0 flex items-center gap-2 px-4">
        <div className="flex-1 min-w-0 text-[14px] text-text-primary truncate">{image.name}</div>
        {image.downloadHref && (
          <a
            href={image.downloadHref}
            download
            title="Download"
            aria-label="Download"
            className="p-2 rounded-full text-text-secondary hover:bg-bg-elevated hover:text-text-primary"
          >
            <Download size={20} />
          </a>
        )}
        <button
          type="button"
          onClick={onClose}
          title="Close"
          aria-label="Close"
          className="p-2 rounded-full text-text-secondary hover:bg-bg-elevated hover:text-text-primary"
        >
          <X size={20} />
        </button>
      </div>
      <div
        className="flex-1 min-h-0 flex items-center justify-center p-4"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={image.src} alt={image.name} className="max-w-full max-h-full object-contain" />
      </div>
    </div>,
    document.body,
  );
}
