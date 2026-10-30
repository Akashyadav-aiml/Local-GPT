// Ticketing API client (backend/src/ticketing): tickets opened and closed by
// employees' portal replies in tagged groups, plus the admin Group tags and
// Settings.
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

export type TicketView = "mine" | "open" | "closed";
export type TicketPerson = { id: number; name: string };

export type Ticket = {
  id: number;
  /** "TKT-12" */
  key: string;
  chatId: string;
  groupName: string;
  tag: { id: number; name: string; color: TagColor } | null;
  sourceMessageId: string;
  sourceSender: string | null;
  /** The client's WhatsApp name when the ticket opened. */
  sourceSenderName: string | null;
  /** A copy of the client's message; survives a message purge. */
  sourceText: string | null;
  sourceTs: number | null;
  status: "open" | "closed";
  /** auto = opened by a "checking" reply; manual = New ticket. */
  source: "auto" | "manual";
  category: string | null;
  openedBy: TicketPerson | null;
  openedAt: number;
  closedBy: TicketPerson | null;
  closeReason: "done" | "not_a_ticket" | null;
  closedAt: number | null;
  updatedAt: number;
};

export type TicketEvent = {
  id: number;
  kind: "opened" | "joined" | "closed" | "reopened" | "category" | "note";
  userId: number | null;
  userName: string | null;
  messageId: string | null;
  detail: { source?: "auto" | "manual"; reason?: "done" | "not_a_ticket"; category?: string | null } | null;
  at: number;
};

export type TicketNote = { id: number; body: string; authorId: number | null; authorName: string | null; at: number };
export type TicketDetail = { ticket: Ticket; events: TicketEvent[]; notes: TicketNote[] };
/** Counts for a range: still-open tickets opened in it (`open`, `mine`), tickets closed in it, and older open ones. */
export type TicketCounts = { open: number; mine: number; closed: number; openBefore: number };
/** Epoch ms, `from` inclusive, `to` exclusive; null = open-ended. */
export type TicketRange = { from: number | null; to: number | null };
export type PickerGroup = { chatId: string; name: string; tag: { id: number; name: string; color: TagColor } };
export type PickerMessage = { id: string; text: string; ts: number; senderName: string | null; hasOpenTicket: boolean };
export type TicketSettings = { open: string[]; close: string[]; ask: string[]; categories: string[] };

/** Fired in this tab after a ticket change so the sidebar badge refreshes at once. */
export const TICKETS_CHANGED_EVENT = "ticketing:local-change";
export function announceTicketsChanged() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(TICKETS_CHANGED_EVENT));
}

const rangeQuery = (r?: TicketRange) =>
  `${r?.from != null ? `&from=${r.from}` : ""}${r?.to != null ? `&to=${r.to}` : ""}`;

/** Open tabs filter on when a ticket opened, Done on when it closed. */
export async function listTickets(view: TicketView, range?: TicketRange): Promise<Ticket[]> {
  const path = `/api/ticketing/tickets?view=${view}${rangeQuery(range)}`;
  return (await getJSON<{ tickets: Ticket[] }>(path, { noStore: true })).tickets;
}

/** No range = all time (the sidebar badge). */
export function getTicketCounts(range?: TicketRange) {
  return getJSON<TicketCounts>(`/api/ticketing/tickets/counts?${rangeQuery(range).slice(1)}`, { noStore: true });
}

export function getTicket(id: number) {
  return getJSON<TicketDetail>(`/api/ticketing/tickets/${id}`, { noStore: true });
}

/** 409 `already_open` when that client message already has an open ticket. */
export function openTicket(input: { chatId: string; messageId: string }) {
  return postJSON<TicketDetail>("/api/ticketing/tickets", input);
}

export function closeTicket(id: number, reason: "done" | "not_a_ticket") {
  return postJSON<TicketDetail>(`/api/ticketing/tickets/${id}/close`, { reason });
}

export function reopenTicket(id: number) {
  return postJSON<TicketDetail>(`/api/ticketing/tickets/${id}/reopen`, {});
}

/** null clears it. */
export function setTicketCategory(id: number, category: string | null) {
  return patchJSON<TicketDetail>(`/api/ticketing/tickets/${id}`, { category });
}

export function addTicketNote(id: number, body: string) {
  return postJSON<TicketDetail>(`/api/ticketing/tickets/${id}/notes`, { body });
}

export async function listPickerGroups(): Promise<PickerGroup[]> {
  return (await getJSON<{ groups: PickerGroup[] }>("/api/ticketing/picker/groups", { noStore: true })).groups;
}

const TICKETABLE_TTL_MS = 60_000;
let ticketable: { at: number; chats: Promise<Set<string>> } | null = null;

/**
 * Chat ids whose client messages can get an "Open ticket" action: groups in a
 * Group tag, and only when Ticketing is on and the user may write tickets
 * (admin / operator). Cached for a minute per tab; a failure yields the empty
 * set and isn't cached.
 */
export function ticketableChats(): Promise<Set<string>> {
  if (!ticketable || Date.now() - ticketable.at > TICKETABLE_TTL_MS) {
    const chats = getTicketingConfig()
      .then(async (c) => (c.enabled && c.canWrite ? new Set((await listPickerGroups()).map((g) => g.chatId)) : new Set<string>()))
      .catch(() => {
        ticketable = null;
        return new Set<string>();
      });
    ticketable = { at: Date.now(), chats };
  }
  return ticketable.chats;
}

/** The latest client messages of a tagged group, newest first. */
export async function listPickerMessages(chatId: string): Promise<PickerMessage[]> {
  const path = `/api/ticketing/picker/messages?chatId=${encodeURIComponent(chatId)}`;
  return (await getJSON<{ messages: PickerMessage[] }>(path, { noStore: true })).messages;
}

export function getTicketSettings() {
  return getJSON<TicketSettings>("/api/ticketing/settings", { noStore: true });
}

/** Admin: replaces any of the four lists. */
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
