"use client";

import { create } from "zustand";

import { checkHealth, listModels } from "@/services/ollama";
import type { HealthStatus, ModelInfo } from "@/types";

import { useSettingsStore } from "./settings-store";

/** How often the health poller pings the daemon, in milliseconds. */
const HEALTH_POLL_INTERVAL_MS = 15_000;

export interface ModelStoreState {
  models: ModelInfo[];
  health: HealthStatus;
  isLoading: boolean;
  error: string | null;
}

export interface ModelStoreActions {
  /** Fetch the model list and reconcile the active model selection. */
  loadModels: () => Promise<void>;
  /** One-off health check. */
  checkHealth: () => Promise<void>;
  /**
   * Begin polling health every 15s (runs once immediately). Keeps polling so
   * health auto-recovers when Ollama comes back. Returns a cleanup function.
   */
  startHealthPolling: () => () => void;
}

export type ModelStore = ModelStoreState & ModelStoreActions;

export const useModelStore = create<ModelStore>()((set, get) => ({
  models: [],
  health: "checking",
  isLoading: false,
  error: null,

  loadModels: async () => {
    set({ isLoading: true, error: null });
    try {
      const models = await listModels();
      set({ models, isLoading: false, error: null });

      // Reconcile the active model: if none is set or it's no longer present,
      // fall back to the first available (or any) model.
      const settings = useSettingsStore.getState();
      const selected = settings.settings.selectedModel;
      const stillValid =
        selected !== "" && models.some((m) => m.id === selected);
      if (!stillValid) {
        const firstAvailable =
          models.find((m) => m.status === "available") ?? models[0];
        if (firstAvailable) {
          settings.setSelectedModel(firstAvailable.id);
        }
      }
    } catch (err) {
      set({
        isLoading: false,
        error:
          err instanceof Error ? err.message : "Failed to load models.",
      });
    }
  },

  checkHealth: async () => {
    try {
      const status = await checkHealth();
      set({ health: status });
    } catch {
      set({ health: "offline" });
    }
  },

  startHealthPolling: () => {
    let cancelled = false;

    const tick = () => {
      if (cancelled) return;
      void get().checkHealth();
    };

    tick();
    const interval = setInterval(tick, HEALTH_POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  },
}));
