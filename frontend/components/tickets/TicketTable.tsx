"use client";

import clsx from "clsx";
import { MessageSquarePlus, MessagesSquare } from "lucide-react";

import { TagPill } from "@/components/ticketing/TagPill";
import { PriorityPill, StatusPill } from "@/components/tickets/TicketBits";
import { useSelfDigits } from "@/lib/company-session";
import { prettifyMediaMarker, renderMentionedText } from "@/lib/sender";
import { CHANNEL_LABEL, type Ticket } from "@/lib/ticketing";

function sourceText(t: Ticket): string {
  return t.source === "chat" ? "From chat" : t.channel ? `Manual · ${CHANNEL_LABEL[t.channel]}` : "Manual";
}

/** Client name and MT5 login under the subject. The client name is left out when it is just the tag's name, which has its own column. */
function ClientLine({ t }: { t: Ticket }) {
  const client = t.clientName && t.clientName !== t.tag?.name ? t.clientName : null;
  if (!client && !t.mt5Login) return null;
  return (
    <div className="text-xs text-text-tertiary truncate">
      {client}
      {client && t.mt5Login && " · "}
      {t.mt5Login && <span className="tabular-nums">MT5 {t.mt5Login}</span>}
    </div>
  );
}

/**
 * "+2 more · <newest one>" under the subject when messages were added to the
 * ticket after the first (Attach to ticket, or the client writing again), so
 * the list shows the issue came back without opening it.
 */
function AddedLine({ t, text }: { t: Ticket; text: string }) {
  if (!t.added) return null;
  const more = `+${t.added.count} more message${t.added.count === 1 ? "" : "s"}`;
  return (
    <div className="mt-0.5 flex items-center gap-1.5 text-xs text-text-secondary min-w-0" title={text || more}>
      <MessageSquarePlus size={13} className="shrink-0 text-text-accent" aria-hidden />
      <span className="shrink-0 font-medium text-text-accent">{more}</span>
      {text && <span className="truncate">· {text}</span>}
    </div>
  );
}

/** "2 from team chat" when the team's own group messages were tagged onto the ticket. */
function TeamLine({ t }: { t: Ticket }) {
  if (!t.teamCount) return null;
  return (
    <div className="mt-0.5 flex items-center gap-1.5 text-xs text-text-tertiary min-w-0">
      <MessagesSquare size={13} className="shrink-0" aria-hidden />
      <span className="truncate">
        {t.teamCount} from team chat
      </span>
    </div>
  );
}

const TH = "px-3 py-2.5 text-left text-xs font-semibold uppercase tracking-wide text-text-tertiary whitespace-nowrap";
const TD = "px-3 py-3 align-middle";

/**
 * The ticket list: a table from md up, stacked cards below. Rows keep the
 * server's order. A click anywhere on a row (or its key button) opens it.
 */
export function TicketTable({ tickets, onOpen }: { tickets: Ticket[]; onOpen: (id: number) => void }) {
  // WhatsApp "@<digits>" tags read "@Name" (or "@You"), as in the chat.
  const selfDigits = useSelfDigits();
  const subjectOf = (t: Ticket) => prettifyMediaMarker(renderMentionedText(t.subject, t.mentions, selfDigits));
  const addedOf = (t: Ticket) => prettifyMediaMarker(renderMentionedText(t.added?.latestText, t.mentions, selfDigits));
  return (
    <>
      <div className="hidden md:block rounded-xl bg-bg-surface border border-border-subtle overflow-hidden">
        <table className="w-full text-sm table-fixed">
          <colgroup>
            <col className="w-[150px]" />
            <col />
            <col className="w-[22%]" />
            <col className="w-[104px]" />
            <col className="w-[150px]" />
            <col className="w-[16%]" />
          </colgroup>
          <thead className="bg-bg-elevated border-b border-border-subtle">
            <tr>
              <th className={TH}>Ticket</th>
              <th className={TH}>Subject and client</th>
              <th className={TH}>Tag</th>
              <th className={TH}>Priority</th>
              <th className={TH}>Status</th>
              <th className={TH}>Opened by</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border-subtle">
            {tickets.map((t) => (
              <tr
                key={t.id}
                onClick={() => onOpen(t.id)}
                className="cursor-pointer hover:bg-bg-elevated transition-colors focus-within:bg-bg-elevated"
              >
                <td className={clsx(TD, "whitespace-nowrap")}>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpen(t.id);
                    }}
                    className="font-semibold tabular-nums text-text-primary hover:text-text-accent outline-none focus-visible:underline focus-visible:text-text-accent"
                  >
                    {t.key}
                  </button>
                  <div className="text-xs text-text-tertiary">{sourceText(t)}</div>
                </td>
                <td className={TD}>
                  <div className="text-text-primary font-medium truncate" title={subjectOf(t)}>
                    {subjectOf(t)}
                  </div>
                  <AddedLine t={t} text={addedOf(t)} />
                  <TeamLine t={t} />
                  <ClientLine t={t} />
                </td>
                <td className={TD}>
                  {/* The admin's Group tag (Ticketing → Group tags); the WhatsApp group's own name is the tooltip. */}
                  <div className="min-w-0" title={t.groupName ?? undefined}>
                    {t.tag ? <TagPill tag={t.tag} /> : <span className="text-text-tertiary">—</span>}
                  </div>
                </td>
                <td className={TD}>
                  <PriorityPill priority={t.priority} />
                </td>
                <td className={TD}>
                  <StatusPill ticket={t} />
                </td>
                <td className={TD}>
                  <div className="truncate text-text-secondary">{t.openedBy?.name ?? "—"}</div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <ul className="md:hidden space-y-2">
        {tickets.map((t) => (
          <li key={t.id}>
            <button
              type="button"
              onClick={() => onOpen(t.id)}
              className="w-full text-left rounded-xl bg-bg-surface border border-border-subtle px-3.5 py-3 hover:bg-bg-elevated transition-colors"
            >
              <div className="flex items-center gap-2 min-w-0">
                <span className="font-semibold tabular-nums text-text-primary">{t.key}</span>
                <span className="text-xs text-text-tertiary truncate">{sourceText(t)}</span>
              </div>
              <div className="mt-1 text-sm font-medium text-text-primary line-clamp-2 break-words">{subjectOf(t)}</div>
              <AddedLine t={t} text={addedOf(t)} />
              <TeamLine t={t} />
              <ClientLine t={t} />
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <StatusPill ticket={t} />
                <PriorityPill priority={t.priority} />
                {t.tag && <TagPill tag={t.tag} className="max-w-[160px]" />}
              </div>
              <div className="mt-2 text-xs text-text-tertiary truncate">{t.openedBy?.name ?? "—"}</div>
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

/** Loading placeholder matching the table / card layout. */
export function TicketTableSkeleton() {
  return (
    <div aria-hidden>
      <div className="hidden md:block rounded-xl bg-bg-surface border border-border-subtle overflow-hidden">
        <div className="h-10 bg-bg-elevated border-b border-border-subtle" />
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="flex gap-4 px-3 py-4 border-b border-border-subtle last:border-b-0">
            <div className="h-4 w-16 rounded bg-bg-elevated animate-pulse" />
            <div className="h-4 flex-1 rounded bg-bg-elevated animate-pulse" />
            <div className="h-4 w-20 rounded bg-bg-elevated animate-pulse" />
            <div className="h-4 w-24 rounded bg-bg-elevated animate-pulse" />
          </div>
        ))}
      </div>
      <div className="md:hidden space-y-2">
        {[0, 1, 2].map((i) => (
          <div key={i} className="h-28 rounded-xl bg-bg-surface border border-border-subtle animate-pulse" />
        ))}
      </div>
    </div>
  );
}
