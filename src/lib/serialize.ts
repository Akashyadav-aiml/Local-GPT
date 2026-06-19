/**
 * SERVER-ONLY pure mappers: SQLite row (snake_case, null-prototype, `unknown`
 * values) -> app domain types (camelCase, from "@/types").
 *
 * Rows returned by node:sqlite are null-prototype objects whose column values
 * are typed `unknown`, so every field is coerced defensively to satisfy strict
 * TypeScript (`noUncheckedIndexedAccess`). These functions never touch the DB;
 * they are the single place the storage shape is translated into the domain.
 */

import type {
  Attachment,
  AttachmentKind,
  Chat,
  GenerationStats,
  Message,
  Role,
  Settings,
} from "@/types";

/** A null-prototype row as produced by node:sqlite. */
export type DbRow = Record<string, unknown>;

function asString(value: unknown): string {
  return typeof value === "string" ? value : String(value ?? "");
}

function asNumber(value: unknown): number {
  return Number(value ?? 0);
}

function asRole(value: unknown): Role {
  return value === "assistant" || value === "system" ? value : "user";
}

function asAttachmentKind(value: unknown): AttachmentKind {
  return value === "image" ? "image" : "document";
}

/** Parse a stored JSON stats blob, tolerating null / malformed values. */
function parseStats(value: unknown): GenerationStats | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as GenerationStats;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** messages row -> Message. Transient flags (isStreaming/error) are never stored. */
export function toMessage(row: DbRow): Message {
  const model = row.model;
  return {
    id: asString(row.id),
    role: asRole(row.role),
    content: asString(row.content),
    model: typeof model === "string" ? model : undefined,
    createdAt: asNumber(row.created_at),
    stats: parseStats(row.stats),
  };
}

/** attachments row -> Attachment. data_url/text are NULL -> undefined. */
export function toAttachment(row: DbRow): Attachment {
  const dataUrl = row.data_url;
  const text = row.text;
  return {
    id: asString(row.id),
    kind: asAttachmentKind(row.kind),
    name: asString(row.name),
    mime: asString(row.mime),
    size: asNumber(row.size),
    dataUrl: typeof dataUrl === "string" ? dataUrl : undefined,
    text: typeof text === "string" ? text : undefined,
  };
}

/** conversations row + its already-mapped messages -> Chat. */
export function toConversation(row: DbRow, messages: Message[]): Chat {
  return {
    id: asString(row.id),
    title: asString(row.title),
    model: asString(row.model),
    pinned: asNumber(row.pinned) !== 0,
    messages,
    createdAt: asNumber(row.created_at),
    updatedAt: asNumber(row.updated_at),
  };
}

/** settings row -> Settings. */
export function toSettings(row: DbRow): Settings {
  return {
    temperature: asNumber(row.temperature),
    topP: asNumber(row.top_p),
    maxTokens: asNumber(row.max_tokens),
    selectedModel: asString(row.selected_model),
    systemPrompt: asString(row.system_prompt),
  };
}
