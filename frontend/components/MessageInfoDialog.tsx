"use client";

/**
 * WhatsApp-style "Message info" for an outgoing message, opened from the
 * bubble's action menu.
 *
 *   1:1 chat → Read / Delivered (/ Played for voice notes) with times.
 *   group    → "Read by" and "Delivered to" lists, one row per member.
 *
 * Data: GET /api/wa/company/messages/:chatId/:msgId/info (per-recipient
 * receipts, backend/src/whatsapp/receipts.js). Messages sent before receipts
 * were recorded come back with no recipients; the dialog then falls back to
 * the message's own tick status and says the times are unavailable.
 *
 * Refreshes when the live tick advances and every few seconds while open,
 * because a group member's read receipt does not change the message status
 * once the first member has read it.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, CheckCheck, Clock, Headphones, X } from "lucide-react";
import type { Message } from "@/lib/types";
import { getJSON } from "@/lib/api";
import { formatMessageTime, formatReceiptTime } from "@/lib/datetime";
import { chatInitials, formatPhoneNumber, prettifyMediaMarker } from "@/lib/sender";
import Avatar from "./Avatar";

type Recipient = {
  jid: string;
  name: string | null;
  phone: string | null;
  avatarUrl: string | null;
  deliveredAt: number | null;
  readAt: number | null;
  playedAt: number | null;
};

type MessageInfo = {
  id: string;
  chatId: string;
  isGroup: boolean;
  ts: number;
  status: number | null;
  recipients: Recipient[];
};

const POLL_MS = 10_000;

const TYPE_LABEL: Record<Message["type"], string> = {
  text: "Message",
  image: "Photo",
  video: "Video",
  document: "Document",
  audio: "Voice message",
  sticker: "Sticker",
};

export default function MessageInfoDialog({
  chatId,
  isGroup,
  message,
  formatText,
  onClose,
}: {
  chatId: string;
  isGroup: boolean;
  /** Live row from the thread, so the header tick follows status updates. */
  message: Message;
  /** The bubble's text renderer (formatting, links, @mention names), so the preview matches the bubble. */
  formatText: (text: string) => ReactNode;
  onClose: () => void;
}) {
  const [info, setInfo] = useState<MessageInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Drop responses that finish after a newer request (poll + status refetch
  // can overlap), so an older snapshot never overwrites a newer one.
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const data = await getJSON<MessageInfo>(
        `/api/wa/company/messages/${encodeURIComponent(chatId)}/${encodeURIComponent(message.id)}/info`,
        { noStore: true }
      );
      if (mine !== seq.current) return;
      setInfo(data);
      setError(null);
    } catch (e: unknown) {
      if (mine !== seq.current) return;
      setError(e instanceof Error && e.message ? e.message : "Could not load message info");
    }
  }, [chatId, message.id]);

  useEffect(() => {
    load();
  }, [load, message.status]);

  useEffect(() => {
    const t = window.setInterval(() => {
      if (document.visibilityState === "visible") load();
    }, POLL_MS);
    return () => window.clearInterval(t);
  }, [load]);

  // Esc closes the dialog, not the chat: the widget's window-level Esc handler
  // treats an unclaimed Escape as "go back" (same contract as the delete dialog).
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const status = Math.max(message.status ?? 0, info?.status ?? 0);
  const recipients = info?.recipients ?? [];
  const previewText =
    prettifyMediaMarker(message.text || message.preview || "").trim() ||
    message.filename ||
    TYPE_LABEL[message.type] ||
    "Message";

  let body: ReactNode;
  if (!info && !error) {
    body = <p className="px-5 py-6 text-[13.5px] text-wa-text-muted">Loading…</p>;
  } else if (!info && error) {
    body = (
      <div className="px-5 py-6 text-[13.5px] text-wa-text-muted">
        <p>{error}</p>
        <button
          type="button"
          onClick={load}
          className="mt-2 text-status-online font-medium hover:underline"
        >
          Try again
        </button>
      </div>
    );
  } else if (status <= 1) {
    body = <Note>Waiting to send. Receipts appear once WhatsApp delivers it.</Note>;
  } else if (isGroup) {
    body = <GroupReceipts recipients={recipients} status={status} />;
  } else {
    body = (
      <DirectReceipts
        recipient={recipients[0] ?? null}
        status={status}
        isAudio={message.type === "audio"}
      />
    );
  }

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
      role="presentation"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="wa-msg-info-title"
        onClick={(e) => e.stopPropagation()}
        className="flex w-full max-w-[420px] max-h-[85vh] flex-col overflow-hidden rounded-lg bg-wa-panel shadow-2xl animate-[wa-menu-in_120ms_ease-out]"
      >
        <div className="flex items-center gap-3 px-4 py-3 border-b border-wa-divider">
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="inline-flex h-8 w-8 items-center justify-center rounded-full text-wa-text-muted hover:bg-wa-hover hover:text-wa-text transition-colors"
          >
            <X size={18} />
          </button>
          <h2 id="wa-msg-info-title" className="text-[16px] font-medium text-wa-text">
            Message info
          </h2>
        </div>

        <div className="overflow-y-auto">
          <div className="bg-wa-chat px-5 py-4 flex justify-end">
            <div className="max-w-[85%] rounded-bubble bg-wa-out px-2.5 py-1.5 shadow">
              <p className="whitespace-pre-wrap break-words text-[14px] text-wa-text line-clamp-6">
                {formatText(previewText)}
              </p>
              <div className="mt-0.5 flex items-center justify-end gap-1 text-[11px] text-wa-text-muted">
                {formatMessageTime(message.ts)}
                <Tick status={status} />
              </div>
            </div>
          </div>
          {body}
        </div>
      </div>
    </div>,
    document.body
  );
}

function Tick({ status }: { status: number }) {
  if (status <= 1) return <Clock size={13} className="text-wa-text-muted" />;
  if (status === 2) return <Check size={15} className="text-wa-text-muted" />;
  if (status === 3) return <CheckCheck size={15} className="text-wa-text-muted" />;
  return <CheckCheck size={15} className="text-wa-out-tick" />;
}

function Note({ children }: { children: ReactNode }) {
  return <p className="px-5 py-4 text-[12.5px] leading-snug text-wa-text-muted">{children}</p>;
}

const NO_TIMES_NOTE =
  "Receipt times are only recorded for messages sent after message info was added.";

/** 1:1 chat: one recipient, shown as Read / Delivered (/ Played) rows. */
function DirectReceipts({
  recipient,
  status,
  isAudio,
}: {
  recipient: Recipient | null;
  status: number;
  isAudio: boolean;
}) {
  // A receipt row is authoritative for times; the stored status still proves
  // that a step happened when its time was never recorded.
  const value = (at: number | null | undefined, reached: boolean) =>
    at ? formatReceiptTime(at) : reached ? "Time not recorded" : "—";
  const reachedRead = status >= 4 || !!recipient?.readAt || !!recipient?.playedAt;
  const reachedDelivered = status >= 3 || reachedRead || !!recipient?.deliveredAt;
  const showPlayed = isAudio || !!recipient?.playedAt;
  return (
    <div className="py-1">
      {showPlayed && (
        <Row
          icon={<Headphones size={18} className="text-wa-out-tick" />}
          label="Played"
          value={value(recipient?.playedAt, status >= 5)}
        />
      )}
      <Row
        icon={<CheckCheck size={18} className="text-wa-out-tick" />}
        label="Read"
        value={value(recipient?.readAt, reachedRead)}
      />
      <Row
        icon={<CheckCheck size={18} className="text-wa-text-muted" />}
        label="Delivered"
        value={value(recipient?.deliveredAt, reachedDelivered)}
      />
      {!recipient && status >= 3 && <Note>{NO_TIMES_NOTE}</Note>}
    </div>
  );
}

function Row({ icon, label, value }: { icon: ReactNode; label: string; value: string }) {
  return (
    <div className="flex items-start gap-3 px-5 py-3">
      <span className="mt-0.5 shrink-0">{icon}</span>
      <div className="min-w-0">
        <div className="text-[14.5px] text-wa-text">{label}</div>
        <div className="text-[13px] text-wa-text-muted">{value}</div>
      </div>
    </div>
  );
}

/** Group: "Read by" and "Delivered to" lists, like WhatsApp. */
function GroupReceipts({ recipients, status }: { recipients: Recipient[]; status: number }) {
  const readBy = recipients.filter((r) => r.readAt || r.playedAt);
  const deliveredTo = recipients.filter((r) => !r.readAt && !r.playedAt && r.deliveredAt);
  if (!recipients.length) {
    return (
      <div className="py-1">
        <Note>
          {status >= 4
            ? "Read by at least one member."
            : status === 3
              ? "Delivered to at least one member."
              : "Sent. Not delivered to anyone yet."}
          {status >= 3 && ` ${NO_TIMES_NOTE}`}
        </Note>
      </div>
    );
  }
  return (
    <div className="py-1">
      <Section
        icon={<CheckCheck size={18} className="text-wa-out-tick" />}
        title="Read by"
        people={readBy}
        timeOf={(r) => r.readAt ?? r.playedAt}
        empty="No one yet"
      />
      <div className="mx-5 border-t border-wa-divider" />
      <Section
        icon={<CheckCheck size={18} className="text-wa-text-muted" />}
        title="Delivered to"
        people={deliveredTo}
        timeOf={(r) => r.deliveredAt}
        empty={readBy.length ? "Everyone who received it has read it" : "No one yet"}
      />
    </div>
  );
}

function Section({
  icon,
  title,
  people,
  timeOf,
  empty,
}: {
  icon: ReactNode;
  title: string;
  people: Recipient[];
  timeOf: (r: Recipient) => number | null;
  empty: string;
}) {
  return (
    <section className="py-2">
      <div className="flex items-center gap-2 px-5 py-1.5 text-[13px] font-medium text-wa-text-muted">
        {icon}
        {title}
        {people.length > 0 && <span className="font-normal">· {people.length}</span>}
      </div>
      {people.length === 0 ? (
        <p className="px-5 py-1.5 text-[13px] text-wa-text-muted">{empty}</p>
      ) : (
        <ul>
          {people.map((r) => {
            const phone = formatPhoneNumber(r.phone);
            const label = r.name || phone || "Unknown";
            return (
              <li key={r.jid} className="flex items-center gap-3 px-5 py-2">
                <Avatar src={r.avatarUrl} alt={label} initials={chatInitials(label)} size={36} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[14.5px] text-wa-text">{label}</div>
                  {r.name && phone && (
                    <div className="truncate text-[12.5px] text-wa-text-muted">{phone}</div>
                  )}
                </div>
                <span className="shrink-0 text-[12px] text-wa-text-muted">
                  {formatReceiptTime(timeOf(r))}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
