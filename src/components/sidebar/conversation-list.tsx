"use client";

import { useMemo } from "react";
import { AnimatePresence, motion } from "framer-motion";

import { Skeleton } from "@/components/ui/skeleton";
import { useChatStore, useHydrated } from "@/store";
import type { Chat } from "@/types";
import { relativeDateGroup } from "@/utils";

import { ConversationItem } from "./conversation-item";

export interface ConversationListProps {
  /** Forwarded to each row so a mobile Sheet can close on selection. */
  onSelect?: () => void;
}

/** Ordered date buckets, matching the ChatGPT sidebar grouping. */
const GROUP_ORDER = [
  "Today",
  "Yesterday",
  "Previous 7 days",
  "Previous 30 days",
  "Older",
] as const;

interface ConversationGroup {
  label: string;
  chats: Chat[];
}

export function ConversationList({ onSelect }: ConversationListProps) {
  const hydrated = useHydrated();
  const chats = useChatStore((state) => state.chats);
  const searchQuery = useChatStore((state) => state.searchQuery);

  const sections = useMemo<ConversationGroup[]>(() => {
    const query = searchQuery.trim().toLowerCase();

    const filtered = query
      ? chats.filter((chat) => chat.title.toLowerCase().includes(query))
      : chats;

    // Pinned chats float to the top in their own section, newest-first.
    const pinned = filtered
      .filter((chat) => chat.pinned)
      .sort((a, b) => b.updatedAt - a.updatedAt);

    // Everything else is date-grouped like the ChatGPT sidebar.
    const regular = filtered
      .filter((chat) => !chat.pinned)
      .sort((a, b) => b.updatedAt - a.updatedAt);

    const buckets = new Map<string, Chat[]>();
    for (const chat of regular) {
      const label = relativeDateGroup(chat.updatedAt);
      const existing = buckets.get(label);
      if (existing) {
        existing.push(chat);
      } else {
        buckets.set(label, [chat]);
      }
    }

    const ordered: ConversationGroup[] = [];
    if (pinned.length > 0) {
      ordered.push({ label: "Pinned", chats: pinned });
    }
    for (const label of GROUP_ORDER) {
      const groupChats = buckets.get(label);
      if (groupChats && groupChats.length > 0) {
        ordered.push({ label, chats: groupChats });
      }
    }
    return ordered;
  }, [chats, searchQuery]);

  // Before rehydration, render placeholders so SSR markup stays stable.
  if (!hydrated) {
    return (
      <div
        className="flex flex-col gap-1.5 px-2 py-2"
        aria-hidden="true"
        data-testid="conversation-list-skeleton"
      >
        {Array.from({ length: 6 }).map((_, index) => (
          <Skeleton
            key={index}
            className="h-9 w-full rounded-md bg-sidebar-accent/60"
          />
        ))}
      </div>
    );
  }

  if (chats.length === 0) {
    return (
      <p className="px-3 py-6 text-center text-sm text-muted-foreground">
        No chats yet
      </p>
    );
  }

  if (sections.length === 0) {
    return (
      <p className="px-3 py-6 text-center text-sm text-muted-foreground">
        No chats match your search
      </p>
    );
  }

  return (
    <nav aria-label="Conversation history" className="px-2 py-2">
      {sections.map((group) => (
        <section key={group.label} className="mb-2 last:mb-0">
          <h2 className="px-2 pb-1 pt-2 text-xs font-medium text-muted-foreground">
            {group.label}
          </h2>
          <ul className="flex flex-col gap-0.5">
            <AnimatePresence initial={false}>
              {group.chats.map((chat) => (
                <motion.li
                  key={chat.id}
                  layout
                  initial={{ opacity: 0, y: -4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, height: 0, marginTop: 0 }}
                  transition={{ duration: 0.15, ease: "easeOut" }}
                >
                  <ConversationItem chat={chat} onSelect={onSelect} />
                </motion.li>
              ))}
            </AnimatePresence>
          </ul>
        </section>
      ))}
    </nav>
  );
}
