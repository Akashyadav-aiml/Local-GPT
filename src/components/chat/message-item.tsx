"use client";

import { memo, useCallback, useMemo } from "react";
import { AlertCircle, RotateCcw, Sparkles, User } from "lucide-react";

import { MarkdownRenderer } from "@/components/markdown/markdown-renderer";
import { Button } from "@/components/ui/button";
import { useChatStore } from "@/store";
import type { GenerationStats, Message } from "@/types";
import { cn } from "@/utils";

import { MessageActions } from "./message-actions";
import { MessageAttachments } from "./message-attachments";
import { StreamingIndicator } from "./streaming-indicator";

export interface MessageItemProps {
  message: Message;
  /** True if this is the last assistant message in the conversation. */
  isLastAssistant: boolean;
}

/** Build a compact, human-readable stats line (e.g. "42 tok · 28.1 tok/s"). */
function formatStats(stats: GenerationStats | undefined): string | null {
  if (!stats) return null;
  const parts: string[] = [];
  if (typeof stats.evalCount === "number" && stats.evalCount > 0) {
    parts.push(`${stats.evalCount} tok`);
  }
  if (
    typeof stats.tokensPerSecond === "number" &&
    Number.isFinite(stats.tokensPerSecond) &&
    stats.tokensPerSecond > 0
  ) {
    parts.push(`${stats.tokensPerSecond.toFixed(1)} tok/s`);
  }
  if (
    typeof stats.totalDurationMs === "number" &&
    stats.totalDurationMs > 0
  ) {
    parts.push(`${(stats.totalDurationMs / 1000).toFixed(1)}s`);
  }
  return parts.length ? parts.join(" · ") : null;
}

function MessageItemBase({ message, isLastAssistant }: MessageItemProps) {
  const retryLast = useChatStore((s) => s.retryLast);

  const isUser = message.role === "user";
  const isAssistant = message.role === "assistant";
  const isStreaming = message.isStreaming === true;
  const hasContent = message.content.length > 0;

  const statsLine = useMemo(
    () => (isAssistant ? formatStats(message.stats) : null),
    [isAssistant, message.stats],
  );

  const handleRetry = useCallback(() => {
    void retryLast();
  }, [retryLast]);

  return (
    <div
      className={cn(
        "group/message w-full",
        isAssistant && "bg-muted/40",
      )}
      data-role={message.role}
    >
      <div className="mx-auto flex w-full max-w-3xl gap-4 px-4 py-5 md:px-6">
        {/* Avatar */}
        <div
          className={cn(
            "flex h-8 w-8 shrink-0 select-none items-center justify-center rounded-md text-xs font-medium",
            isUser
              ? "bg-primary text-primary-foreground"
              : "bg-foreground/5 text-foreground ring-1 ring-border",
          )}
          aria-hidden="true"
        >
          {isUser ? (
            <User className="h-4 w-4" />
          ) : (
            <Sparkles className="h-4 w-4" />
          )}
        </div>

        {/* Body */}
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="text-xs font-semibold text-muted-foreground">
            {isUser ? "You" : "Assistant"}
          </div>

          {/* Attachments (user messages) */}
          {isUser && message.attachments && message.attachments.length > 0 ? (
            <MessageAttachments
              attachments={message.attachments}
              className="mt-1"
            />
          ) : null}

          {/* Content */}
          {isUser ? (
            hasContent ? (
              <p className="whitespace-pre-wrap break-words text-sm leading-7 text-foreground">
                {message.content}
              </p>
            ) : null
          ) : (
            <div className="min-w-0 text-sm leading-7">
              {isStreaming && !hasContent ? (
                <StreamingIndicator />
              ) : (
                <div
                  className={cn(
                    isStreaming && hasContent && "streaming-cursor",
                  )}
                >
                  <MarkdownRenderer content={message.content} />
                </div>
              )}
            </div>
          )}

          {/* Error row + retry */}
          {message.error ? (
            <div
              className="mt-2 flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
              role="alert"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <div className="flex-1 break-words">{message.error}</div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 shrink-0 gap-1.5 border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive"
                onClick={handleRetry}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Retry
              </Button>
            </div>
          ) : null}

          {/* Footer: stats + hover actions */}
          {!isStreaming && hasContent ? (
            <div className="mt-1 flex min-h-7 items-center gap-3">
              <div className="opacity-0 transition-opacity focus-within:opacity-100 group-hover/message:opacity-100">
                <MessageActions
                  content={message.content}
                  isLastAssistant={isAssistant && isLastAssistant}
                />
              </div>
              {statsLine ? (
                <span className="select-none text-xs text-muted-foreground/70">
                  {statsLine}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * A single chat row. Memoized so that while one message streams, only its own
 * row re-renders (the rest keep their previous props by reference).
 */
export const MessageItem = memo(MessageItemBase);
MessageItem.displayName = "MessageItem";
