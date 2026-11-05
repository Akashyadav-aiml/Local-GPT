"use client";

import { useEffect, useState } from "react";
import clsx from "clsx";
import { X } from "lucide-react";
import { toast } from "sonner";

import { TagPill } from "@/components/ticketing/TagPill";
import { ago } from "@/components/tickets/TicketBits";
import { useSelfDigits } from "@/lib/company-session";
import { apiFailure } from "@/lib/employees";
import { prettifyMediaMarker, renderMentionedText } from "@/lib/sender";
import {
  CHANNELS,
  CHANNEL_LABEL,
  PRIORITIES,
  PRIORITY_LABEL,
  announceTicketsChanged,
  createTicket,
  listPickerGroups,
  listPickerMessages,
  type PickerGroup,
  type PickerMessage,
  type TicketChannel,
  type TicketPriority,
} from "@/lib/ticketing";

const LABEL = "block text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-1.5";
const INPUT =
  "w-full text-sm rounded-md bg-bg-base border text-text-primary px-3 py-2 outline-none focus:border-text-accent placeholder:text-text-disabled disabled:opacity-60";
const ERR = "mt-1 text-xs text-[color-mix(in_srgb,var(--status-offline)_80%,var(--text-primary))]";

const FIELDS = [
  "clientName",
  "mt5Login",
  "channel",
  "chatId",
  "messageId",
  "subject",
  "description",
  "priority",
] as const;
type Field = (typeof FIELDS)[number];

/**
 * Open a ticket by hand (a phone call, an email, a tagged group or an internal
 * request). The ticket is yours. Sends nothing to WhatsApp.
 */
export function NewTicketDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (id: number) => void }) {
  const [clientName, setClientName] = useState("");
  const [mt5Login, setMt5Login] = useState("");
  const [channel, setChannel] = useState<TicketChannel>("phone");
  const [chatId, setChatId] = useState("");
  const [messageId, setMessageId] = useState("");
  const [subject, setSubject] = useState("");
  const [description, setDescription] = useState("");
  const [priority, setPriority] = useState<TicketPriority>("normal");

  const [groups, setGroups] = useState<PickerGroup[] | null>(null);
  const [messages, setMessages] = useState<PickerMessage[] | null>(null);
  const [fieldError, setFieldError] = useState<{ field: Field; message: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // WhatsApp "@<digits>" tags read "@Name" (or "@You"), as in the chat.
  const selfDigits = useSelfDigits();

  const tagged = channel === "tagged_group";

  useEffect(() => {
    if (!tagged || groups) return;
    listPickerGroups()
      .then(setGroups)
      .catch((e) => setError(apiFailure(e, "Couldn't load the groups.").message));
  }, [tagged, groups]);

  useEffect(() => {
    setMessages(null);
    setMessageId("");
    if (!chatId) return;
    let live = true;
    listPickerMessages(chatId)
      .then((m) => live && setMessages(m))
      .catch((e) => live && setError(apiFailure(e, "Couldn't load the messages.").message));
    return () => {
      live = false;
    };
  }, [chatId]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape" && !e.defaultPrevented) onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  function pickGroup(id: string) {
    setChatId(id);
    const g = groups?.find((x) => x.chatId === id);
    if (g && !clientName.trim()) setClientName(g.tag.name);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setFieldError(null);
    if (!subject.trim()) return setFieldError({ field: "subject", message: "Enter a subject." });
    if (tagged && !chatId) return setFieldError({ field: "chatId", message: "Choose the group." });
    setBusy(true);
    try {
      const out = await createTicket({
        channel,
        subject: subject.trim(),
        clientName: clientName.trim() || undefined,
        mt5Login: mt5Login || undefined,
        chatId: tagged ? chatId : undefined,
        messageId: tagged && messageId ? messageId : undefined,
        description: description.trim() || undefined,
        priority,
      });
      toast.success(`${out.ticket.key} opened`);
      announceTicketsChanged();
      onCreated(out.ticket.id);
    } catch (err) {
      const f = apiFailure(err, "Couldn't open the ticket.");
      // Fields the form doesn't show (or a missing one) fall back to the general error line.
      const field = FIELDS.find((x) => x === f.field);
      if (field && (field !== "chatId" || tagged) && (field !== "messageId" || chatId)) setFieldError({ field, message: f.message });
      else setError(f.message);
      setBusy(false);
    }
  }

  const errFor = (field: Field) =>
    fieldError?.field === field ? (
      <p id={`new-ticket-${field}-error`} className={ERR}>
        {fieldError.message}
      </p>
    ) : null;
  const borderFor = (field: Field) =>
    fieldError?.field === field
      ? "border-[color-mix(in_srgb,var(--status-offline)_60%,transparent)]"
      : "border-border-subtle";
  const group = groups?.find((g) => g.chatId === chatId) ?? null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4 bg-[var(--scrim)]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="new-ticket-title"
      onClick={onClose}
    >
      <form
        onSubmit={submit}
        noValidate
        className="w-full sm:max-w-xl max-h-[92vh] flex flex-col bg-bg-surface border border-border-subtle rounded-t-xl sm:rounded-xl shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 px-5 pt-5 pb-3 border-b border-border-subtle">
          <div>
            <h2 id="new-ticket-title" className="text-lg font-semibold text-text-primary">
              New ticket
            </h2>
            <p className="text-sm text-text-tertiary mt-0.5">The ticket is yours. Nothing is sent to the client.</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 -mr-1.5 rounded-md text-text-tertiary hover:text-text-primary hover:bg-bg-elevated transition-colors"
            aria-label="Close"
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-4">
          <div>
            <label htmlFor="new-ticket-channel" className={LABEL}>
              Source channel
            </label>
            <select
              id="new-ticket-channel"
              value={channel}
              onChange={(e) => {
                setChannel(e.target.value as TicketChannel);
                setChatId("");
              }}
              className={clsx(INPUT, borderFor("channel"))}
            >
              {CHANNELS.map((c) => (
                <option key={c} value={c}>
                  {CHANNEL_LABEL[c]}
                </option>
              ))}
            </select>
            {errFor("channel")}
          </div>

          {tagged && (
            <div>
              <label htmlFor="new-ticket-group" className={LABEL}>
                Group
              </label>
              <select
                id="new-ticket-group"
                value={chatId}
                onChange={(e) => pickGroup(e.target.value)}
                disabled={!groups || groups.length === 0}
                className={clsx(INPUT, borderFor("chatId"))}
              >
                <option value="">
                  {!groups ? "Loading…" : groups.length === 0 ? "No group is in a Group tag yet" : "Choose a group"}
                </option>
                {groups?.map((g) => (
                  <option key={g.chatId} value={g.chatId}>
                    {g.name} · {g.tag.name}
                  </option>
                ))}
              </select>
              {group && (
                <div className="mt-2">
                  <TagPill tag={group.tag} />
                </div>
              )}
              {errFor("chatId")}
            </div>
          )}

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="new-ticket-client" className={LABEL}>
                Client name
              </label>
              <input
                id="new-ticket-client"
                value={clientName}
                onChange={(e) => setClientName(e.target.value.slice(0, 120))}
                maxLength={120}
                className={clsx(INPUT, borderFor("clientName"))}
              />
              {errFor("clientName")}
            </div>
            <div>
              <label htmlFor="new-ticket-mt5" className={LABEL}>
                MT5 login <span className="normal-case font-normal">(optional)</span>
              </label>
              <input
                id="new-ticket-mt5"
                value={mt5Login}
                onChange={(e) => setMt5Login(e.target.value.replace(/\D/g, "").slice(0, 20))}
                inputMode="numeric"
                autoComplete="off"
                className={clsx(INPUT, "tabular-nums", borderFor("mt5Login"))}
              />
              {errFor("mt5Login")}
            </div>
          </div>

          {tagged && chatId && (
            <div>
              <div className={LABEL}>
                Chat message <span className="normal-case font-normal">(optional)</span>
              </div>
              {!messages ? (
                <div className="h-20 rounded-lg bg-bg-elevated animate-pulse" aria-hidden />
              ) : messages.length === 0 ? (
                <p className="text-sm text-text-tertiary">No client messages in this group yet.</p>
              ) : (
                <ul role="radiogroup" aria-label="Client message" className="space-y-1.5 max-h-56 overflow-y-auto">
                  {messages.map((m) => {
                    const picked = messageId === m.id;
                    return (
                      <li key={m.id}>
                        <button
                          type="button"
                          role="radio"
                          aria-checked={picked}
                          disabled={m.hasTicket}
                          onClick={() => setMessageId(picked ? "" : m.id)}
                          className={clsx(
                            "w-full text-left rounded-lg border px-3 py-2 transition-colors disabled:opacity-50",
                            picked
                              ? "border-text-accent bg-[color-mix(in_srgb,var(--text-accent)_10%,transparent)]"
                              : "border-border-subtle bg-bg-base hover:bg-bg-elevated"
                          )}
                        >
                          <div className="flex items-center gap-2 text-xs text-text-tertiary">
                            <span className="font-medium text-text-secondary truncate">{m.senderName ?? "Client"}</span>
                            <span className="ml-auto shrink-0">{m.hasTicket ? "Already has a ticket" : ago(m.ts)}</span>
                          </div>
                          <p className="text-sm text-text-primary line-clamp-2 break-words">
                            {prettifyMediaMarker(renderMentionedText(m.text, m.mentions, selfDigits)) || (
                              <span className="italic text-text-tertiary">(media)</span>
                            )}
                          </p>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
              {errFor("messageId")}
            </div>
          )}

          <div>
            <label htmlFor="new-ticket-subject" className={LABEL}>
              Subject
            </label>
            <input
              id="new-ticket-subject"
              value={subject}
              onChange={(e) => setSubject(e.target.value.slice(0, 200))}
              maxLength={200}
              required
              aria-invalid={fieldError?.field === "subject"}
              aria-describedby={fieldError?.field === "subject" ? "new-ticket-subject-error" : undefined}
              className={clsx(INPUT, borderFor("subject"))}
            />
            {errFor("subject")}
          </div>

          <div>
            <label htmlFor="new-ticket-details" className={LABEL}>
              Details
            </label>
            <textarea
              id="new-ticket-details"
              value={description}
              onChange={(e) => setDescription(e.target.value.slice(0, 4000))}
              maxLength={4000}
              rows={4}
              className={clsx(INPUT, "resize-y", borderFor("description"))}
            />
            {errFor("description")}
          </div>

          <div>
            <label htmlFor="new-ticket-priority" className={LABEL}>
              Priority
            </label>
            <select
              id="new-ticket-priority"
              value={priority}
              onChange={(e) => setPriority(e.target.value as TicketPriority)}
              className={clsx(INPUT, borderFor("priority"))}
            >
              {PRIORITIES.map((p) => (
                <option key={p} value={p}>
                  {PRIORITY_LABEL[p]}
                </option>
              ))}
            </select>
            {errFor("priority")}
          </div>

          {error && (
            <div role="alert" className={ERR}>
              {error}
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 px-5 py-4 border-t border-border-subtle">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-2 rounded-lg text-sm border border-border-subtle text-text-secondary hover:bg-bg-elevated hover:text-text-primary"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy}
            className="px-3 py-2 rounded-lg text-sm bg-text-accent hover:opacity-90 text-bg-base font-semibold disabled:opacity-50"
          >
            Open ticket
          </button>
        </div>
      </form>
    </div>
  );
}
