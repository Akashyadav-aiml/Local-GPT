// Unsent composer text per chat, like WhatsApp Web's drafts: what you typed in
// a chat stays when you open another one, comes back when you return, and the
// chat list shows "Draft: …" in place of the last message.
//
// Kept per portal user in this browser's localStorage (WhatsApp Web keeps
// drafts on the device too); nothing is sent to the server. The composer
// (ChatPanel) writes, the chat list (ChatList) reads through useDrafts, and a
// change made in another tab arrives through the `storage` event.

import { useSyncExternalStore } from "react";

import type { MentionUser } from "@/lib/mentions";

export type Draft = {
  text: string;
  /** Participants @-tagged in the text (same shape the composer tracks). */
  mentions: MentionUser[];
  ts: number;
};
type DraftMap = Record<string, Draft>;

const PREFIX = "wa-drafts:v1:";
const MAX_DRAFTS = 300;
const MAX_TEXT = 20_000;
const EMPTY: DraftMap = Object.freeze({}) as DraftMap;

let cache: { userId: number; map: DraftMap } | null = null;
const listeners = new Set<() => void>();

function storageKey(userId: number) {
  return `${PREFIX}${userId}`;
}

function load(userId: number): DraftMap {
  if (cache?.userId === userId) return cache.map;
  let map: DraftMap = EMPTY;
  try {
    const raw = window.localStorage.getItem(storageKey(userId));
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === "object") map = parsed as DraftMap;
  } catch {
    // Private mode or a corrupt value: start empty rather than break the composer.
  }
  cache = { userId, map };
  return map;
}

function emit() {
  for (const l of listeners) l();
}

/** The saved draft for this chat, or null. */
export function getDraft(userId: number, chatId: string): Draft | null {
  if (typeof window === "undefined") return null;
  return load(userId)[chatId] ?? null;
}

/** Save the composer's text for a chat; blank text deletes the draft. */
export function saveDraft(userId: number, chatId: string, text: string, mentions: MentionUser[]) {
  if (typeof window === "undefined") return;
  const current = load(userId);
  const blank = !text.trim();
  if (blank && !current[chatId]) return;
  const saved = current[chatId];
  if (!blank && saved?.text === text && JSON.stringify(saved.mentions) === JSON.stringify(mentions)) return;
  const next: DraftMap = { ...current };
  if (blank) {
    delete next[chatId];
  } else {
    next[chatId] = { text: text.slice(0, MAX_TEXT), mentions, ts: Date.now() };
    // Keep the newest drafts only, so the stored value stays small.
    const ids = Object.keys(next);
    if (ids.length > MAX_DRAFTS) {
      ids.sort((a, b) => next[a].ts - next[b].ts);
      for (const id of ids.slice(0, ids.length - MAX_DRAFTS)) delete next[id];
    }
  }
  cache = { userId, map: next };
  try {
    window.localStorage.setItem(storageKey(userId), JSON.stringify(next));
  } catch {
    // Quota or private mode: the draft still lives in memory for this tab.
  }
  emit();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const onStorage = (e: StorageEvent) => {
    if (e.key && e.key.startsWith(PREFIX)) {
      cache = null;
      emit();
    }
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

/** Every draft of this user, keyed by chat id; re-renders when one changes. */
export function useDrafts(userId: number | null | undefined): DraftMap {
  return useSyncExternalStore(
    subscribe,
    () => (userId == null ? EMPTY : load(userId)),
    () => EMPTY
  );
}
