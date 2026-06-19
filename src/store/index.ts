"use client";

import { useChatStore } from "./chat-store";

export { useChatStore, getCurrentChat } from "./chat-store";
export type {
  ChatStore,
  ChatStoreState,
  ChatStoreActions,
} from "./chat-store";

export { useSettingsStore } from "./settings-store";
export type {
  SettingsStore,
  SettingsStoreState,
  SettingsStoreActions,
} from "./settings-store";

export { useModelStore } from "./model-store";
export type {
  ModelStore,
  ModelStoreState,
  ModelStoreActions,
} from "./model-store";

/**
 * Returns the chat store's `loaded` flag — `true` once the conversation list
 * has been fetched from the server-side database. Client components gate
 * rendering of persisted data on this so they show skeletons until the DB load
 * completes (and the server/first-client render stays consistent).
 *
 * The actual data bootstrap (settings → models → conversations, in order) is
 * owned by `Providers`, so this hook is a pure selector with no side effects.
 */
export function useHydrated(): boolean {
  return useChatStore((s) => s.loaded);
}
