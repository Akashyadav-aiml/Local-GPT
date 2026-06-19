/**
 * Typed fetch wrappers for the DB-backed REST API under `/api`.
 *
 * This is a plain, client-safe module (no React, no browser-only globals at
 * import time) so it can be imported from stores and components alike. Every
 * call parses JSON and throws an Error carrying the server's `{error}` message
 * (falling back to the HTTP status text) when the response is not ok.
 */

import { nanoid } from "nanoid";

import type {
  Attachment,
  Chat,
  GenerationStats,
  Message,
  Role,
  Settings,
} from "@/types";

// ---------------------------------------------------------------------------
// Wire payloads (request/response shapes for the message endpoints)
// ---------------------------------------------------------------------------

/** A message as accepted by `POST /api/conversations/:id/messages`. */
export interface MessageInput {
  id: string;
  role: Role;
  content: string;
  model?: string;
  stats?: GenerationStats;
  /** Files attached to this (user) message; persisted server-side. */
  attachments?: Attachment[];
  createdAt: number;
}

/** Patch body for `PATCH /api/conversations/:id/messages/:messageId`. */
export interface MessagePatch {
  content?: string;
  model?: string;
  stats?: GenerationStats;
}

/** Body for `POST /api/conversations`. */
export interface CreateConversationInput {
  model: string;
  title?: string;
  id?: string;
}

// ---------------------------------------------------------------------------
// Internal fetch helper
// ---------------------------------------------------------------------------

/**
 * Perform a fetch against the API and parse the JSON body. Throws an Error with
 * the server-provided `{error}` message (or status text) on a non-ok response.
 */
async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
  });

  if (!response.ok) {
    let message = response.statusText || `Request failed (${response.status})`;
    try {
      const body = (await response.json()) as { error?: unknown };
      if (typeof body.error === "string" && body.error) message = body.error;
    } catch {
      // Non-JSON error body; keep the status-based message.
    }
    throw new Error(message);
  }

  return (await response.json()) as T;
}

// ---------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------

/** GET the full conversation list (each chat carries its ordered messages). */
export function fetchConversations(): Promise<Chat[]> {
  return request<Chat[]>("/api/conversations");
}

/** Create a conversation; returns the created Chat (with empty messages). */
export function createConversation(
  input: CreateConversationInput,
): Promise<Chat> {
  return request<Chat>("/api/conversations", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

/** Rename a conversation; returns the updated Chat. */
export function renameConversation(id: string, title: string): Promise<Chat> {
  return request<Chat>(`/api/conversations/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify({ title }),
  });
}

/** Pin or unpin a conversation; returns the updated Chat. */
export function setConversationPinned(
  id: string,
  pinned: boolean,
): Promise<Chat> {
  return request<Chat>(`/api/conversations/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify({ pinned }),
  });
}

/** Delete a conversation (cascades to its messages). */
export function deleteConversation(id: string): Promise<{ ok: true }> {
  return request<{ ok: true }>(`/api/conversations/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/** Append messages to a conversation atomically; returns the inserted rows. */
export function appendMessages(
  id: string,
  messages: MessageInput[],
): Promise<Message[]> {
  return request<Message[]>(
    `/api/conversations/${encodeURIComponent(id)}/messages`,
    {
      method: "POST",
      body: JSON.stringify({ messages }),
    },
  );
}

/** Patch a single message's fields; returns the updated Message. */
export function patchMessage(
  id: string,
  messageId: string,
  patch: MessagePatch,
): Promise<Message> {
  return request<Message>(
    `/api/conversations/${encodeURIComponent(id)}/messages/${encodeURIComponent(
      messageId,
    )}`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
  );
}

/** Delete a single message. */
export function deleteMessage(
  id: string,
  messageId: string,
): Promise<{ ok: true }> {
  return request<{ ok: true }>(
    `/api/conversations/${encodeURIComponent(id)}/messages/${encodeURIComponent(
      messageId,
    )}`,
    { method: "DELETE" },
  );
}

// ---------------------------------------------------------------------------
// Attachments (document extraction)
// ---------------------------------------------------------------------------

/** Server response from `POST /api/extract` (documents only). */
interface ExtractResponse {
  kind: "document";
  name: string;
  mime: string;
  size: number;
  text: string;
}

/**
 * Upload a document to `POST /api/extract` (multipart, field name "file") and
 * return a ready-to-use document {@link Attachment} with the extracted text.
 * Images are never sent here — they are encoded client-side. Throws an Error
 * carrying the server's `{error}` message on a non-ok response.
 */
export async function extractDocument(file: File): Promise<Attachment> {
  const form = new FormData();
  form.append("file", file);

  const response = await fetch("/api/extract", {
    method: "POST",
    body: form,
  });

  if (!response.ok) {
    let message = response.statusText || `Request failed (${response.status})`;
    try {
      const body = (await response.json()) as { error?: unknown };
      if (typeof body.error === "string" && body.error) message = body.error;
    } catch {
      // Non-JSON error body; keep the status-based message.
    }
    throw new Error(message);
  }

  const data = (await response.json()) as ExtractResponse;
  return {
    id: nanoid(),
    kind: "document",
    name: data.name,
    mime: data.mime,
    size: data.size,
    text: data.text,
  };
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/** GET the settings singleton (server upserts defaults if absent). */
export function fetchSettings(): Promise<Settings> {
  return request<Settings>("/api/settings");
}

/** Patch settings; returns the full updated Settings. */
export function patchSettings(patch: Partial<Settings>): Promise<Settings> {
  return request<Settings>("/api/settings", {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}
