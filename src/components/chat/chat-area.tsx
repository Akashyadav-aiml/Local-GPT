"use client";

import { ModelSelector } from "@/components/models/model-selector";
import { Skeleton } from "@/components/ui/skeleton";
import { getCurrentChat, useChatStore, useHydrated } from "@/store";

import { ChatInput } from "./chat-input";
import { EmptyState } from "./empty-state";
import { MessageList } from "./message-list";

/** Top bar shown above the message list / empty state. */
function ChatHeader({ title }: { title: string | null }) {
  return (
    <header className="flex h-14 shrink-0 items-center gap-3 border-b border-border px-4 md:px-6">
      <div className="hidden md:block">
        <ModelSelector />
      </div>
      <h1 className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
        {title ?? "New Chat"}
      </h1>
    </header>
  );
}

/** Placeholder shown until the persisted chat store has rehydrated. */
function HydrationShell() {
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <header className="flex h-14 shrink-0 items-center gap-3 border-b border-border px-4 md:px-6">
        <Skeleton className="h-8 w-40" />
      </header>
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <div className="flex w-full max-w-3xl flex-col gap-6">
          <Skeleton className="h-20 w-full rounded-xl" />
          <Skeleton className="h-28 w-3/4 rounded-xl" />
          <Skeleton className="h-20 w-full rounded-xl" />
        </div>
      </div>
    </div>
  );
}

/**
 * The chat pane: header (model selector + title), the conversation (virtualized
 * list or empty state), and the pinned composer. Rendering of persisted data is
 * gated on hydration to avoid an SSR/client mismatch.
 */
export function ChatArea() {
  const hydrated = useHydrated();
  const currentChat = useChatStore(getCurrentChat);
  const messages = currentChat?.messages ?? [];
  const hasMessages = messages.length > 0;

  if (!hydrated) {
    return <HydrationShell />;
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-background">
      <ChatHeader title={currentChat?.title ?? null} />

      {hasMessages ? (
        <MessageList messages={messages} />
      ) : (
        <EmptyState />
      )}

      <ChatInput />
    </div>
  );
}
