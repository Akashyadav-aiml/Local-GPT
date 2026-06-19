"use client";

import { useEffect } from "react";

import { ThemeProvider } from "@/components/theme-provider";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useChatStore, useModelStore, useSettingsStore } from "@/store";

/**
 * App-wide client providers.
 *
 * - Wraps the tree in next-themes `ThemeProvider` (class strategy, system
 *   default) and renders the global Sonner `Toaster` + a global TooltipProvider.
 * - On mount, bootstraps every DB-backed store from the SQLite API in a
 *   deliberate order: settings first, then the model list (which reconciles the
 *   selected model), then conversations (so the one-time localStorage→DB
 *   migration can resolve a model), and finally the recurring health poller.
 *
 * All chat history and settings live in server-side SQLite — there is no
 * localStorage persistence.
 */
export function Providers({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    const { loadSettings } = useSettingsStore.getState();
    const { loadModels, checkHealth, startHealthPolling } =
      useModelStore.getState();
    const { loadConversations } = useChatStore.getState();

    let stopPolling: (() => void) | undefined;
    let cancelled = false;

    void (async () => {
      // Settings + models first so `selectedModel` is resolved before the
      // conversation load (the legacy migration needs a model to import with).
      await loadSettings();
      if (cancelled) return;
      await loadModels();
      if (cancelled) return;
      void checkHealth();
      await loadConversations();
      if (cancelled) return;
      stopPolling = startHealthPolling();
    })();

    return () => {
      cancelled = true;
      stopPolling?.();
    };
  }, []);

  return (
    <ThemeProvider
      attribute="class"
      defaultTheme="system"
      enableSystem
      disableTransitionOnChange
    >
      <TooltipProvider delayDuration={200}>
        {children}
        <Toaster />
      </TooltipProvider>
    </ThemeProvider>
  );
}
