"use client";

import { useCallback } from "react";
import { Plus } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useChatStore } from "@/store";

/**
 * Full-width "New chat" button. Lazily starts a new conversation (the store
 * only clears the current selection — a Chat is materialized on first send).
 *
 * Accepts an optional `onAfter` callback so a mobile Sheet can close itself
 * once a new chat has been requested.
 */
export interface NewChatButtonProps {
  onAfter?: () => void;
}

export function NewChatButton({ onAfter }: NewChatButtonProps) {
  const newChat = useChatStore((state) => state.newChat);

  const handleClick = useCallback(() => {
    newChat();
    onAfter?.();
  }, [newChat, onAfter]);

  return (
    <Button
      type="button"
      variant="outline"
      onClick={handleClick}
      aria-label="Start a new chat"
      className="w-full justify-start gap-2 border-sidebar-border bg-sidebar-accent/40 text-sidebar-foreground shadow-none hover:bg-sidebar-accent"
    >
      <Plus className="size-4" aria-hidden="true" />
      <span className="truncate">New chat</span>
    </Button>
  );
}
