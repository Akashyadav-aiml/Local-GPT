// Ticketing API client (backend/src/ticketing): support tickets (opened only
// by hand: Open ticket in the chat menu or New ticket), plus the admin Group
// tags and Settings.
import { deleteJSON, getJSON, patchJSON, postJSON, putJSON } from "./api";
import type { EmployeeRoleColor } from "./types";

/** The chat-tag palette (backend TAG_COLORS), shared with employee roles. */
export type TagColor = EmployeeRoleColor;

export type TagGroup = { chatId: string; name: string; addedAt: number };

export type GroupTag = {
  id: number;
  name: string;
  color: TagColor;
  description: string | null;
  createdAt: number;
  updatedAt: number;
  /** Alphabetical. A group is in one tag at most. */
  groups: TagGroup[];
};

export type AvailableGroup = { chatId: string; name: string };

export type TicketingConfig = { enabled: boolean; canAdmin: boolean; canWrite: boolean };

// ---------- tickets ----------

export type TicketStatus = "open" | "waiting_client" | "done";
export type TicketPriority = "urgent" | "high" | "normal" | "low";
/** How a manual ticket came in; null on chat tickets. */
export type TicketChannel = "phone" | "email" | "tagged_group" | "internal";
/** manual = Open ticket in the chat menu or the New ticket form; chat = opened by a "checking" reply (before 2026-11-09). */
export type TicketSource = "chat" | "manual";
export type TicketCloseReason = "done" | "not_a_ticket";
export type TicketTab = "mine" | "tagged" | "open" | "waiting" | "overdue" | "done";
export type TicketEventType =
  | "opened"
  | "status_changed"
  | "priority_changed"
  | "category_changed"
  | "note_added"
  | "closed"
  | "reopened"
  | "sla_breached"
  | "done_ignored"
  | "message_linked"
  | "message_moved"
  /** from/to: the assignees' names at the time; null = unassigned. */
  | "assignee_changed";
export type TicketPerson = { id: number; name: string };
/**
 * A WhatsApp "@<digits>" tag resolved by the server (the chat's resolver).
 * Show texts through `renderMentionedText(text, mentions, selfDigits)` so a
 * tag reads "@Name" (or "@You") as in the chat.
 */
export type TicketMention = { digits: string; name: string | null; phone: string | null };

/** Times are epoch ms. */
export type Ticket = {
  id: number;
  /** "TKT-12" */
  key: string;
  source: TicketSource;
  channel: TicketChannel | null;
  /** The WhatsApp group; null for phone / email / internal tickets. */
  chatId: string | null;
  groupName: string | null;
  tag: { id: number; name: string; color: TagColor } | null;
  clientName: string | null;
  mt5Login: string | null;
  subject: string;
  description: string | null;
  category: string | null;
  priority: TicketPriority;
  status: TicketStatus;
  closeReason: TicketCloseReason | null;
  /** The client chat message that triggered it. */
  sourceMessageId: string | null;
  /** The client's WhatsApp name. */
  sourceSenderName: string | null;
  /** A copy of the client's message; survives a message purge. */
  sourceText: string | null;
  /** The client's message time (manual without a message: the opened time). */
  clientMessageAt: number;
  /** The owner; never changes. */
  openedBy: TicketPerson | null;
  openedAt: number;
  closedBy: TicketPerson | null;
  closedAt: number | null;
  /** Who works it now (any admin/operator); null = unassigned. The opener still owns it. */
  assignee: TicketPerson | null;
  /**
   * List rows only: why the ticket is the viewer's. The open tabs list these
   * first (assigned to the viewer, or a note @mentions them), then the rest.
   */
  forMe?: { assigned: boolean; mentioned: boolean };
  slaDueAt: number;
  reopenCount: number;
  /** Internal notes on the ticket. */
  noteCount: number;
  /** Old chat tickets only: time to reply "checking" (openedAt - clientMessageAt); else null. */
  replyMs: number | null;
  createdAt: number;
  updatedAt: number;
  /** Tags in `subject` / `sourceText`. */
  mentions: TicketMention[];
};

export type TicketEvent = {
  id: number;
  type: TicketEventType;
  /** null = the system (e.g. sla_breached). */
  actorId: number | null;
  actorName: string | null;
  /** Status / priority codes or category names. */
  fromValue: string | null;
  toValue: string | null;
  note: string | null;
  messageId: string | null;
  at: number;
};

/**
 * A chat message linked to the ticket; `text` is "" for media. `role`:
 * the client's message, an employee's reply in that group, or a message from
 * the team's own group tagged onto the ticket ("internal").
 */
export type TicketMessage = {
  id: string;
  chatId: string;
  /** The group it was sent in (a team-chat message comes from another group). */
  chatName: string | null;
  text: string;
  ts: number;
  fromMe: boolean;
  senderName: string | null;
  role: "client" | "reply" | "internal";
  /** "text", "image", "video", "sticker", …; null once the message was purged. */
  type: string | null;
  mentions: TicketMention[];
};

/** The inbox opened on `chatId`, scrolled to `messageId` (WhatsAppWidget reads `?chat=&msg=`). */
export function chatMessageHref(chatId: string, messageId: string): string {
  return `/whatsapp?chat=${encodeURIComponent(chatId)}&msg=${encodeURIComponent(messageId)}`;
}

/** The Tickets page with this ticket's panel open on its Notes tab (TicketsPage reads `?ticket=`). */
export function ticketNotesHref(id: number): string {
  return `/tickets?ticket=${id}`;
}
/** Opens a ticket's panel on its Notes tab on a Tickets page that is already showing (detail = ticket id). */
export const OPEN_TICKET_NOTES_EVENT = "ticketing:open-ticket-notes";

/** `mentions` = the teammates @tagged in the note (server-checked), null when none. */
export type TicketNote = {
  id: number;
  body: string;
  mentions: { userId: number; displayName: string }[] | null;
  authorId: number | null;
  authorName: string | null;
  at: number;
};
/** events newest first; messages and notes oldest first. */
export type TicketDetail = { ticket: Ticket; events: TicketEvent[]; messages: TicketMessage[]; notes: TicketNote[] };

/** Epoch ms, `from` inclusive, `to` exclusive; null = open-ended. Applies to the Done tab only (by closedAt). */
export type TicketRange = { from: number | null; to: number | null };
export type TicketFilters = {
  /** Ticket no, client name, MT5 login or subject. */
  q?: string;
  priority?: TicketPriority | null;
  category?: string | null;
  /** User id. */
  openedBy?: number | null;
  /** User id of whoever closed it (only done tickets have one). */
  closedBy?: number | null;
  /** Group tag id (the client). */
  tagId?: number | null;
  source?: TicketSource | null;
} & Partial<TicketRange>;
/** Choices for the "Opened by", "Closed by" and "Tag" filters. */
export type TicketFilterOptions = {
  users: TicketPerson[];
  closers: TicketPerson[];
  tags: { id: number; name: string; color: TagColor }[];
};
export type TicketList = { tickets: Ticket[]; /** Done: more than the latest 200 exist. */ limited: boolean };

export type TicketSummary = {
  openNow: number;
  pastSla: number;
  /** waiting_client */
  waiting: number;
  closedToday: number;
  /** My not-done tickets. */
  mine: number;
  tabs: Record<TicketTab, number>;
};

export type NewTicketInput = {
  channel: TicketChannel;
  subject: string;
  clientName?: string;
  mt5Login?: string;
  /** Required for tagged_group. */
  chatId?: string;
  /** Links a client message of that group. */
  messageId?: string;
  description?: string;
  category?: string;
  priority?: TicketPriority;
};
export type TicketPatch = {
  status?: TicketStatus;
  /** With status done; default done. */
  closeReason?: TicketCloseReason;
  priority?: TicketPriority;
  /** null clears it. */
  category?: string | null;
  /** Who works it: any enabled admin/operator; null unassigns. Not on a done ticket (409 `ticket_closed`). */
  assigneeUserId?: number | null;
};

export type PickerGroup = { chatId: string; name: string; tag: { id: number; name: string; color: TagColor } };
export type PickerMessage = {
  id: string;
  chatId: string;
  text: string;
  ts: number;
  senderName: string | null;
  hasTicket: boolean;
  mentions: TicketMention[];
};
/**
 * "Attach to ticket" choices, in one client scope. A client's group starts on
 * its own client (Group tag): not-done first, then the latest done. A team
 * group (`team`, no tag) starts on every client and lists open tickets only.
 * `tags` feed the client chips; `scopeTagId` is the scope used (null = every
 * client).
 */
export type AttachPicker = {
  tag: { id: number; name: string } | null;
  team: boolean;
  tags: { id: number; name: string; color: TagColor }[];
  scopeTagId: number | null;
  /** The ticket this message opened; it can't move off it. */
  startedTicketId: number | null;
  /** The ticket holding the message now (linked or opened by it). */
  onTicketId: number | null;
  /** `canReopen`: done, and you opened or closed it, or you are an admin. */
  tickets: (Ticket & { canReopen: boolean })[];
};
/** SLA per priority, in minutes (1..43200). */
export type TicketSla = Record<TicketPriority, number>;
export type TicketSettings = { categories: string[]; sla: TicketSla };

// Labels (plain data; components own the styling).
export const STATUSES: TicketStatus[] = ["open", "waiting_client", "done"];
export const PRIORITIES: TicketPriority[] = ["urgent", "high", "normal", "low"];
export const CHANNELS: TicketChannel[] = ["phone", "email", "tagged_group", "internal"];
export const STATUS_LABEL: Record<TicketStatus, string> = {
  open: "Open",
  waiting_client: "Waiting on client",
  done: "Done",
};
/** Statuses no longer offered (removed 2026-11-10) that old timeline events still name. */
export const RETIRED_STATUS_LABEL: Record<string, string> = { waiting_finance: "Waiting on finance" };
export const PRIORITY_LABEL: Record<TicketPriority, string> = { urgent: "Urgent", high: "High", normal: "Normal", low: "Low" };
export const CHANNEL_LABEL: Record<TicketChannel, string> = {
  phone: "Phone call",
  email: "Email",
  tagged_group: "Tagged group",
  internal: "Internal request",
};
export const CLOSE_REASON_LABEL: Record<TicketCloseReason, string> = { done: "Done", not_a_ticket: "Not a ticket" };
export const EVENT_LABEL: Record<TicketEventType, string> = {
  opened: "Opened",
  status_changed: "Status changed",
  priority_changed: "Priority changed",
  category_changed: "Category changed",
  note_added: "Note added",
  closed: "Closed",
  reopened: "Reopened",
  sla_breached: "SLA deadline passed",
  done_ignored: "\"Done\" reply ignored",
  message_linked: "Message linked",
  message_moved: "Message moved to another ticket",
  assignee_changed: "Assignee changed",
};

/** Fired in this tab after a ticket change so the sidebar badge refreshes at once. */
export const TICKETS_CHANGED_EVENT = "ticketing:local-change";
export function announceTicketsChanged() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(TICKETS_CHANGED_EVENT));
}

function query(params: Record<string, string | number | null | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v != null && v !== "") q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : "";
}

/** Server-sorted. `from`/`to` only apply to the Done tab. */
export function listTickets(tab: TicketTab, filters: TicketFilters = {}) {
  const path = `/api/ticketing/tickets${query({
    tab,
    q: filters.q?.trim(),
    priority: filters.priority,
    category: filters.category,
    openedBy: filters.openedBy,
    closedBy: filters.closedBy,
    tagId: filters.tagId,
    source: filters.source,
    from: tab === "done" ? filters.from : null,
    to: tab === "done" ? filters.to : null,
  })}`;
  return getJSON<TicketList>(path, { noStore: true });
}

/**
 * GET /tickets/summary. `dayStart` = the browser's local midnight
 * (closedToday); `from`/`to` only affect `tabs.done`. No args = the sidebar badge (`.openNow`).
 */
export function getTicketCounts(opts: { dayStart?: number } & Partial<TicketRange> = {}) {
  const path = `/api/ticketing/tickets/summary${query({ dayStart: opts.dayStart, from: opts.from, to: opts.to })}`;
  return getJSON<TicketSummary>(path, { noStore: true });
}

export function getTicketFilterOptions() {
  return getJSON<TicketFilterOptions>("/api/ticketing/tickets/filter-options", { noStore: true });
}

/** Per employee: done = tickets they closed in the given range (whoever opened them), pending = their own open tickets (any date). */
export type EmployeeTicketCounts = { userId: number; done: number; pending: number };

export async function getEmployeeTicketCounts(range: TicketRange): Promise<EmployeeTicketCounts[]> {
  const path = `/api/ticketing/tickets/by-employee${query({ from: range.from, to: range.to })}`;
  return (await getJSON<{ counts: EmployeeTicketCounts[] }>(path, { noStore: true })).counts;
}

/**
 * /tickets for one person (TicketsPage reads these params): their own open
 * tickets on All open ("Opened by"), or the tickets they closed on Done
 * ("Closed by") over a closed-date range. `preset` is a TicketDateRange
 * preset; `from`/`to` are its Custom days ("YYYY-MM-DD"), sent for "custom" only.
 */
export function employeeTicketsHref(
  userId: number,
  tab: "open" | "done",
  done?: { preset: string; from: string; to: string }
): string {
  const custom = tab === "done" && done?.preset === "custom";
  return `/tickets${query({
    openedBy: tab === "open" ? userId : null,
    closedBy: tab === "done" ? userId : null,
    tab,
    range: tab === "done" ? done?.preset : null,
    from: custom ? done?.from : null,
    to: custom ? done?.to : null,
  })}`;
}

export function getTicket(id: number) {
  return getJSON<TicketDetail>(`/api/ticketing/tickets/${id}`, { noStore: true });
}

/** The New ticket form. 400 with `field` on bad input; 409 `already_open` when the message has a ticket. */
export function createTicket(input: NewTicketInput) {
  return postJSON<TicketDetail>("/api/ticketing/tickets", input);
}

/** The chat menu's "Open ticket". 409 `already_open` when that client message already belongs to a ticket. */
export function openTicket(input: { chatId: string; messageId: string }) {
  return postJSON<TicketDetail>("/api/ticketing/tickets", input);
}

/**
 * "Attach to ticket" choices for a message. `scope`: a Group tag id, "all",
 * or "" (automatic: the chat's own client, or every client once `q` is set).
 * `q` searches like the Tickets page, client and group names included.
 */
export function getAttachPicker(chatId: string, messageId: string, q = "", scope: number | "all" | "" = "") {
  return getJSON<AttachPicker>(
    `/api/ticketing/picker/tickets${query({ chatId, messageId, q: q.trim(), scope: scope === "" ? "" : String(scope) })}`,
    { noStore: true }
  );
}

/**
 * "Attach to ticket": puts a client message on a ticket of the same client,
 * open or done; `reopen` also reopens a done one (same reopen rule as the
 * drawer, else 403 `not_your_ticket` and nothing changes). 409
 * `already_attached` / `message_has_ticket` (the message opened another ticket).
 */
export function attachMessageToTicket(ticketId: number, input: { chatId: string; messageId: string; reopen?: boolean }) {
  return postJSON<TicketDetail>(`/api/ticketing/tickets/${ticketId}/messages`, input);
}

/** Close (→ done): any writer, and the ticket records who closed it. Reopen (done → open, same ticket): the opener, whoever closed it, or an admin (else 403 `not_your_ticket`). open ↔ waiting: any writer. */
export function updateTicket(id: number, patch: TicketPatch) {
  return patchJSON<TicketDetail>(`/api/ticketing/tickets/${id}`, patch);
}

/** `mentions`: teammates @tagged in the note; each gets a `ticket:mention` alert. */
export function addTicketNote(id: number, body: string, mentions: { userId: number }[] = []) {
  return postJSON<TicketDetail>(`/api/ticketing/tickets/${id}/notes`, mentions.length ? { body, mentions } : { body });
}

export async function listPickerGroups(): Promise<PickerGroup[]> {
  return (await getJSON<{ groups: PickerGroup[] }>("/api/ticketing/picker/groups", { noStore: true })).groups;
}

const ACCESS_TTL_MS = 60_000;
let access: { at: number; value: Promise<TicketingAccess> } | null = null;

/**
 * What the chat menu may offer: `write` (Ticketing on and the user may write
 * tickets: admin / operator) and `tagged`, the groups in a Group tag (a
 * client's group: Open ticket / Attach on client messages). Any other group
 * is the team's own, where every message can be attached to an open ticket.
 * Cached for a minute per tab; a failure yields no access and isn't cached.
 */
export type TicketingAccess = { write: boolean; tagged: Set<string> };
export function ticketingAccess(): Promise<TicketingAccess> {
  if (!access || Date.now() - access.at > ACCESS_TTL_MS) {
    const value = getTicketingConfig()
      .then(async (c) =>
        c.enabled && c.canWrite
          ? { write: true, tagged: new Set((await listPickerGroups()).map((g) => g.chatId)) }
          : { write: false, tagged: new Set<string>() }
      )
      .catch(() => {
        access = null;
        return { write: false, tagged: new Set<string>() };
      });
    access = { at: Date.now(), value };
  }
  return access.value;
}

/** The latest client messages of a tagged group, newest first. */
export async function listPickerMessages(chatId: string): Promise<PickerMessage[]> {
  const path = `/api/ticketing/picker/messages?chatId=${encodeURIComponent(chatId)}`;
  return (await getJSON<{ messages: PickerMessage[] }>(path, { noStore: true })).messages;
}

export function getTicketSettings() {
  return getJSON<TicketSettings>("/api/ticketing/settings", { noStore: true });
}

/** Admin: replaces any of the lists and/or SLA minutes. */
export function saveTicketSettings(input: Partial<TicketSettings>) {
  return putJSON<TicketSettings>("/api/ticketing/settings", input);
}

// ---------- group tags (admin) ----------

export function getTicketingConfig() {
  return getJSON<TicketingConfig>("/api/ticketing/config", { noStore: true });
}

export async function listGroupTags(): Promise<GroupTag[]> {
  return (await getJSON<{ tags: GroupTag[] }>("/api/ticketing/tags", { noStore: true })).tags;
}

/** The company number's WhatsApp groups that are in no tag yet. */
export async function listAvailableGroups(): Promise<AvailableGroup[]> {
  return (await getJSON<{ groups: AvailableGroup[] }>("/api/ticketing/groups/available", { noStore: true })).groups;
}

export async function createGroupTag(input: { name: string; color: TagColor; description?: string | null }) {
  return (await postJSON<{ tag: GroupTag }>("/api/ticketing/tags", input)).tag;
}

/** A blank description clears it. */
export async function updateGroupTag(id: number, patch: { name?: string; color?: TagColor; description?: string | null }) {
  return (await patchJSON<{ tag: GroupTag }>(`/api/ticketing/tags/${id}`, patch)).tag;
}

export function deleteGroupTag(id: number) {
  return deleteJSON<{ ok: true }>(`/api/ticketing/tags/${id}`);
}

/** 409 `group_in_other_tag` when one of them is already in another tag. */
export async function addGroupsToTag(id: number, chatIds: string[]) {
  return (await postJSON<{ tag: GroupTag }>(`/api/ticketing/tags/${id}/groups`, { chatIds })).tag;
}

export function removeGroupFromTag(id: number, chatId: string) {
  return deleteJSON<{ ok: true }>(`/api/ticketing/tags/${id}/groups/${encodeURIComponent(chatId)}`);
}
