// Company Telegram inbox (docs/telegram-inbox-plan.md): types and REST client.
// Fully separate from the WhatsApp inbox: nothing here imports WhatsApp code.
// Class-name maps live in components/telegram/* (Tailwind doesn't scan lib/).

import { API, deleteJSON, getJSON, patchJSON, postFormWithProgress, postJSON, putJSON } from "./api";
import type { Role } from "./auth";

// ---------------------------------------------------------------- types

export type TgAccount = { id: number; name: string; username: string | null; phone: string | null };
export type TgStatus = "disconnected" | "connecting" | "connected" | "logged_out";

export type TgConfig = {
  /** TELEGRAM_ENABLED=1 and TELEGRAM_ENC_KEY are set (the section shows). */
  enabled: boolean;
  status: TgStatus;
  /** The stored account (also when logged_out/disconnected, if its data is kept). */
  account: TgAccount | null;
  /** The caller is an admin. */
  canAdmin: boolean;
  /** The portal's Telegram app (api_id + api_hash) is set; without it no QR can be made. */
  appConfigured: boolean;
  /** Where the app comes from: backend/.env (can't be changed on the page) or the page's setup form. */
  appSource: "env" | "portal" | null;
  /** The app's api_id, for admins only (the hash never leaves the server). */
  apiId: number | null;
};

export type TgPairingState = "idle" | "starting" | "qr" | "code_sent" | "password_needed" | "connected" | "error";
export type TgPairing = {
  state: TgPairingState;
  /** data:image/png;base64,... (state "qr" only). */
  qr?: string;
  /** When this QR stops working (ms). */
  expiresAt?: number;
  passwordHint?: string | null;
  /** State "error": user-facing text. */
  error?: string;
  /** State "error": "app_rejected" when Telegram refused the portal's api_id/api_hash. */
  code?: string;
  /** Masked phone number, state "code_sent". */
  phone?: string;
};

export type TgEntityType =
  | "bold"
  | "italic"
  | "underline"
  | "strike"
  | "code"
  | "pre"
  | "url"
  | "text_url"
  | "mention"
  | "mention_name"
  | "hashtag"
  | "email"
  | "phone"
  | "spoiler"
  | "blockquote"
  | "other";
/** offset/length are UTF-16 code units, i.e. JS string indexes. */
export type TgEntity = { type: TgEntityType; offset: number; length: number; url?: string };

export type TgMessageType =
  | "text"
  | "photo"
  | "video"
  | "gif"
  | "voice"
  | "audio"
  | "document"
  | "sticker"
  | "location"
  | "contact"
  | "poll"
  | "service"
  | "other";

export type TgMedia = {
  mime: string | null;
  size: number | null;
  name: string | null;
  width: number | null;
  height: number | null;
  /** Seconds. */
  duration: number | null;
  /** The file is already on the server (fetching the media URL is cheap). */
  downloaded: boolean;
};

export type TgMessage = {
  peerId: string;
  msgId: string;
  fromId: string | null;
  /** Sender display name (groups); null for 1:1 incoming = the chat title. */
  fromName: string | null;
  fromMe: boolean;
  ts: number;
  /** Caption for media; "" if none; service messages: a short description. */
  text: string;
  entities: TgEntity[];
  type: TgMessageType;
  media: TgMedia | null;
  replyToMsgId: string | null;
  /** Display name of the original sender, if forwarded. */
  forwardedFrom: string | null;
  editedAt: number | null;
  /** Deleted on Telegram: the text stays, shown in red with a "deleted" mark. */
  deletedAt: number | null;
  /** Outgoing only: sent = one tick, read = two. */
  status: "sent" | "read" | null;
  /** Echo of the clientId the portal sent it with. */
  clientId: string | null;
  /** Portal user who sent it (null = sent from the phone, or incoming). */
  sentBy: { id: number; name: string } | null;
};

export type TgChatKind = "user" | "group" | "channel";

export type TgLastMessage = {
  msgId: string;
  text: string;
  type: TgMessageType;
  fromMe: boolean;
  ts: number;
  deleted: boolean;
};

export type TgChat = {
  peerId: string;
  kind: TgChatKind;
  title: string;
  username: string | null;
  unreadCount: number;
  pinned: boolean;
  archived: boolean;
  /** GET /chats/:peerId/photo returns an image. */
  hasPhoto: boolean;
  lastMessageAt: number | null;
  lastMessage: TgLastMessage | null;
};

export type TgUnread = { total: number; chats: number };
export type TgSyncProgress = { active: boolean; done: number; total: number };

// Socket payloads.
export type TgStatusEvent = { status: TgStatus; account: TgAccount | null };
export type TgMessageEvent = { message: TgMessage };
export type TgChatsEvent = { chats: TgChat[] };

// ---------------------------------------------------------------- roles

/** Admins and operators use the Telegram inbox; viewers don't see it. */
export function canUseTelegram(role: Role | null | undefined): boolean {
  return role === "admin" || role === "operator";
}

// ---------------------------------------------------------------- REST

const BASE = "/api/telegram";
const enc = encodeURIComponent;

export function getTelegramConfig(): Promise<TgConfig> {
  return getJSON<TgConfig>(`${BASE}/config`, { noStore: true });
}

export function getPairingStatus(): Promise<TgPairing> {
  return getJSON<TgPairing>(`${BASE}/account/status`, { noStore: true });
}

export function startQrPairing(): Promise<TgPairing> {
  return postJSON<TgPairing>(`${BASE}/account/qr/start`, {});
}

export function startPhonePairing(phone: string): Promise<TgPairing> {
  return postJSON<TgPairing>(`${BASE}/account/phone/start`, { phone });
}

export function submitPhoneCode(code: string): Promise<TgPairing> {
  return postJSON<TgPairing>(`${BASE}/account/phone/code`, { code });
}

export function submitPassword(password: string): Promise<TgPairing> {
  return postJSON<TgPairing>(`${BASE}/account/password`, { password });
}

export function cancelPairing(): Promise<{ ok: true }> {
  return postJSON<{ ok: true }>(`${BASE}/account/cancel`, {});
}

/** One-time setup: the portal's app from my.telegram.org. Telegram checks it before it is saved. */
export function saveTelegramApp(apiId: string, apiHash: string): Promise<{ ok: true; apiId: number }> {
  return putJSON<{ ok: true; apiId: number }>(`${BASE}/account/app`, { apiId, apiHash });
}

/** Logs the portal out of the Telegram account. Chats stay saved. */
export function disconnectTelegram(): Promise<{ ok: true }> {
  return postJSON<{ ok: true }>(`${BASE}/account/disconnect`, {});
}

/** Deletes every stored Telegram chat and message (only while not connected). */
export function deleteTelegramData(
  confirmName: string,
): Promise<{ ok: true; deleted: { chats: number; messages: number } }> {
  return deleteJSON(`${BASE}/account/data`, { confirmName });
}

export function listTgChats(opts: { q?: string; limit?: number } = {}): Promise<{ chats: TgChat[] }> {
  const qs = new URLSearchParams();
  if (opts.q) qs.set("q", opts.q);
  if (opts.limit) qs.set("limit", String(opts.limit));
  const s = qs.toString();
  return getJSON<{ chats: TgChat[] }>(`${BASE}/chats${s ? `?${s}` : ""}`, { noStore: true });
}

export function listTgMessages(
  peerId: string,
  opts: { before?: string; limit?: number } = {},
): Promise<{ messages: TgMessage[]; hasMore: boolean }> {
  const qs = new URLSearchParams();
  if (opts.before) qs.set("before", opts.before);
  qs.set("limit", String(opts.limit ?? 50));
  return getJSON(`${BASE}/chats/${enc(peerId)}/messages?${qs.toString()}`, { noStore: true });
}

export function sendTgText(
  peerId: string,
  body: { text: string; replyTo?: string; clientId: string },
): Promise<{ message: TgMessage }> {
  return postJSON(`${BASE}/chats/${enc(peerId)}/send`, body);
}

export function sendTgMedia(
  peerId: string,
  input: { file: File; caption?: string; replyTo?: string; clientId: string; voice?: boolean },
  onProgress?: (pct: number) => void,
  onAbortRef?: (abort: () => void) => void,
): Promise<{ message: TgMessage }> {
  const form = new FormData();
  form.append("file", input.file, input.file.name);
  if (input.caption) form.append("caption", input.caption);
  if (input.replyTo) form.append("replyTo", input.replyTo);
  form.append("clientId", input.clientId);
  if (input.voice) form.append("voice", "1");
  return postFormWithProgress(`${BASE}/chats/${enc(peerId)}/send-media`, form, onProgress, onAbortRef);
}

export function editTgMessage(peerId: string, msgId: string, text: string): Promise<{ message: TgMessage }> {
  return patchJSON(`${BASE}/chats/${enc(peerId)}/messages/${enc(msgId)}`, { text });
}

/** Deletes for everyone; the row stays with `deletedAt`. */
export function deleteTgMessage(peerId: string, msgId: string): Promise<{ ok: true }> {
  return deleteJSON(`${BASE}/chats/${enc(peerId)}/messages/${enc(msgId)}`);
}

export function markTgRead(peerId: string): Promise<{ ok: true }> {
  return postJSON(`${BASE}/chats/${enc(peerId)}/read`, {});
}

export function getTgUnread(): Promise<TgUnread> {
  return getJSON<TgUnread>(`${BASE}/unread`, { noStore: true });
}

// ---------------------------------------------------------------- URLs

/** The file of a message (downloaded from Telegram on first request). */
export function tgMediaUrl(peerId: string, msgId: string, download = false): string {
  return `${API}${BASE}/chats/${enc(peerId)}/messages/${enc(msgId)}/media${download ? "?download=1" : ""}`;
}

/** The chat's profile photo (404 when it has none). */
export function tgPhotoUrl(peerId: string): string {
  return `${API}${BASE}/chats/${enc(peerId)}/photo`;
}

// ---------------------------------------------------------------- helpers

/** A uuid for an outgoing message, so its socket echo replaces the local bubble. */
export function newClientId(): string {
  const c = typeof globalThis !== "undefined" ? (globalThis.crypto as Crypto | undefined) : undefined;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === "function") c.getRandomValues(bytes);
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const ERROR_TEXT: Record<string, string> = {
  telegram_offline: "Telegram isn't connected right now.",
  bad_password: "Wrong password.",
  bad_code: "Wrong code.",
  too_large: "That file is too big to send on Telegram.",
  not_sender: "Only the person who sent this message can edit it.",
  disconnect_first: "Disconnect Telegram first.",
  confirm_mismatch: "That isn't the account name.",
};

/** User-facing text for a failed Telegram request. */
export function tgErrorText(e: unknown, fallback = "Something went wrong. Try again."): string {
  const err = e as { message?: string; body?: { code?: unknown; error?: unknown } } | null;
  const code = typeof err?.body?.code === "string" ? err.body.code : "";
  if (code && ERROR_TEXT[code]) return ERROR_TEXT[code];
  if (typeof err?.message === "string" && err.message) return err.message;
  return fallback;
}

/** The `.body.code` of a failed request, if any. */
export function tgErrorCode(e: unknown): string | null {
  const code = (e as { body?: { code?: unknown } } | null)?.body?.code;
  return typeof code === "string" ? code : null;
}

const TYPE_LABEL: Record<TgMessageType, string> = {
  text: "Message",
  photo: "📷 Photo",
  video: "🎥 Video",
  gif: "GIF",
  voice: "🎤 Voice message",
  audio: "🎵 Audio",
  document: "📄 Document",
  sticker: "Sticker",
  location: "📍 Location",
  contact: "👤 Contact",
  poll: "📊 Poll",
  service: "Service message",
  other: "Message",
};

/** "📷 Photo", "🎤 Voice message", …: what a message is when it has no text. */
export function tgTypeLabel(type: TgMessageType): string {
  return TYPE_LABEL[type] ?? "Message";
}

/** Chat-list time: 14:05 today, "Yesterday", a weekday this week, else a date. */
export function tgListTime(ts: number | null): string {
  if (!ts) return "";
  const d = new Date(ts);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const day = 86_400_000;
  if (ts >= startOfToday) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (ts >= startOfToday - day) return "Yesterday";
  if (ts >= startOfToday - 6 * day) return d.toLocaleDateString([], { weekday: "long" });
  return d.toLocaleDateString([], { day: "2-digit", month: "2-digit", year: "2-digit" });
}

/** Time inside a bubble: 14:05. */
export function tgBubbleTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** Date separator label: Today / Yesterday / 16 November 2026. */
export function tgDayLabel(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ts >= startOfToday) return "Today";
  if (ts >= startOfToday - 86_400_000) return "Yesterday";
  return d.toLocaleDateString([], {
    day: "numeric",
    month: "long",
    year: d.getFullYear() === now.getFullYear() ? undefined : "numeric",
  });
}

/** Local calendar day key, for date separators. */
export function tgDayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

export function formatBytes(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/** Up to two initials for an avatar placeholder. */
export function tgInitials(title: string): string {
  const words = title.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "?";
  const first = Array.from(words[0])[0] ?? "";
  const second = words.length > 1 ? Array.from(words[words.length - 1])[0] ?? "" : "";
  return (first + second).toUpperCase();
}

/** Pinned first, then the newest message first. */
export function sortTgChats(chats: TgChat[]): TgChat[] {
  return [...chats].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0);
  });
}

/** Merge changed chats (by peerId) into a list and re-sort. */
export function mergeTgChats(current: TgChat[], changed: TgChat[]): TgChat[] {
  if (changed.length === 0) return current;
  const byId = new Map(current.map((c) => [c.peerId, c] as const));
  for (const c of changed) byId.set(c.peerId, c);
  return sortTgChats(Array.from(byId.values()));
}
