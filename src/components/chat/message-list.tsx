"use client";

import { useCallback, useEffect, useMemo } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { AnimatePresence, motion } from "framer-motion";
import { ArrowDown } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useAutoScroll } from "@/hooks/use-auto-scroll";
import type { Message } from "@/types";
import { cn } from "@/utils";

import { MessageItem } from "./message-item";

export interface MessageListProps {
  messages: Message[];
}

/** Estimated row height (px) before real measurement kicks in. */
const ESTIMATED_ROW_HEIGHT = 140;

export function MessageList({ messages }: MessageListProps) {
  const { scrollRef, isPinned, scrollToBottom } =
    useAutoScroll<HTMLDivElement>([
      messages.length,
      // The streaming row mutates the last message's content length; tracking it
      // re-pins to the bottom as tokens arrive (when the user is pinned).
      messages[messages.length - 1]?.content.length ?? 0,
    ]);

  // Index of the last assistant message, so MessageItem can enable regenerate.
  const lastAssistantIndex = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === "assistant") return i;
    }
    return -1;
  }, [messages]);

  const virtualizer = useVirtualizer({
    count: messages.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ESTIMATED_ROW_HEIGHT,
    overscan: 6,
    getItemKey: (index) => messages[index]?.id ?? index,
  });

  const virtualItems = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();

  // Re-measure when the streaming row's content grows so the spacer stays exact.
  const lastContentLength = messages[messages.length - 1]?.content.length ?? 0;
  useEffect(() => {
    virtualizer.measure();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastContentLength, messages.length]);

  const measureElement = virtualizer.measureElement;
  const handleScrollToBottom = useCallback(() => {
    scrollToBottom("smooth");
  }, [scrollToBottom]);

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={scrollRef}
        className="scrollbar-thin h-full overflow-y-auto"
        role="log"
        aria-live="polite"
        aria-label="Conversation"
      >
        <div
          className="relative w-full"
          style={{ height: `${totalSize}px` }}
        >
          {virtualItems.map((virtualItem) => {
            const message = messages[virtualItem.index];
            if (!message) return null;
            return (
              <div
                key={virtualItem.key}
                data-index={virtualItem.index}
                ref={measureElement}
                className="absolute left-0 top-0 w-full"
                style={{
                  transform: `translateY(${virtualItem.start}px)`,
                }}
              >
                <MessageItem
                  message={message}
                  isLastAssistant={virtualItem.index === lastAssistantIndex}
                />
              </div>
            );
          })}
        </div>
      </div>

      <AnimatePresence>
        {!isPinned ? (
          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 8 }}
            transition={{ duration: 0.15 }}
            className="pointer-events-none absolute inset-x-0 bottom-4 flex justify-center"
          >
            <Button
              type="button"
              variant="outline"
              size="icon"
              className={cn(
                "pointer-events-auto h-9 w-9 rounded-full shadow-md",
                "bg-background/95 backdrop-blur",
              )}
              onClick={handleScrollToBottom}
              aria-label="Scroll to latest message"
            >
              <ArrowDown className="h-4 w-4" />
            </Button>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}
