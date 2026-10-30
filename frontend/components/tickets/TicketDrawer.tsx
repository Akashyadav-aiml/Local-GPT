"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { Ban, CheckCircle2, RotateCcw, Users, X } from "lucide-react";
import { toast } from "sonner";

import { useAuth } from "@/components/AuthGate";
import { useConfirm } from "@/components/ConfirmDialog";
import { TagPill } from "@/components/ticketing/TagPill";
import { StatusPill, ago, fullTime } from "@/components/tickets/TicketBits";
import { apiFailure } from "@/lib/employees";
import {
  addTicketNote,
  announceTicketsChanged,
  closeTicket,
  getTicket,
  getTicketSettings,
  reopenTicket,
  setTicketCategory,
  type TicketDetail,
  type TicketEvent,
} from "@/lib/ticketing";

const SECTION = "px-5 py-4 border-b border-border-subtle";
const LABEL = "text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2";

function eventText(e: TicketEvent): string {
  const who = e.userName ?? "Someone";
  switch (e.kind) {
    case "opened":
      return e.detail?.source === "manual" ? `${who} opened it by hand` : `${who} replied to the client and opened it`;
    case "joined":
      return `${who} replied to the client too`;
    case "closed":
      return e.detail?.reason === "not_a_ticket"
        ? `${who} marked it not a ticket`
        : e.messageId
          ? `${who} replied "done" and closed it`
          : `${who} closed it as done`;
    case "reopened":
      return `${who} reopened it`;
    case "category":
      return e.detail?.category ? `${who} set the category to ${e.detail.category}` : `${who} cleared the category`;
    case "note":
      return `${who} added a note`;
  }
}

/** One ticket: the client's message, owner, category, notes, timeline, Done / Not a ticket / Reopen. */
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
  const [categories, setCategories] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { user } = useAuth();
  const [note, setNote] = useState("");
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
    getTicketSettings()
      .then((s) => setCategories(s.categories))
      .catch(() => {});
  }, [load]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape" && !e.defaultPrevented && !confirmOpen.current) onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function run(action: () => Promise<TicketDetail>, done: string, failed: string) {
    setBusy(true);
    try {
      setData(await action());
      toast.success(done);
      announceTicketsChanged();
      onChanged();
    } catch (e) {
      toast.error(apiFailure(e, failed).message);
      await load();
    } finally {
      setBusy(false);
    }
  }

  async function notATicket() {
    confirmOpen.current = true;
    let ok = false;
    try {
      ok = await confirm({
        title: "Not a ticket?",
        body: "It closes and is listed under Done as \"Not a ticket\". You can reopen it.",
        confirmLabel: "Not a ticket",
      });
    } finally {
      // After this keydown has finished reaching the window listener.
      setTimeout(() => {
        confirmOpen.current = false;
      }, 0);
    }
    if (ok) await run(() => closeTicket(id, "not_a_ticket"), "Marked not a ticket", "Couldn't change the ticket.");
  }

  async function addNote(e: React.FormEvent) {
    e.preventDefault();
    if (!note.trim()) return;
    await run(() => addTicketNote(id, note), "Note added", "Couldn't add the note.");
    setNote("");
  }

  const t = data?.ticket;

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-[var(--scrim)]" role="dialog" aria-modal="true" aria-labelledby="ticket-title" onClick={onClose}>
      <div
        className="w-full sm:max-w-lg h-full flex flex-col bg-bg-surface border-l border-border-subtle shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 px-5 py-4 border-b border-border-subtle">
          <h2 id="ticket-title" className="text-base font-semibold text-text-primary tabular-nums">
            {t?.key ?? "Ticket"}
          </h2>
          {t && <StatusPill ticket={t} />}
          {t?.tag && <TagPill tag={t.tag} className="max-w-[140px]" />}
          <button
            type="button"
            onClick={onClose}
            className="ml-auto p-1.5 rounded-md text-text-tertiary hover:text-text-primary hover:bg-bg-elevated transition-colors"
            aria-label="Close"
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto">
          {error && <div className="m-5 text-sm text-status-offline">{error}</div>}
          {!t ? (
            !error && <div className="m-5 h-32 rounded-lg bg-bg-elevated animate-pulse" aria-hidden />
          ) : (
            <>
              <section className={SECTION}>
                <div className={LABEL}>Client message</div>
                <div className="rounded-lg bg-bg-base border border-border-subtle px-3 py-2.5">
                  <div className="flex items-center gap-2 text-xs text-text-tertiary mb-1">
                    <span className="font-medium text-text-secondary">{t.sourceSenderName ?? "Client"}</span>
                    {t.sourceTs != null && <span>{fullTime(t.sourceTs)}</span>}
                  </div>
                  <p className="text-sm text-text-primary whitespace-pre-wrap break-words">
                    {t.sourceText || <span className="italic text-text-tertiary">(no text)</span>}
                  </p>
                </div>
                <div className="mt-2 flex items-center gap-1.5 text-xs text-text-tertiary min-w-0">
                  <Users size={12} className="shrink-0" aria-hidden />
                  <span className="truncate">{t.groupName}</span>
                </div>
              </section>

              <section className={clsx(SECTION, "grid grid-cols-2 gap-4 text-sm")}>
                <div>
                  <div className={LABEL}>Opened by</div>
                  <div className="text-text-primary font-medium">{t.openedBy?.name ?? "—"}</div>
                  <div className="text-xs text-text-tertiary" title={fullTime(t.openedAt)}>
                    {ago(t.openedAt)} · {t.source === "manual" ? "by hand" : "from a reply"}
                  </div>
                </div>
                <div>
                  <div className={LABEL}>{t.status === "open" ? "Status" : t.closeReason === "not_a_ticket" ? "Not a ticket" : "Done by"}</div>
                  {t.status === "open" ? (
                    <div className="text-text-primary font-medium">Open</div>
                  ) : (
                    <>
                      <div className="text-text-primary font-medium">{t.closedBy?.name ?? "—"}</div>
                      {t.closedAt != null && (
                        <div className="text-xs text-text-tertiary" title={fullTime(t.closedAt)}>
                          {ago(t.closedAt)}
                        </div>
                      )}
                    </>
                  )}
                </div>
                <div className="col-span-2">
                  <label htmlFor="ticket-category" className={LABEL + " block"}>
                    Category
                  </label>
                  <select
                    id="ticket-category"
                    value={t.category ?? ""}
                    disabled={!canWrite || busy}
                    onChange={(e) =>
                      void run(
                        () => setTicketCategory(id, e.target.value || null),
                        "Category saved",
                        "Couldn't save the category."
                      )
                    }
                    className="w-full text-sm rounded-md bg-bg-base border border-border-subtle text-text-primary px-3 py-2 outline-none focus:border-text-accent disabled:opacity-60"
                  >
                    <option value="">No category</option>
                    {[...new Set([...(t.category ? [t.category] : []), ...categories])].map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>
              </section>

              {canWrite && user && user.role !== "admin" && t.openedBy?.id !== user.id ? (
                <section className={clsx(SECTION, "text-sm text-text-tertiary")}>
                  Only {t.openedBy?.name ?? "the employee who opened it"} or an admin can{" "}
                  {t.status === "open" ? "close" : "reopen"} this ticket.
                </section>
              ) : canWrite && (
                <section className={clsx(SECTION, "flex flex-wrap gap-2")}>
                  {t.status === "open" ? (
                    <>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void run(() => closeTicket(id, "done"), "Ticket done", "Couldn't close the ticket.")}
                        className="inline-flex items-center gap-1.5 bg-text-accent hover:opacity-90 text-bg-base font-semibold px-3 py-2 rounded-lg text-sm disabled:opacity-50"
                      >
                        <CheckCircle2 size={15} /> Done
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={notATicket}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm border border-border-subtle text-text-secondary hover:bg-bg-elevated hover:text-text-primary disabled:opacity-50"
                      >
                        <Ban size={15} /> Not a ticket
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void run(() => reopenTicket(id), "Ticket reopened", "Couldn't reopen the ticket.")}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm border border-border-subtle text-text-secondary hover:bg-bg-elevated hover:text-text-primary disabled:opacity-50"
                    >
                      <RotateCcw size={15} /> Reopen
                    </button>
                  )}
                </section>
              )}

              <section className={SECTION}>
                <div className={LABEL}>Notes · only the team sees these</div>
                {data.notes.length === 0 ? (
                  <p className="text-sm text-text-tertiary">No notes yet.</p>
                ) : (
                  <ul className="space-y-2">
                    {data.notes.map((n) => (
                      <li key={n.id} className="rounded-lg bg-bg-base border border-border-subtle px-3 py-2">
                        <div className="text-xs text-text-tertiary mb-0.5">
                          <span className="font-medium text-text-secondary">{n.authorName ?? "—"}</span> · {ago(n.at)}
                        </div>
                        <p className="text-sm text-text-primary whitespace-pre-wrap break-words">{n.body}</p>
                      </li>
                    ))}
                  </ul>
                )}
                {canWrite && (
                  <form onSubmit={addNote} className="mt-3 flex gap-2 items-end">
                    <textarea
                      value={note}
                      onChange={(e) => setNote(e.target.value.slice(0, 2000))}
                      rows={2}
                      placeholder="Add an internal note"
                      aria-label="Internal note"
                      className="flex-1 resize-none text-sm rounded-md bg-bg-base border border-border-subtle text-text-primary px-3 py-2 outline-none focus:border-text-accent placeholder:text-text-disabled"
                    />
                    <button
                      type="submit"
                      disabled={busy || !note.trim()}
                      className="px-3 py-2 rounded-lg text-sm bg-text-accent hover:opacity-90 text-bg-base font-semibold disabled:opacity-50"
                    >
                      Add
                    </button>
                  </form>
                )}
              </section>

              <section className="px-5 py-4">
                <div className={LABEL}>Timeline</div>
                <ol className="space-y-2.5">
                  {data.events.map((e) => (
                    <li key={e.id} className="flex gap-2.5 text-sm">
                      <span className="mt-1.5 w-1.5 h-1.5 rounded-full bg-text-tertiary shrink-0" aria-hidden />
                      <span className="min-w-0">
                        <span className="text-text-primary">{eventText(e)}</span>
                        <span className="block text-xs text-text-tertiary">{fullTime(e.at)}</span>
                      </span>
                    </li>
                  ))}
                </ol>
              </section>
            </>
          )}
        </div>
        {confirmDialog}
      </div>
    </div>
  );
}
