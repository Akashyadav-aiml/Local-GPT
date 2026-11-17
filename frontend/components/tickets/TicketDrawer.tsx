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
  ChevronDown,
  CircleDot,
  Flag,
  FolderOpen,
  Link2,
  MessageSquareReply,
  RotateCcw,
  StickyNote,
  Ticket as TicketIcon,
  UserRound,
  X,
} from "lucide-react";
import { toast } from "sonner";

import { useAuth } from "@/components/AuthGate";
import { useSelfDigits } from "@/lib/company-session";
import { prettifyMediaMarker, renderMentionedText } from "@/lib/sender";
import { useSocketEvent } from "@/lib/realtime";
import { useConfirm, type ConfirmOptions } from "@/components/ConfirmDialog";
import { TagPill } from "@/components/ticketing/TagPill";
import MentionRenderer from "@/components/mentions/MentionRenderer";
import { TicketNoteForm } from "@/components/tickets/TicketNoteForm";
import { AssigneePicker } from "@/components/tickets/AssigneePicker";
import {
  HOVER_WASH,
  PRIORITY_TONE,
  Pill,
  PriorityPill,
  STATUS_TONE,
  StatusPill,
  SELECTED_WASH,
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
  RETIRED_STATUS_LABEL,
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
const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-text-accent/60";
const BTN =
  "inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm border border-border-subtle text-text-secondary hover:text-text-primary disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer transition-colors " +
  HOVER_WASH +
  " " +
  FOCUS;
const BTN_PRIMARY =
  "inline-flex items-center gap-1.5 bg-text-accent hover:opacity-90 text-bg-base font-semibold px-3 py-2 rounded-lg text-sm disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer transition-opacity " +
  FOCUS;
// Quiet de-escalation action ("Not a ticket") — present but not competing with the primary CTA.
const BTN_SUBTLE =
  "inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm text-text-tertiary hover:text-text-secondary disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer transition-colors " +
  HOVER_WASH +
  " " +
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
  assignee_changed: UserRound,
};

/** A from/to value as a label: status / priority codes, close reasons, category or assignee names. */
function valueLabel(type: TicketEventType, v: string | null): string {
  if (v == null || v === "") return type === "category_changed" ? "No category" : type === "assignee_changed" ? "Unassigned" : "—";
  if (type === "priority_changed") return PRIORITY_LABEL[v as TicketPriority] ?? v;
  if (type === "category_changed" || type === "assignee_changed") return v;
  // sla_breached stores the deadline (epoch ms) it passed.
  if (type === "sla_breached") return Number.isFinite(Number(v)) ? `Deadline ${fullTime(Number(v))}` : v;
  return STATUS_LABEL[v as TicketStatus] ?? RETIRED_STATUS_LABEL[v] ?? CLOSE_REASON_LABEL[v as TicketCloseReason] ?? v;
}

/** The event's `note` as words: the backend stores codes for system notes. */
function noteLabel(e: TicketEvent): string | null {
  if (!e.note) return null;
  if (e.type === "opened") return e.note === "chat" ? "From a “checking” reply" : e.note === "manual" ? "Opened by hand" : e.note;
  if (e.type === "closed") return e.note === "done" ? null : CLOSE_REASON_LABEL[e.note as TicketCloseReason] ?? e.note;
  if (e.type === "done_ignored") return null; // the title already says why
  if (e.type === "message_linked") return null; // "internal" is in the title
  if (e.type === "status_changed" && e.note === "status_retired") return "Waiting on finance was removed";
  return e.note;
}

function eventTitle(e: TicketEvent): string {
  const who = e.actorName ?? (e.actorId == null ? "System" : "Someone");
  if (e.type === "done_ignored") return `${who} replied done — ignored (not the owner)`;
  // A person's link is Attach to ticket. A system link (no actor) is history:
  // the follow-up linker that added the client's later messages was removed on 2026-11-10.
  if (e.type === "message_linked") {
    if (e.note === "internal") return "Team chat message tagged";
    return e.actorId != null ? "Message attached" : "Client wrote again (message added)";
  }
  return EVENT_LABEL[e.type];
}

// "message": the client's message(s), old tickets' team replies, team-chat
// messages and details; the panel opens on it, so the tabs sit right under
// the facts. The Chat tab was removed on 2026-11-10: it repeated these.
type Tab = "message" | "notes" | "activity";

/** One ticket in a right-side panel: details, edits, status buttons, its messages, notes and activity. */
export function TicketDrawer({
  id,
  initialTab = "message",
  canWrite,
  onClose,
  onChanged,
}: {
  id: number;
  /** The tab it opens on: "notes" when a tag alert brought you here. */
  initialTab?: Tab;
  canWrite: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [data, setData] = useState<TicketDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<Tab>(initialTab);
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
  // Someone else changed this ticket (closed it, attached a message, an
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
    // One toast per ticket: each change replaces the last one in place
    // instead of stacking ("Priority: High", "Priority: Normal", …).
    const toastId = `ticket-${id}`;
    try {
      setData(await action());
      toast.success(done, { id: toastId });
      announceTicketsChanged();
      onChanged();
      return true;
    } catch (e) {
      toast.error(apiFailure(e, failed).message, { id: toastId });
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

  const addNote = (body: string, mentions: { userId: number }[]) =>
    run(() => addTicketNote(id, body, mentions), "Note added", "Couldn't add the note.");

  const t = data?.ticket;
  const isDone = t?.status === "done";
  const waiting = t?.status === "waiting_client";
  // Any writer may close a ticket when it's done; the opener, whoever closed it,
  // or an admin may reopen it (same rule as the backend's assertCanReopen).
  const mayReopen = Boolean(
    user && t && (user.role === "admin" || t.openedBy?.id === user.id || t.closedBy?.id === user.id)
  );
  const canClose = canWrite;
  const canReopen = canWrite && mayReopen;

  const addedClient = data?.messages.filter((m) => m.role === "client" && m.id !== t?.sourceMessageId) ?? [];
  // Staff replies in the client's group: only old tickets from the retired "checking" reply engine have them.
  const replies = data?.messages.filter((m) => m.role === "reply") ?? [];
  const teamMessages = data?.messages.filter((m) => m.role === "internal") ?? [];
  const tabs: { key: Tab; label: string; count?: number }[] = [
    { key: "message", label: "Message" },
    { key: "notes", label: "Notes", count: data?.notes.length },
    { key: "activity", label: "Activity" },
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
              className={clsx("ml-auto p-1.5 rounded-md text-text-tertiary hover:text-text-primary transition-colors", HOVER_WASH)}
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
              <section className="px-4 sm:px-5 py-4 border-b border-border-subtle grid grid-cols-1 gap-3">
                <div>
                  <div id="ticket-status-label" className={clsx(LABEL, "mb-1.5")}>
                    Status
                  </div>
                  <StatusPicker
                    value={t.status}
                    disabled={!canWrite || busy || isDone}
                    onChange={(s) => void patch({ status: s }, `Status: ${STATUS_LABEL[s]}`)}
                  />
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
                  <Fact label="Assigned to">
                    <AssigneePicker
                      assignee={t.assignee}
                      canAssign={canWrite && !isDone && !busy}
                      onAssign={(userId) =>
                        patch(
                          { assigneeUserId: userId },
                          userId == null ? "Unassigned" : "Assigned",
                          "Couldn't assign the ticket."
                        )
                      }
                    />
                  </Fact>
                  <Fact label="Opened at">{fullTime(t.openedAt)}</Fact>
                  {t.source === "chat" && t.replyMs != null && (
                    <Fact label={"Time to reply \u201cchecking\u201d"}>{fmtDuration(t.replyMs)}</Fact>
                  )}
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
              </section>

              {/* Tabs */}
              <div className="px-4 sm:px-5 pt-4">
                <div
                  role="tablist"
                  aria-label="Ticket history"
                  className="flex w-full max-w-full overflow-x-auto p-1 rounded-lg bg-bg-base border border-border-subtle"
                >
                  {tabs.map((x) => (
                    <button
                      key={x.key}
                      type="button"
                      role="tab"
                      aria-selected={tab === x.key}
                      onClick={() => setTab(x.key)}
                      className={clsx(
                        "flex-1 min-w-0 px-3 py-1.5 rounded-md text-sm font-medium transition-colors inline-flex items-center justify-center gap-1.5 whitespace-nowrap",
                        FOCUS,
                        tab === x.key
                          ? clsx(SELECTED_WASH, "text-text-primary")
                          : clsx("text-text-tertiary hover:text-text-primary", HOVER_WASH)
                      )}
                    >
                      {x.label}
                      {x.count != null && x.count > 0 && (
                        <span className="text-xs tabular-nums text-text-tertiary">{x.count}</span>
                      )}
                    </button>
                  ))}
                </div>
              </div>

              <section className="px-4 sm:px-5 py-4" role="tabpanel">
                {tab === "message" && (
                  <div className="space-y-4">
                    {(t.sourceText || t.sourceSenderName) && (
                      <div>
                        <div className={clsx(LABEL, "mb-1.5")}>
                          {addedClient.length > 0 ? "Client's first message" : "Client's message"}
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
                      messages={addedClient}
                      events={data.events}
                      render={(text, mentions) => renderMentionedText(text, mentions, selfDigits)}
                      ticketChatId={t.chatId}
                    />
                    {replies.length > 0 && (
                      <div>
                        <div className={clsx(LABEL, "mb-1.5")}>
                          Team replies <span className="normal-case font-normal">({replies.length})</span>
                        </div>
                        <ol className="space-y-2">
                          {replies.map((m) => (
                            <li key={m.id}>
                              <ChatMessageLink
                                chatId={m.chatId}
                                messageId={m.id}
                                className="block rounded-lg px-3 py-2 border bg-[color-mix(in_srgb,var(--text-accent)_10%,var(--bg-surface))] border-[color-mix(in_srgb,var(--text-accent)_30%,transparent)]"
                              >
                                <div className="flex items-center gap-2 text-xs text-text-tertiary mb-0.5">
                                  <span className="font-medium text-text-secondary truncate">{m.senderName ?? "Team"}</span>
                                  <span className="shrink-0">{fullTime(m.ts)}</span>
                                </div>
                                <MessageBody chatId={m.chatId} message={m} text={renderMentionedText(m.text, m.mentions, selfDigits)} />
                              </ChatMessageLink>
                            </li>
                          ))}
                        </ol>
                      </div>
                    )}
                    <AddedMessages
                      team
                      messages={teamMessages}
                      events={data.events}
                      ticketChatId={t.chatId}
                      render={(text, mentions) => renderMentionedText(text, mentions, selfDigits)}
                    />
                    {t.description && (
                      <div>
                        <div className={clsx(LABEL, "mb-1.5")}>Details</div>
                        <p className="text-sm text-text-primary whitespace-pre-wrap break-words">{t.description}</p>
                      </div>
                    )}
                    {!t.sourceText && !t.sourceSenderName && addedClient.length === 0 && replies.length === 0 && teamMessages.length === 0 && !t.description && (
                      <p className="text-sm text-text-tertiary">No client message on this ticket.</p>
                    )}
                  </div>
                )}
                {tab === "activity" && <Activity events={data.events} />}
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
                            <p className="text-sm text-text-primary whitespace-pre-wrap break-words">
                              <MentionRenderer body={n.body} mentions={n.mentions} />
                            </p>
                          </li>
                        ))}
                      </ul>
                    )}
                    {canWrite && <TicketNoteForm max={NOTE_MAX} busy={busy} buttonClassName={BTN_PRIMARY} onSubmit={addNote} />}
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

// How each event reads on the timeline: who did it (bold) and what, in plain
// words. `who: null` = a sentence with no actor (the SLA, legacy entries).
function eventSentence(e: TicketEvent): { who: string | null; text: string } {
  const who = e.actorName ?? (e.actorId == null ? "System" : "Someone");
  switch (e.type) {
    case "opened":
      return { who, text: "opened the ticket" };
    case "status_changed":
      return { who, text: "changed the status" };
    case "priority_changed":
      return { who, text: "changed the priority" };
    case "category_changed":
      return { who, text: "changed the category" };
    case "assignee_changed":
      return {
        who,
        text: e.toValue == null ? "unassigned the ticket" : e.fromValue == null ? "assigned the ticket" : "reassigned the ticket",
      };
    case "note_added":
      return { who, text: "added a note" };
    case "closed":
      return { who, text: e.note === "not_a_ticket" ? "marked it Not a ticket" : "closed the ticket" };
    case "reopened":
      return { who, text: "reopened the ticket" };
    case "sla_breached":
      return { who: null, text: "The SLA deadline passed" };
    default:
      return { who: null, text: eventTitle(e) };
  }
}

// Icon chip colour per kind of event, from the shared tones.
const EVENT_TONE: Record<TicketEventType, keyof typeof TONE> = {
  opened: "success",
  status_changed: "accent",
  priority_changed: "secondary",
  category_changed: "secondary",
  note_added: "secondary",
  closed: "success",
  reopened: "accent",
  sla_breached: "danger",
  done_ignored: "danger",
  message_linked: "tertiary",
  message_moved: "tertiary",
  assignee_changed: "accent",
};

// Kinds whose rapid repeats fold into one row ("changed the priority 8 times").
const FOLDABLE: Partial<Record<TicketEventType, true>> = {
  status_changed: true,
  priority_changed: true,
  category_changed: true,
  assignee_changed: true,
};
const FOLD_WINDOW_MS = 10 * 60_000;

/** A value as a coloured pill: priority / status in their own tones, anything else neutral. */
function ValueChip({ type, value }: { type: TicketEventType; value: string | null }) {
  const tone: keyof typeof TONE =
    type === "priority_changed" && value && value in PRIORITY_TONE
      ? PRIORITY_TONE[value as TicketPriority]
      : type === "status_changed" && value && value in STATUS_TONE
        ? STATUS_TONE[value as TicketStatus]
        : "tertiary";
  return <Pill tone={tone}>{valueLabel(type, value)}</Pill>;
}

function FromTo({ type, from, to }: { type: TicketEventType; from: string | null; to: string | null }) {
  return (
    <div className="mt-1.5 flex items-center gap-1.5 flex-wrap">
      {from != null && <ValueChip type={type} value={from} />}
      {from != null && <ArrowRight size={13} className="text-text-tertiary shrink-0" aria-hidden />}
      <ValueChip type={type} value={to} />
    </div>
  );
}

function dayLabel(at: number, now: number): string {
  const d = new Date(at);
  const today = new Date(now);
  const key = (x: Date) => `${x.getFullYear()}-${x.getMonth()}-${x.getDate()}`;
  if (key(d) === key(today)) return "Today";
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (key(d) === key(yesterday)) return "Yesterday";
  return d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" });
}

function clockTime(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

/**
 * The ticket's history as a timeline: grouped by day (newest first), one
 * plain-English line per change ("admin changed the priority"), values as
 * coloured pills, and a burst of the same change by the same person within
 * 10 minutes folded into one row showing where it started and ended, with
 * the steps one click away.
 */
function Activity({ events }: { events: TicketEvent[] }) {
  const [openGroups, setOpenGroups] = useState<Set<number>>(new Set());
  if (events.length === 0) return <p className="text-sm text-text-tertiary">No activity yet.</p>;

  // Events arrive newest first. Fold consecutive same-kind changes by one
  // person; a group is [newest … oldest].
  const groups: TicketEvent[][] = [];
  for (const e of events) {
    const last = groups[groups.length - 1];
    const head = last?.[last.length - 1];
    if (
      head &&
      FOLDABLE[e.type] &&
      e.type === head.type &&
      e.actorId === head.actorId &&
      Math.abs(head.at - e.at) <= FOLD_WINDOW_MS
    ) {
      last.push(e);
    } else {
      groups.push([e]);
    }
  }
  const now = Date.now();
  const days: { label: string; groups: TicketEvent[][] }[] = [];
  for (const g of groups) {
    const label = dayLabel(g[0].at, now);
    const day = days[days.length - 1];
    if (day?.label === label) day.groups.push(g);
    else days.push({ label, groups: [g] });
  }

  return (
    <div className="space-y-5">
      {days.map((day) => (
        <section key={day.label}>
          <h4 className={clsx(LABEL, "mb-2.5")}>{day.label}</h4>
          <ol>
            {day.groups.map((g, idx) => {
              const e = g[0];
              const oldest = g[g.length - 1];
              const folded = g.length > 1;
              const open = openGroups.has(e.id);
              const Icon = EVENT_ICON[e.type] ?? CircleDot;
              const { who, text } = eventSentence(e);
              const changesValue = !!FOLDABLE[e.type];
              const note = e.type === "status_changed" || e.type === "note_added" ? null : noteLabel(e);
              return (
                <li key={e.id} className="relative flex gap-3 pb-4 last:pb-0">
                  {idx < day.groups.length - 1 && (
                    <span className="absolute left-[13px] top-8 bottom-0 w-px bg-border-subtle" aria-hidden />
                  )}
                  <span
                    className={clsx(
                      "relative w-7 h-7 shrink-0 rounded-full border flex items-center justify-center",
                      TONE[EVENT_TONE[e.type] ?? "tertiary"]
                    )}
                    aria-hidden
                  >
                    <Icon size={14} />
                  </span>
                  <div className="min-w-0 flex-1 pt-0.5">
                    <div className="flex items-baseline justify-between gap-3">
                      <p className="text-sm text-text-secondary leading-snug">
                        {who && <span className="font-semibold text-text-primary">{who} </span>}
                        {text}
                        {folded && <span className="text-text-tertiary"> · {g.length} times</span>}
                      </p>
                      <time
                        className="shrink-0 text-xs text-text-tertiary tabular-nums"
                        dateTime={new Date(e.at).toISOString()}
                        title={fullTime(e.at)}
                      >
                        {clockTime(e.at)}
                      </time>
                    </div>

                    {changesValue &&
                      (folded && oldest.fromValue === e.toValue ? (
                        // Several changes that came back to the start: "Low → Low" reads as a
                        // mistake, so say it plainly.
                        <div className="mt-1.5 flex items-center gap-1.5 flex-wrap text-xs text-text-tertiary">
                          <ValueChip type={e.type} value={e.toValue} />
                          <span>ended where it started</span>
                        </div>
                      ) : (
                        <FromTo type={e.type} from={oldest.fromValue} to={e.toValue} />
                      ))}
                    {e.type === "status_changed" && e.note === "status_retired" && (
                      <p className="mt-1 text-xs text-text-tertiary">Waiting on finance was removed</p>
                    )}
                    {e.type === "sla_breached" && (
                      <p className="mt-1 text-xs text-text-tertiary">{valueLabel(e.type, e.toValue).replace("Deadline", "Deadline was")}</p>
                    )}
                    {e.type === "note_added" && e.note && (
                      <p className="mt-1.5 rounded-lg bg-bg-base border border-border-subtle px-3 py-2 text-sm text-text-primary whitespace-pre-wrap break-words">
                        {e.note}
                      </p>
                    )}
                    {note && <p className="mt-1 text-xs text-text-tertiary whitespace-pre-wrap break-words">{note}</p>}
                    {e.messageId && e.type !== "message_linked" && e.type !== "message_moved" && (
                      <p className="mt-1 text-xs text-text-tertiary inline-flex items-center gap-1">
                        <MessageSquareReply size={11} aria-hidden /> From a chat reply
                      </p>
                    )}

                    {folded && (
                      <>
                        <button
                          type="button"
                          onClick={() =>
                            setOpenGroups((cur) => {
                              const next = new Set(cur);
                              if (next.has(e.id)) next.delete(e.id);
                              else next.add(e.id);
                              return next;
                            })
                          }
                          aria-expanded={open}
                          className={clsx(
                            "mt-1.5 -ml-1.5 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-text-tertiary hover:text-text-primary transition-colors",
                            HOVER_WASH,
                            FOCUS
                          )}
                        >
                          <ChevronDown size={13} className={clsx("transition-transform", open && "rotate-180")} aria-hidden />
                          {open ? "Hide steps" : `Show all ${g.length} steps`}
                        </button>
                        {open && (
                          <ol className="mt-1.5 space-y-1 border-l border-border-subtle pl-3">
                            {g.map((s) => (
                              <li key={s.id} className="flex items-center justify-between gap-3 text-xs">
                                <span className="inline-flex items-center gap-1.5 flex-wrap">
                                  <ValueChip type={s.type} value={s.fromValue} />
                                  <ArrowRight size={11} className="text-text-tertiary" aria-hidden />
                                  <ValueChip type={s.type} value={s.toValue} />
                                </span>
                                <span className="shrink-0 tabular-nums text-text-tertiary" title={fullTime(s.at)}>
                                  {new Date(s.at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" })}
                                </span>
                              </li>
                            ))}
                          </ol>
                        )}
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        </section>
      ))}
    </div>
  );
}

/**
 * Messages put on the ticket besides its first one, oldest first: who wrote
 * each and when, its text, and how it got here. Default: the client's own
 * ("Attached by Akash" from Attach to ticket, or "Added automatically" on
 * links the retired follow-up linker made before 2026-11-10). `team`: messages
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
    <div>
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
 * Status as toggle buttons, like the priority row: Open · Waiting on client.
 * Done is set only by Close ticket / Not a ticket, so it appears (pressed and
 * locked) only on a closed ticket. Clicking the current one does nothing.
 */
function StatusPicker({
  value,
  disabled,
  onChange,
}: {
  value: TicketStatus;
  disabled: boolean;
  onChange: (s: TicketStatus) => void;
}) {
  const options: TicketStatus[] = value === "done" ? ["open", "waiting_client", "done"] : ["open", "waiting_client"];
  return (
    <div
      role="group"
      aria-labelledby="ticket-status-label"
      className={clsx(
        "grid gap-1 p-1 rounded-lg bg-bg-base border border-border-subtle",
        options.length === 3 ? "grid-cols-3" : "grid-cols-2"
      )}
    >
      {options.map((s) => {
        const active = s === value;
        return (
          <button
            key={s}
            type="button"
            aria-pressed={active}
            disabled={disabled}
            onClick={() => {
              if (!active) onChange(s);
            }}
            className={clsx(
              "min-w-0 inline-flex items-center justify-center gap-1.5 rounded-md border px-1.5 py-1 text-[13px] font-semibold transition-colors outline-none focus-visible:ring-2 focus-visible:ring-[var(--text-accent)] disabled:cursor-not-allowed",
              active
                ? TONE[STATUS_TONE[s]]
                : clsx(
                    "border-transparent text-text-tertiary hover:text-text-primary disabled:hover:bg-transparent disabled:hover:text-text-tertiary",
                    HOVER_WASH
                  ),
              disabled && !active && "opacity-60"
            )}
          >
            <span className="w-1.5 h-1.5 shrink-0 rounded-full bg-current" aria-hidden />
            <span className="truncate">{STATUS_LABEL[s]}</span>
          </button>
        );
      })}
    </div>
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
                : clsx(
                    "border-transparent text-text-tertiary hover:text-text-primary disabled:hover:bg-transparent disabled:hover:text-text-tertiary",
                    HOVER_WASH
                  ),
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
