"use client";

import { memo, useCallback } from "react";
import { Check, Copy, RefreshCw } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import { useChatStore } from "@/store";
import { cn } from "@/utils";

export interface MessageActionsProps {
  /** The raw message content to copy. */
  content: string;
  /** Whether this is the last assistant message (enables regenerate). */
  isLastAssistant: boolean;
  className?: string;
}

/**
 * Hover-revealed actions for a message row: copy always, plus regenerate for the
 * final assistant turn. Disabled while a generation is in flight to avoid
 * overlapping streams.
 */
function MessageActionsBase({
  content,
  isLastAssistant,
  className,
}: MessageActionsProps) {
  const { copied, copy } = useCopyToClipboard();
  const isStreaming = useChatStore((s) => s.isStreaming);
  const regenerate = useChatStore((s) => s.regenerate);

  const handleCopy = useCallback(() => {
    void copy(content).then(() => {
      toast.success("Copied to clipboard");
    });
  }, [copy, content]);

  const handleRegenerate = useCallback(() => {
    void regenerate();
  }, [regenerate]);

  return (
    <div className={cn("flex items-center gap-0.5", className)}>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-7 w-7 text-muted-foreground hover:text-foreground"
            onClick={handleCopy}
            aria-label={copied ? "Copied" : "Copy message"}
          >
            {copied ? (
              <Check className="text-emerald-500" />
            ) : (
              <Copy />
            )}
          </Button>
        </TooltipTrigger>
        <TooltipContent>{copied ? "Copied" : "Copy"}</TooltipContent>
      </Tooltip>

      {isLastAssistant ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-7 w-7 text-muted-foreground hover:text-foreground"
              onClick={handleRegenerate}
              disabled={isStreaming}
              aria-label="Regenerate response"
            >
              <RefreshCw />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Regenerate</TooltipContent>
        </Tooltip>
      ) : null}
    </div>
  );
}

export const MessageActions = memo(MessageActionsBase);
MessageActions.displayName = "MessageActions";
