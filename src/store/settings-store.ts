"use client";

import { create } from "zustand";

import { fetchSettings, patchSettings } from "@/lib/api-client";
import { DEFAULT_SETTINGS, type Settings } from "@/types";

export interface SettingsStoreState {
  settings: Settings;
  /** True once the settings singleton has been loaded from the server. */
  loaded: boolean;
}

export interface SettingsStoreActions {
  /** Fetch the settings singleton from the server (upserts defaults if absent). */
  loadSettings: () => Promise<void>;
  /** Optimistically merge a partial patch, then persist it to the server. */
  updateSettings: (patch: Partial<Settings>) => void;
  /** Convenience setter for the active model. */
  setSelectedModel: (id: string) => void;
  /** Restore all settings to their defaults (locally + on the server). */
  reset: () => void;
}

export type SettingsStore = SettingsStoreState & SettingsStoreActions;

export const useSettingsStore = create<SettingsStore>()((set, get) => ({
  settings: { ...DEFAULT_SETTINGS },
  loaded: false,

  loadSettings: async () => {
    try {
      const settings = await fetchSettings();
      set({ settings, loaded: true });
    } catch {
      // Fall back to defaults but mark loaded so the UI isn't stuck.
      set({ loaded: true });
    }
  },

  updateSettings: (patch) => {
    // Optimistic local merge, then fire-and-forget persistence.
    const next: Settings = { ...get().settings, ...patch };
    set({ settings: next });
    void patchSettings(patch).then(
      (server) => set({ settings: server }),
      () => {
        // Keep the optimistic value on failure; nothing else to do.
      },
    );
  },

  setSelectedModel: (id) => {
    get().updateSettings({ selectedModel: id });
  },

  reset: () => {
    set({ settings: { ...DEFAULT_SETTINGS } });
    void patchSettings({ ...DEFAULT_SETTINGS }).then(
      (server) => set({ settings: server }),
      () => {},
    );
  },
}));
