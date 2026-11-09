"use client";

import { useEffect, useState } from "react";
import clsx from "clsx";
import { Search, X } from "lucide-react";

import { PriorityPill, StatusPill, ago } from "@/components/tickets/TicketBits";
import { TagPill } from "@/components/ticketing/TagPill";
import { useSelfDigits } from "@/lib/company-session";
import { apiFailure } from "@/lib/employees";
import { prettifyMediaMarker, renderMentionedText } from "@/lib/sender";
import {
  announceTicketsChanged,
  attachMessageToTicket,
  getAttachPicker,
  type AttachPicker,
  type TicketDetail,
} from "@/lib/ticketing";

const LABEL = "block text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-1.5";
const ERR = "text-xs text-[color-mix(in_srgb,var(--status-offline)_80%,var(--text-primary))]";
const SEARCH_DEBOUNCE_MS = 250;

type PickerTicket = AttachPicker["tickets"][number];

/**
 * "Attach to ticket" from a message's ⌄ menu. In a client's group it shows
 * only that client's tickets (the group's Group tag), open or done; a done
 * ticket can be reopened in the same step (by its opener, whoever closed it,
 * or an admin). Another client's tickets are never offered there (the server
 * refuses them too). In a team group (no Group tag) any message, an
 * employee's included, goes on any client's open ticket, picked with the
 * client chips or the search, so the team's discussion of the case sits on
 * it. Sends nothing to WhatsApp.
 */
export function AttachTicketDialog({
  chatId,
  message,
  onClose,
  onAttached,
}: {
  chatId: string;
  /** `mentions`: the chat message's own resolved tags. */
  message: { id: string; text: string; senderName: string | null; mentions?: Parameters<typeof renderMentionedText>[1] };
  onClose: () => void;
  onAttached: (out: TicketDetail, reopened: boolean) => void;
}) {
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [data, setData] = useState<AttachPicker | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<PickerTicket | null>(null);
  const [reopen, setReopen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  // Team groups only: "" / "all" = every client, else a chosen chip.
  const [scope, setScope] = useState<number | "all" | "">("");
  // WhatsApp "@<digits>" tags read "@Name" (or "@You"), as in the chat.
  const selfDigits = useSelfDigits();

  useEffect(() => {
    const t = setTimeout(() => setQuery(q), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [q]);

  useEffect(() => {
    let live = true;
    getAttachPicker(chatId, message.id, query, scope)
      .then((d) => {
        if (!live) return;
        setData(d);
        setLoadError(null);
        // Keep the choice only while it is still listed (and still attachable).
        setSelected((s) => (s ? (d.tickets.find((t) => t.id === s.id && t.id !== d.onTicketId) ?? null) : null));
      })
      .catch((e) => {
        if (live) setLoadError(apiFailure(e, "Couldn't load the client's tickets.").message);
      });
    return () => {
      live = false;
    };
  }, [chatId, message.id, query, scope, reloadKey]);

  // Esc closes the dialog, not the chat behind it: the inbox's window-level Esc
  // handler treats an unclaimed Escape as "go back", so claim it on `document`
  // (which bubbling reaches first), like the chat's other dialogs.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        onClose();
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  function pick(t: PickerTicket) {
    setError(null);
    setSelected(t);
    // The usual reason to attach to a done ticket is that the issue is back.
    setReopen(t.status === "done" && t.canReopen);
  }

  const locked = data?.startedTicketId != null;
  const isDone = selected?.status === "done";
  const willReopen = isDone && reopen;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!selected || locked) return;
    setBusy(true);
    setError(null);
    try {
      const out = await attachMessageToTicket(selected.id, { chatId, messageId: message.id, reopen: willReopen });
      announceTicketsChanged();
      onAttached(out, willReopen);
    } catch (err) {
      setError(apiFailure(err, "Couldn't attach the message.").message);
      setReloadKey((k) => k + 1);
      setBusy(false);
    }
  }

  const notDone = data?.tickets.filter((t) => t.status !== "done") ?? [];
  const done = data?.tickets.filter((t) => t.status === "done") ?? [];

  const row = (t: PickerTicket) => {
    const here = t.id === data?.onTicketId;
    const picked = selected?.id === t.id;
    return (
      <li key={t.id}>
        <button
          type="button"
          role="radio"
          aria-checked={picked}
          disabled={here || locked}
          onClick={() => pick(t)}
          className={clsx(
            "w-full text-left rounded-lg border px-3 py-2 transition-colors disabled:opacity-50 disabled:cursor-not-allowed",
            picked
              ? "border-text-accent bg-[color-mix(in_srgb,var(--text-accent)_10%,transparent)]"
              : "border-border-subtle bg-bg-base hover:bg-bg-elevated"
          )}
        >
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-semibold text-text-primary tabular-nums">{t.key}</span>
            <StatusPill ticket={t} />
            {t.status !== "done" && <PriorityPill priority={t.priority} />}
            {t.tag && t.tag.id !== data?.tag?.id && <TagPill tag={t.tag} className="max-w-[160px]" />}
            {here && <span className="ml-auto text-xs text-text-tertiary">This message is here</span>}
          </div>
          <p className="mt-1 text-sm text-text-primary line-clamp-1 break-words">
            {prettifyMediaMarker(renderMentionedText(t.subject, t.mentions, selfDigits))}
          </p>
          <p className="mt-0.5 text-xs text-text-tertiary truncate">
            {t.status === "done" && t.closedAt != null
              ? `Closed by ${t.closedBy?.name ?? "—"} · ${ago(t.closedAt)}`
              : `Opened by ${t.openedBy?.name ?? "—"} · ${ago(t.openedAt)}`}
            {t.groupName && t.chatId !== chatId ? ` · ${t.groupName}` : ""}
          </p>
        </button>
      </li>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4 bg-[var(--scrim)]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="attach-ticket-title"
      onClick={onClose}
    >
      <form
        onSubmit={submit}
        noValidate
        className="w-full sm:max-w-lg max-h-[92vh] flex flex-col bg-bg-surface border border-border-subtle rounded-t-xl sm:rounded-xl shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 px-5 pt-5 pb-3 border-b border-border-subtle">
          <div className="min-w-0">
            <h2 id="attach-ticket-title" className="text-lg font-semibold text-text-primary">
              Attach to ticket
            </h2>
            <p className="text-sm text-text-tertiary mt-0.5">
              {data?.team
                ? "Add this team message to an open ticket, so it stays with the case."
                : `Add this message to a ${data?.tag ? `${data.tag.name} ` : ""}ticket.`}{" "}
              Nothing is sent to the client.
            </p>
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
          <div className="rounded-lg border border-border-subtle bg-bg-base px-3 py-2">
            <div className="text-xs font-medium text-text-secondary truncate">
              {message.senderName ?? (data?.team ? "Team member" : "Client")}
            </div>
            <p className="text-sm text-text-primary line-clamp-3 break-words">
              {prettifyMediaMarker(renderMentionedText(message.text, message.mentions, selfDigits)) || (
                <span className="italic text-text-tertiary">(media)</span>
              )}
            </p>
          </div>

          {locked && (
            <p role="status" className="text-sm text-text-secondary">
              This message opened TKT-{data?.startedTicketId}, so it stays on that ticket.
            </p>
          )}

          <div className="relative">
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-text-tertiary" aria-hidden />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value.slice(0, 100))}
              placeholder={data?.team ? "Search client, ticket no., subject, MT5 login" : "Search ticket no., subject, MT5 login"}
              aria-label="Search tickets"
              className="w-full text-sm rounded-md bg-bg-base border border-border-subtle text-text-primary pl-9 pr-3 py-2 outline-none focus:border-text-accent placeholder:text-text-disabled"
            />
          </div>

          {data && !data.team && data.tag && (
            <div className="flex items-center gap-1.5 text-xs text-text-tertiary">
              {data.tags[0] ? (
                <TagPill tag={{ name: data.tags[0].name, color: data.tags[0].color }} className="max-w-[200px]" />
              ) : (
                <span className="font-medium text-text-secondary">{data.tag.name}</span>
              )}
              <span>this chat&rsquo;s client</span>
            </div>
          )}

          {data?.team && data.tags.length > 0 && (
            <div role="group" aria-label="Client" className="flex flex-wrap gap-1.5">
              {[{ id: "all" as const, name: "All clients", color: null }, ...data.tags].map((c) => {
                const active = c.id === "all" ? data.scopeTagId == null : data.scopeTagId === c.id;
                return (
                  <button
                    key={c.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setScope(c.id)}
                    className={clsx(
                      "inline-flex items-center rounded-full border px-1.5 py-1 text-xs transition-colors",
                      active
                        ? "border-text-accent bg-[color-mix(in_srgb,var(--text-accent)_10%,transparent)]"
                        : "border-border-subtle hover:bg-bg-elevated"
                    )}
                  >
                    {c.color ? (
                      <TagPill tag={{ name: c.name, color: c.color }} className="max-w-[140px]" />
                    ) : (
                      <span className="px-1 font-medium text-text-secondary">{c.name}</span>
                    )}
                  </button>
                );
              })}
            </div>
          )}

          {loadError ? (
            <p role="alert" className={ERR}>
              {loadError}
            </p>
          ) : !data ? (
            <div className="h-28 rounded-lg bg-bg-elevated animate-pulse" aria-hidden />
          ) : data.tickets.length === 0 ? (
            <p className="text-sm text-text-tertiary">
              {query.trim()
                ? "No ticket matches."
                : data.scopeTagId == null
                  ? data.team
                    ? "No open tickets right now."
                    : "No tickets yet."
                  : data.scopeTagId === data.tag?.id
                    ? `No ${data.tag?.name ?? ""} tickets yet. Use Open ticket instead.`
                    : `No ${data.tags.find((c) => c.id === data.scopeTagId)?.name ?? ""} tickets yet.`}
            </p>
          ) : (
            <div role="radiogroup" aria-label="Ticket" className="space-y-4">
              {notDone.length > 0 && (
                <div>
                  <div className={LABEL}>Open</div>
                  <ul className="space-y-1.5">{notDone.map(row)}</ul>
                </div>
              )}
              {done.length > 0 && (
                <div>
                  <div className={LABEL}>Done (latest)</div>
                  <ul className="space-y-1.5">{done.map(row)}</ul>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="px-5 py-4 border-t border-border-subtle space-y-3">
          {selected && isDone &&
            (selected.canReopen ? (
              <label className="flex items-start gap-2 text-sm text-text-primary cursor-pointer">
                <input
                  type="checkbox"
                  checked={reopen}
                  onChange={(e) => setReopen(e.target.checked)}
                  className="mt-0.5 accent-[var(--text-accent)]"
                />
                <span>
                  Reopen {selected.key}
                  <span className="block text-xs text-text-tertiary">The issue is back, so the ticket needs work again.</span>
                </span>
              </label>
            ) : (
              <p className="text-xs text-text-tertiary">
                {selected.key} stays Done: only {selected.openedBy?.name ?? "the employee who opened it"}
                {selected.closedBy && selected.closedBy.id !== selected.openedBy?.id ? `, ${selected.closedBy.name}` : ""} or
                an admin can reopen it.
              </p>
            ))}
          {error && (
            <p role="alert" className={ERR}>
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-2 rounded-lg text-sm border border-border-subtle text-text-secondary hover:bg-bg-elevated hover:text-text-primary"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy || !selected || locked}
              className="px-3 py-2 rounded-lg text-sm bg-text-accent hover:opacity-90 text-bg-base font-semibold disabled:opacity-50"
            >
              {willReopen ? "Attach and reopen" : "Attach"}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
