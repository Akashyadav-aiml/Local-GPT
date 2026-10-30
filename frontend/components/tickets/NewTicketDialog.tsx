"use client";

import { useEffect, useState } from "react";
import clsx from "clsx";
import { X } from "lucide-react";
import { toast } from "sonner";

import { TagPill } from "@/components/ticketing/TagPill";
import { ago } from "@/components/tickets/TicketBits";
import { apiFailure } from "@/lib/employees";
import {
  announceTicketsChanged,
  listPickerGroups,
  listPickerMessages,
  openTicket,
  type PickerGroup,
  type PickerMessage,
} from "@/lib/ticketing";

/**
 * Open a ticket by hand when no "checking" reply opened one: pick a tagged
 * group, then the client's message. Sends nothing to WhatsApp.
 */
export function NewTicketDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (id: number) => void }) {
  const [groups, setGroups] = useState<PickerGroup[] | null>(null);
  const [chatId, setChatId] = useState("");
  const [messages, setMessages] = useState<PickerMessage[] | null>(null);
  const [messageId, setMessageId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    listPickerGroups()
      .then(setGroups)
      .catch((e) => setError(apiFailure(e, "Couldn't load the groups.").message));
  }, []);

  useEffect(() => {
    setMessages(null);
    setMessageId("");
    if (!chatId) return;
    listPickerMessages(chatId)
      .then(setMessages)
      .catch((e) => setError(apiFailure(e, "Couldn't load the messages.").message));
  }, [chatId]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape" && !e.defaultPrevented) onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function submit() {
    if (!chatId || !messageId) return;
    setBusy(true);
    setError(null);
    try {
      const out = await openTicket({ chatId, messageId });
      toast.success(`${out.ticket.key} opened`);
      announceTicketsChanged();
      onCreated(out.ticket.id);
    } catch (e) {
      setError(apiFailure(e, "Couldn't open the ticket.").message);
      setBusy(false);
    }
  }

  const group = groups?.find((g) => g.chatId === chatId) ?? null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[var(--scrim)]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="new-ticket-title"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg max-h-[85vh] flex flex-col bg-bg-surface border border-border-subtle rounded-xl shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 px-5 pt-5">
          <div>
            <h2 id="new-ticket-title" className="text-lg font-semibold text-text-primary">
              New ticket
            </h2>
            <p className="text-sm text-text-tertiary mt-1">Pick the group, then the client&apos;s message. The ticket is yours.</p>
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

        <div className="px-5 pt-4">
          <label htmlFor="new-ticket-group" className="block text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-1.5">
            Group
          </label>
          <select
            id="new-ticket-group"
            value={chatId}
            onChange={(e) => setChatId(e.target.value)}
            disabled={!groups || groups.length === 0}
            className="w-full text-sm rounded-md bg-bg-base border border-border-subtle text-text-primary px-3 py-2 outline-none focus:border-text-accent disabled:opacity-60"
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
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-3">
          {chatId &&
            (!messages ? (
              <div className="h-24 rounded-lg bg-bg-elevated animate-pulse" aria-hidden />
            ) : messages.length === 0 ? (
              <p className="text-sm text-text-tertiary">No client messages in this group yet.</p>
            ) : (
              <ul role="radiogroup" aria-label="Client message" className="space-y-1.5">
                {messages.map((m) => (
                  <li key={m.id}>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={messageId === m.id}
                      disabled={m.hasOpenTicket}
                      onClick={() => setMessageId(m.id)}
                      className={clsx(
                        "w-full text-left rounded-lg border px-3 py-2 transition-colors disabled:opacity-50",
                        messageId === m.id
                          ? "border-text-accent bg-text-accent/10"
                          : "border-border-subtle bg-bg-base hover:bg-bg-elevated"
                      )}
                    >
                      <div className="flex items-center gap-2 text-xs text-text-tertiary">
                        <span className="font-medium text-text-secondary truncate">{m.senderName ?? "Client"}</span>
                        <span className="ml-auto shrink-0">{m.hasOpenTicket ? "Has an open ticket" : ago(m.ts)}</span>
                      </div>
                      <p className="text-sm text-text-primary line-clamp-2 break-words">
                        {m.text || <span className="italic text-text-tertiary">(media)</span>}
                      </p>
                    </button>
                  </li>
                ))}
              </ul>
            ))}
          {error && <div className="mt-3 text-sm text-status-offline">{error}</div>}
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
            type="button"
            onClick={submit}
            disabled={busy || !messageId}
            className="px-3 py-2 rounded-lg text-sm bg-text-accent hover:opacity-90 text-bg-base font-semibold disabled:opacity-50"
          >
            Open ticket
          </button>
        </div>
      </div>
    </div>
  );
}
