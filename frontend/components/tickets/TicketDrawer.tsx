"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import {
  AlarmClock,
  ArrowRight,
  ArrowUpRight,
  Ban,
  CheckCircle2,
  CircleDot,
  Flag,
  FolderOpen,
  Link2,
  MessageSquareReply,
  RotateCcw,
  StickyNote,
  Ticket as TicketIcon,
  X,
} from "lucide-react";
import { toast } from "sonner";

import { useAuth } from "@/components/AuthGate";
import { useSelfDigits } from "@/lib/company-session";
import { prettifyMediaMarker, renderMentionedText } from "@/lib/sender";
import { useSocketEvent } from "@/lib/realtime";
import { useConfirm, type ConfirmOptions } from "@/components/ConfirmDialog";
import { TagPill } from "@/components/ticketing/TagPill";
import {
  PRIORITY_TONE,
  PriorityPill,
  StatusPill,
  TONE,
  fmtDuration,
  fullTime,
} from "@/components/tickets/TicketBits";
import { lazyMediaUrl } from "@/lib/api";
import { apiFailure } from "@/lib/employees";
import {
  CHANNEL_LABEL,
  CLOSE_REASON_LABEL,
  EVENT_LABEL,
  PRIORITIES,
  PRIORITY_LABEL,
  STATUS_LABEL,
  addTicketNote,
  announceTicketsChanged,
  chatMessageHref,
  getTicket,
  updateTicket,
  type TicketCloseReason,
  type TicketDetail,
  type TicketEvent,
  type TicketEventType,
  type TicketMessage,
  type TicketPatch,
  type TicketPriority,
  type TicketStatus,
} from "@/lib/ticketing";

const NOTE_MAX = 2000;
const LABEL = "text-xs font-semibold uppercase tracking-wide text-text-tertiary";
const SELECT =
  "w-full text-sm rounded-md bg-bg-base border border-border-subtle text-text-primary px-2.5 py-2 outline-none focus:border-text-accent disabled:opacity-60";
const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-text-accent/60";
const BTN =
  "inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm border border-border-subtle text-text-secondary hover:bg-bg-elevated hover:text-text-primary disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer transition-colors " +
  FOCUS;
const BTN_PRIMARY =
  "inline-flex items-center gap-1.5 bg-text-accent hover:opacity-90 text-bg-base font-semibold px-3 py-2 rounded-lg text-sm disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer transition-opacity " +
  FOCUS;
// Quiet de-escalation action ("Not a ticket") — present but not competing with the primary CTA.
const BTN_SUBTLE =
  "inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm text-text-tertiary hover:bg-bg-elevated hover:text-text-secondary disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer transition-colors " +
  FOCUS;

const EVENT_ICON: Record<TicketEventType, typeof CircleDot> = {
  opened: TicketIcon,
  status_changed: CircleDot,
  priority_changed: Flag,
  category_changed: FolderOpen,
  note_added: StickyNote,
  closed: CheckCircle2,
  reopened: RotateCcw,
  sla_breached: AlarmClock,
  done_ignored: Ban,
  message_linked: Link2,
  message_moved: ArrowUpRight,
};

/** A from/to value as a label: status / priority codes, close reasons, or category names. */
function valueLabel(type: TicketEventType, v: string | null): string {
  if (v == null || v === "") return type === "category_changed" ? "No category" : "—";
  if (type === "priority_changed") return PRIORITY_LABEL[v as TicketPriority] ?? v;
  if (type === "category_changed") return v;
  // sla_breached stores the deadline (epoch ms) it passed.
  if (type === "sla_breached") return Number.isFinite(Number(v)) ? `Deadline ${fullTime(Number(v))}` : v;
  return STATUS_LABEL[v as TicketStatus] ?? CLOSE_REASON_LABEL[v as TicketCloseReason] ?? v;
}

/** The event's `note` as words: the backend stores codes for system notes. */
function noteLabel(e: TicketEvent): string | null {
  if (!e.note) return null;
  if (e.type === "opened") return e.note === "chat" ? "From a “checking” reply" : e.note === "manual" ? "Opened by hand" : e.note;
  if (e.type === "closed") return e.note === "done" ? null : CLOSE_REASON_LABEL[e.note as TicketCloseReason] ?? e.note;
  if (e.type === "done_ignored") return null; // the title already says why
  if (e.type === "message_linked") return null; // "internal" is in the title
  return e.note;
}

function eventTitle(e: TicketEvent): string {
  const who = e.actorName ?? (e.actorId == null ? "System" : "Someone");
  if (e.type === "done_ignored") return `${who} replied done — ignored (not the owner)`;
  // A person's link is Attach to ticket; the system's is the client writing again.
  if (e.type === "message_linked") {
    if (e.note === "internal") return "Team chat message tagged";
    return e.actorId != null ? "Message attached" : "Client wrote again (message added)";
  }
  return EVENT_LABEL[e.type];
}

type Tab = "activity" | "chat" | "notes";

/** One ticket in a right-side panel: details, edits, status buttons, activity, linked chat and notes. */
export function TicketDrawer({
  id,
  canWrite,
  onClose,
  onChanged,
}: {
  id: number;
  canWrite: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [data, setData] = useState<TicketDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<Tab>("activity");
  const [note, setNote] = useState("");
  const { user } = useAuth();
  // WhatsApp "@<digits>" tags read "@Name" (or "@You"), as in the chat.
  const selfDigits = useSelfDigits();
  const [confirm, confirmDialog] = useConfirm();
  // While the confirmation is up, Escape belongs to it alone.
  const confirmOpen = useRef(false);

  const load = useCallback(async () => {
    try {
      setData(await getTicket(id));
      setError(null);
    } catch (e) {
      setError(apiFailure(e, "Couldn't load the ticket.").message);
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);
  // Someone else changed this ticket (closed it, the client wrote again, an
  // SLA breach): show it now, so no button acts on a stale status.
  useSocketEvent<{ ids?: number[] }>(
    "ticketing:changed",
    (p) => {
      if (!p?.ids || p.ids.includes(id)) void load();
    },
    [id, load]
  );

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape" && !e.defaultPrevented && !confirmOpen.current) onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function ask(opts: ConfirmOptions): Promise<boolean> {
    confirmOpen.current = true;
    try {
      return await confirm(opts);
    } finally {
      // After this keydown has finished reaching the window listener.
      setTimeout(() => {
        confirmOpen.current = false;
      }, 0);
    }
  }

  async function run(action: () => Promise<TicketDetail>, done: string, failed: string): Promise<boolean> {
    setBusy(true);
    try {
      setData(await action());
      toast.success(done);
      announceTicketsChanged();
      onChanged();
      return true;
    } catch (e) {
      toast.error(apiFailure(e, failed).message);
      await load();
      return false;
    } finally {
      setBusy(false);
    }
  }

  const patch = (p: TicketPatch, done: string, failed = "Couldn't update the ticket.") =>
    run(() => updateTicket(id, p), done, failed);

  async function closeAs(reason: TicketCloseReason) {
    const ok = await ask(
      reason === "done"
        ? { title: "Close this ticket?", body: "It moves to Done. You can reopen it later.", confirmLabel: "Close ticket" }
        : {
            title: "Not a ticket?",
            body: "It closes and is listed under Done as \u201cNot a ticket\u201d. You can reopen it.",
            confirmLabel: "Not a ticket",
          }
    );
    if (ok) await patch({ status: "done", closeReason: reason }, reason === "done" ? "Ticket closed" : "Marked not a ticket");
  }

  async function addNote(e: React.FormEvent) {
    e.preventDefault();
    const body = note.trim();
    if (!body) return;
    if (await run(() => addTicketNote(id, body), "Note added", "Couldn't add the note.")) setNote("");
  }

  const t = data?.ticket;
  const isDone = t?.status === "done";
  const waiting = t?.status === "waiting_client" || t?.status === "waiting_finance";
  // Any writer may close a ticket when it's done; the opener, whoever closed it,
  // or an admin may reopen it (same rule as the backend's assertCanReopen).
  const mayReopen = Boolean(
    user && t && (user.role === "admin" || t.openedBy?.id === user.id || t.closedBy?.id === user.id)
  );
  const canClose = canWrite;
  const canReopen = canWrite && mayReopen;

  // The Chat tab is the client's group; team-chat messages show in "From team chat".
  const chatMessages = data?.messages.filter((m) => m.role !== "internal") ?? [];
  const tabs: { key: Tab; label: string; count?: number }[] = [
    { key: "activity", label: "Activity" },
    { key: "chat", label: "Chat", count: chatMessages.length },
    { key: "notes", label: "Notes", count: data?.notes.length },
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-[var(--scrim)]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ticket-title"
      onClick={onClose}
    >
      <div
        className="w-full sm:max-w-xl h-full flex flex-col bg-bg-surface border-l border-border-subtle shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-4 sm:px-5 pt-4 pb-3 border-b border-border-subtle">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-base font-semibold text-text-primary tabular-nums">{t?.key ?? "Ticket"}</span>
            {t && <StatusPill ticket={t} />}
            {t && <PriorityPill priority={t.priority} />}
            <button
              type="button"
              onClick={onClose}
              className="ml-auto p-1.5 rounded-md text-text-tertiary hover:text-text-primary hover:bg-bg-elevated transition-colors"
              aria-label="Close"
            >
              <X size={16} />
            </button>
          </div>
          <h2 id="ticket-title" className="mt-1.5 text-lg font-semibold text-text-primary leading-snug break-words">
            {t ? prettifyMediaMarker(renderMentionedText(t.subject, t.mentions, selfDigits)) : error ? "" : "Loading…"}
          </h2>
          {t && (
            <div className="mt-1.5 flex flex-col gap-1 min-w-0">
              {(t.clientName || (t.tag && t.tag.name !== t.clientName)) && (
                <div className="flex items-center gap-2 flex-wrap min-w-0">
                  {t.clientName && (
                    <span className="text-sm font-medium text-text-primary truncate max-w-full">{t.clientName}</span>
                  )}
                  {t.tag && t.tag.name !== t.clientName && <TagPill tag={t.tag} className="max-w-[160px]" />}
                </div>
              )}
              <div className="flex items-center gap-x-1.5 gap-y-0.5 flex-wrap text-xs text-text-tertiary min-w-0">
                {[
                  t.mt5Login ? `MT5 ${t.mt5Login}` : null,
                  t.groupName || null,
                  t.source === "chat" ? "From chat" : t.channel ? `Manual · ${CHANNEL_LABEL[t.channel]}` : "Manual",
                ]
                  .filter((x): x is string => Boolean(x))
                  .map((item, i) => (
                    <span key={i} className="flex items-center gap-x-1.5 min-w-0">
                      {i > 0 && (
                        <span aria-hidden="true" className="opacity-50">
                          ·
                        </span>
                      )}
                      <span className="truncate max-w-[240px]">{item}</span>
                    </span>
                  ))}
              </div>
            </div>
          )}
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto">
          {error && <div className="m-5 text-sm text-status-offline">{error}</div>}
          {!t || !data ? (
            !error && (
              <div className="m-5 space-y-3" aria-hidden>
                <div className="h-24 rounded-lg bg-bg-elevated animate-pulse" />
                <div className="h-40 rounded-lg bg-bg-elevated animate-pulse" />
              </div>
            )
          ) : (
            <>
              {/* Editable fields */}
              <section className="px-4 sm:px-5 py-4 border-b border-border-subtle grid grid-cols-1 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-3">
                <div>
                  <label htmlFor="ticket-status" className={clsx(LABEL, "block mb-1.5")}>
                    Status
                  </label>
                  <select
                    id="ticket-status"
                    value={t.status}
                    disabled={!canWrite || busy || isDone}
                    onChange={(e) => {
                      const s = e.target.value as TicketStatus;
                      void patch({ status: s }, `Status: ${STATUS_LABEL[s]}`);
                    }}
                    className={SELECT}
                  >
                    {isDone && <option value="done">{STATUS_LABEL.done}</option>}
                    {(["open", "waiting_client", "waiting_finance"] as const).map((s) => (
                      <option key={s} value={s}>
                        {STATUS_LABEL[s]}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <div id="ticket-priority-label" className={clsx(LABEL, "mb-1.5")}>
                    Priority
                  </div>
                  <PriorityPicker
                    value={t.priority}
                    disabled={!canWrite || busy}
                    onChange={(p) => void patch({ priority: p }, `Priority: ${PRIORITY_LABEL[p]}`)}
                  />
                </div>
              </section>

              {/* Actions */}
              {canWrite && (
                <section className="px-4 sm:px-5 py-3 border-b border-border-subtle">
                  <div className="flex flex-wrap gap-2">
                    {isDone ? (
                      canReopen && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void patch({ status: "open" }, "Ticket reopened", "Couldn't reopen the ticket.")}
                          className={BTN}
                        >
                          <RotateCcw size={15} /> Reopen
                        </button>
                      )
                    ) : (
                      <>
                        {canClose && (
                          <button type="button" disabled={busy} onClick={() => void closeAs("done")} className={BTN_PRIMARY}>
                            <CheckCircle2 size={15} /> Close ticket
                          </button>
                        )}
                        {t.status !== "waiting_client" && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void patch({ status: "waiting_client" }, "Waiting on client")}
                            className={BTN}
                          >
                            Waiting on client
                          </button>
                        )}
                        {t.status !== "waiting_finance" && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void patch({ status: "waiting_finance" }, "Waiting on finance")}
                            className={BTN}
                          >
                            Waiting on finance
                          </button>
                        )}
                        {waiting && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void patch({ status: "open" }, "Back to open")}
                            className={BTN}
                          >
                            <RotateCcw size={15} /> Back to open
                          </button>
                        )}
                        {canClose && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void closeAs("not_a_ticket")}
                            className={clsx(BTN_SUBTLE, "sm:ml-auto")}
                          >
                            <Ban size={15} /> Not a ticket
                          </button>
                        )}
                      </>
                    )}
                  </div>
                  {isDone && !canReopen && (
                    <p className="mt-2 text-xs text-text-tertiary">
                      Only {t.openedBy?.name ?? "the employee who opened it"}
                      {t.closedBy && t.closedBy.id !== t.openedBy?.id ? `, ${t.closedBy.name}` : ""} or an admin can reopen
                      this ticket.
                    </p>
                  )}
                </section>
              )}

              {/* Read-only facts */}
              <section className="px-4 sm:px-5 py-4 border-b border-border-subtle">
                <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm">
                  <Fact label="Opened by">{t.openedBy?.name ?? "—"}</Fact>
                  <Fact label="Opened at">{fullTime(t.openedAt)}</Fact>
                  <Fact label={"Time to reply \u201cchecking\u201d"}>
                    {t.source === "chat" && t.replyMs != null ? fmtDuration(t.replyMs) : "—"}
                  </Fact>
                  {isDone && (
                    <Fact label={t.closeReason === "not_a_ticket" ? "Marked not a ticket by" : "Closed by"}>
                      {t.closedBy?.name ?? "—"}
                      {t.closedAt != null && <div className="text-xs text-text-tertiary">{fullTime(t.closedAt)}</div>}
                    </Fact>
                  )}
                  {t.reopenCount > 0 && (
                    <Fact label="Reopened">
                      {t.reopenCount} time{t.reopenCount === 1 ? "" : "s"}
                    </Fact>
                  )}
                </dl>

                {(t.sourceText || t.sourceSenderName) && (
                  <div className="mt-4">
                    <div className={clsx(LABEL, "mb-1.5")}>
                      {data.messages.some((m) => m.role === "client" && m.id !== t.sourceMessageId)
                        ? "Client's first message"
                        : "Client's message"}
                    </div>
                    <ChatMessageLink
                      chatId={t.chatId}
                      messageId={t.sourceMessageId}
                      className="block rounded-lg bg-bg-base border border-border-subtle px-3 py-2.5"
                    >
                      <div className="flex items-center gap-2 text-xs text-text-tertiary mb-1">
                        <span className="font-medium text-text-secondary">{t.sourceSenderName ?? "Client"}</span>
                        <span>{fullTime(t.clientMessageAt)}</span>
                      </div>
                      <MessageBody
                        chatId={t.chatId}
                        message={data.messages.find((m) => m.id === t.sourceMessageId) ?? null}
                        text={renderMentionedText(t.sourceText, t.mentions, selfDigits)}
                      />
                    </ChatMessageLink>
                  </div>
                )}
                <AddedMessages
                  messages={data.messages.filter((m) => m.role === "client" && m.id !== t.sourceMessageId)}
                  events={data.events}
                  render={(text, mentions) => renderMentionedText(text, mentions, selfDigits)}
                  ticketChatId={t.chatId}
                />
                <AddedMessages
                  team
                  messages={data.messages.filter((m) => m.role === "internal")}
                  events={data.events}
                  ticketChatId={t.chatId}
                  render={(text, mentions) => renderMentionedText(text, mentions, selfDigits)}
                />
                {t.description && (
                  <div className="mt-4">
                    <div className={clsx(LABEL, "mb-1.5")}>Details</div>
                    <p className="text-sm text-text-primary whitespace-pre-wrap break-words">{t.description}</p>
                  </div>
                )}
              </section>

              {/* Tabs */}
              <div role="tablist" aria-label="Ticket history" className="flex gap-1 px-4 sm:px-5 pt-3 border-b border-border-subtle">
                {tabs.map((x) => (
                  <button
                    key={x.key}
                    type="button"
                    role="tab"
                    aria-selected={tab === x.key}
                    onClick={() => setTab(x.key)}
                    className={clsx(
                      "px-3 py-2 -mb-px text-sm font-medium border-b-2 transition-colors inline-flex items-center gap-1.5",
                      tab === x.key
                        ? "border-text-accent text-text-primary"
                        : "border-transparent text-text-tertiary hover:text-text-primary"
                    )}
                  >
                    {x.label}
                    {x.count != null && x.count > 0 && <span className="text-xs tabular-nums text-text-tertiary">{x.count}</span>}
                  </button>
                ))}
              </div>

              <section className="px-4 sm:px-5 py-4" role="tabpanel">
                {tab === "activity" && <Activity events={data.events} />}
                {tab === "chat" &&
                  (chatMessages.length === 0 ? (
                    <p className="text-sm text-text-tertiary">No chat messages are linked to this ticket.</p>
                  ) : (
                    <ol className="space-y-2.5">
                      {chatMessages.map((m) => {
                        const reply = m.role === "reply";
                        return (
                          <li key={m.id} className={clsx("flex", reply ? "justify-end" : "justify-start")}>
                            <ChatMessageLink
                              chatId={m.chatId}
                              messageId={m.id}
                              className={clsx(
                                "block max-w-[85%] rounded-lg px-3 py-2 border",
                                reply
                                  ? "bg-[color-mix(in_srgb,var(--text-accent)_10%,var(--bg-surface))] border-[color-mix(in_srgb,var(--text-accent)_30%,transparent)]"
                                  : "bg-bg-base border-border-subtle"
                              )}
                            >
                              <div className="flex items-center gap-2 text-xs text-text-tertiary mb-0.5">
                                <span className="font-medium text-text-secondary truncate">
                                  {m.senderName ?? (reply ? "Team" : "Client")}
                                </span>
                                <span className="shrink-0">{fullTime(m.ts)}</span>
                              </div>
                              <MessageBody chatId={m.chatId} message={m} text={renderMentionedText(m.text, m.mentions, selfDigits)} />
                            </ChatMessageLink>
                          </li>
                        );
                      })}
                    </ol>
                  ))}
                {tab === "notes" && (
                  <>
                    <p className="text-xs text-text-tertiary mb-3">Only the team sees these.</p>
                    {data.notes.length === 0 ? (
                      <p className="text-sm text-text-tertiary">No notes yet.</p>
                    ) : (
                      <ul className="space-y-2">
                        {data.notes.map((n) => (
                          <li key={n.id} className="rounded-lg bg-bg-base border border-border-subtle px-3 py-2">
                            <div className="text-xs text-text-tertiary mb-0.5">
                              <span className="font-medium text-text-secondary">{n.authorName ?? "—"}</span> · {fullTime(n.at)}
                            </div>
                            <p className="text-sm text-text-primary whitespace-pre-wrap break-words">{n.body}</p>
                          </li>
                        ))}
                      </ul>
                    )}
                    {canWrite && (
                      <form onSubmit={addNote} className="mt-3">
                        <textarea
                          value={note}
                          onChange={(e) => setNote(e.target.value.slice(0, NOTE_MAX))}
                          rows={3}
                          maxLength={NOTE_MAX}
                          placeholder="Add an internal note"
                          aria-label="Internal note"
                          className="w-full resize-y text-sm rounded-md bg-bg-base border border-border-subtle text-text-primary px-3 py-2 outline-none focus:border-text-accent placeholder:text-text-disabled"
                        />
                        <div className="mt-2 flex items-center justify-between gap-2">
                          <span className="text-xs tabular-nums text-text-tertiary">
                            {note.length}/{NOTE_MAX}
                          </span>
                          <button type="submit" disabled={busy || !note.trim()} className={BTN_PRIMARY}>
                            Add note
                          </button>
                        </div>
                      </form>
                    )}
                  </>
                )}
              </section>
            </>
          )}
        </div>
        {confirmDialog}
      </div>
    </div>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className={clsx(LABEL, "mb-0.5")}>{label}</dt>
      <dd className="text-text-primary break-words">{children}</dd>
    </div>
  );
}

function Activity({ events }: { events: TicketEvent[] }) {
  if (events.length === 0) return <p className="text-sm text-text-tertiary">No activity yet.</p>;
  return (
    <ol className="space-y-3">
      {events.map((e) => {
        const Icon = EVENT_ICON[e.type] ?? CircleDot;
        const showValues = e.fromValue != null || e.toValue != null;
        const alert = e.type === "sla_breached" || e.type === "done_ignored";
        return (
          <li key={e.id} className="flex gap-3 text-sm">
            <span
              className={clsx(
                "mt-0.5 w-7 h-7 shrink-0 rounded-full border flex items-center justify-center",
                alert
                  ? "text-[color-mix(in_srgb,var(--status-offline)_80%,var(--text-primary))] border-[color-mix(in_srgb,var(--status-offline)_35%,transparent)] bg-[color-mix(in_srgb,var(--status-offline)_10%,transparent)]"
                  : "text-text-tertiary border-border-subtle bg-bg-base"
              )}
              aria-hidden
            >
              <Icon size={14} />
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-text-primary font-medium">{eventTitle(e)}</div>
              {showValues && (
                <div className="mt-0.5 flex items-center gap-1.5 flex-wrap text-text-secondary">
                  {e.fromValue != null && <span>{valueLabel(e.type, e.fromValue)}</span>}
                  {e.fromValue != null && <ArrowRight size={12} className="text-text-tertiary" aria-hidden />}
                  <span>{valueLabel(e.type, e.toValue)}</span>
                </div>
              )}
              {noteLabel(e) && <p className="mt-0.5 text-text-secondary whitespace-pre-wrap break-words">{noteLabel(e)}</p>}
              <div className="mt-0.5 text-xs text-text-tertiary flex items-center gap-1.5 flex-wrap">
                {e.type !== "done_ignored" && <span>{e.actorName ?? (e.actorId == null ? "System" : "Someone")}</span>}
                {e.type !== "done_ignored" && <span aria-hidden>·</span>}
                <span>{fullTime(e.at)}</span>
                {e.messageId && e.type !== "message_linked" && e.type !== "message_moved" && (
                  <span className="inline-flex items-center gap-1">
                    · <MessageSquareReply size={11} aria-hidden /> from a chat reply
                  </span>
                )}
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * Messages put on the ticket besides its first one, oldest first: who wrote
 * each and when, its text, and how it got here. Default: the client's own
 * ("Attached by Akash" from Attach to ticket, or "Added automatically" when
 * the same client wrote again while the ticket was open). `team`: messages
 * from the team's own groups, tagged on with Attach to ticket, with the group
 * they were sent in. Each opens the chat at that message.
 */
function AddedMessages({
  messages,
  events,
  render,
  team = false,
  ticketChatId,
}: {
  messages: TicketMessage[];
  events: TicketEvent[];
  render: (text: string, mentions: TicketMessage["mentions"]) => string;
  team?: boolean;
  /** The ticket's own group; a message from any other chat names its group. */
  ticketChatId: string | null;
}) {
  if (messages.length === 0) return null;
  return (
    <div className="mt-4">
      <div className={clsx(LABEL, "mb-1.5")}>
        {team ? "From team chat" : "Added later"} <span className="normal-case font-normal">({messages.length})</span>
      </div>
      <ol
        className={clsx(
          "space-y-2 border-l-2 pl-3",
          team
            ? "border-[color-mix(in_srgb,var(--text-tertiary)_50%,transparent)]"
            : "border-[color-mix(in_srgb,var(--text-accent)_40%,transparent)]"
        )}
      >
        {messages.map((m) => {
          // Events are newest first, so this is how it got onto this ticket last.
          const how = events.find((e) => e.type === "message_linked" && e.messageId === m.id);
          return (
            <li key={m.id}>
              <ChatMessageLink
                chatId={m.chatId}
                messageId={m.id}
                className="block rounded-lg bg-bg-base border border-border-subtle px-3 py-2.5"
              >
                <div className="flex items-center gap-2 text-xs text-text-tertiary mb-1 min-w-0">
                  <span className="font-medium text-text-secondary truncate">
                    {m.senderName ?? (team ? "Team member" : "Client")}
                  </span>
                  {/* Team messages, and client messages attached from another of the client's groups (or another client). */}
                  {(team || m.chatId !== ticketChatId) && m.chatName && <span className="truncate">in {m.chatName}</span>}
                  <span className="shrink-0">{fullTime(m.ts)}</span>
                </div>
                <MessageBody chatId={m.chatId} message={m} text={render(m.text, m.mentions)} />
                {how && (
                  <div className="mt-1 flex items-center gap-1 text-xs text-text-tertiary">
                    <Link2 size={11} aria-hidden />
                    {how.actorId != null
                      ? `${team ? "Tagged" : "Attached"} by ${how.actorName ?? "someone"} · ${fullTime(how.at)}`
                      : "Added automatically: the client wrote again while the ticket was open"}
                  </div>
                )}
              </ChatMessageLink>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/**
 * A chat message that opens the inbox on its group, scrolled to it
 * (`/whatsapp?chat=&msg=`). Without a chat or message id it is a plain box.
 */
function ChatMessageLink({
  chatId,
  messageId,
  className,
  children,
}: {
  chatId: string | null;
  messageId: string | null;
  className: string;
  children: React.ReactNode;
}) {
  if (!chatId || !messageId) return <div className={className}>{children}</div>;
  return (
    <Link
      href={chatMessageHref(chatId, messageId)}
      title="Open in chat"
      className={clsx(
        className,
        "group hover:border-text-accent focus-visible:border-text-accent outline-none transition-colors"
      )}
    >
      {children}
      <span className="mt-1.5 inline-flex items-center gap-1 text-xs text-text-tertiary group-hover:text-text-accent">
        Open in chat <ArrowUpRight size={12} aria-hidden />
      </span>
    </Link>
  );
}

// Media rows carry a "[image]"-style preview as their text; with the picture shown it adds nothing.
const MEDIA_PLACEHOLDER = /^\[(image|sticker|photo)\]$/i;
/** A message's picture (images and stickers, through the inbox's media route) and its text or caption. */
function MessageBody({ chatId, message, text }: { chatId: string | null; message: TicketMessage | null; text: string | null }) {
  const [failed, setFailed] = useState(false);
  const isImage = message?.type === "image" || message?.type === "sticker";
  const showImage = !!chatId && !!message && isImage && !failed;
  const body = (text ?? "").trim();
  const showText = body && !(showImage && MEDIA_PLACEHOLDER.test(body));
  return (
    <>
      {showImage && (
        // eslint-disable-next-line @next/next/no-img-element -- auth-gated media route, not a static asset
        <img
          src={lazyMediaUrl("", chatId, message.id)}
          alt={body && !MEDIA_PLACEHOLDER.test(body) ? body : "Client's image"}
          loading="lazy"
          onError={() => setFailed(true)}
          className="mb-1 max-h-64 w-auto max-w-full rounded-md border border-border-subtle bg-bg-elevated object-contain"
        />
      )}
      {showText ? (
        <p className="text-sm text-text-primary whitespace-pre-wrap break-words">{prettifyMediaMarker(body)}</p>
      ) : (
        !showImage && <p className="text-sm italic text-text-tertiary">(media)</p>
      )}
    </>
  );
}

/**
 * Priority as one row of toggle buttons (Urgent · High · Normal · Low): every
 * choice is visible and one click away. The pressed one wears its priority
 * colour, the same tones as PriorityPill. Clicking the current one does nothing.
 */
function PriorityPicker({
  value,
  disabled,
  onChange,
}: {
  value: TicketPriority;
  disabled: boolean;
  onChange: (p: TicketPriority) => void;
}) {
  return (
    <div
      role="group"
      aria-labelledby="ticket-priority-label"
      className="grid grid-cols-4 gap-1 p-1 rounded-lg bg-bg-base border border-border-subtle"
    >
      {PRIORITIES.map((p) => {
        const active = p === value;
        return (
          <button
            key={p}
            type="button"
            aria-pressed={active}
            disabled={disabled}
            onClick={() => {
              if (!active) onChange(p);
            }}
            className={clsx(
              "min-w-0 inline-flex items-center justify-center gap-1.5 rounded-md border px-1.5 py-1 text-[13px] font-semibold transition-colors outline-none focus-visible:ring-2 focus-visible:ring-[var(--text-accent)] disabled:cursor-not-allowed",
              active
                ? TONE[PRIORITY_TONE[p]]
                : "border-transparent text-text-tertiary hover:text-text-primary hover:bg-bg-elevated disabled:hover:bg-transparent disabled:hover:text-text-tertiary",
              disabled && !active && "opacity-60"
            )}
          >
            <span className="w-1.5 h-1.5 shrink-0 rounded-full bg-current" aria-hidden />
            <span className="truncate">{PRIORITY_LABEL[p]}</span>
          </button>
        );
      })}
    </div>
  );
}
