"use client";

import { useMemo } from "react";

import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useModelStore } from "@/store";
import type { HealthStatus } from "@/types";
import { cn } from "@/utils";

interface HealthMeta {
  label: string;
  /** Dot color classes. */
  dot: string;
  /** Whether the dot should pulse (used while checking). */
  pulse: boolean;
  /** Tooltip helper copy. */
  hint: string;
}

const HEALTH_META: Record<HealthStatus, HealthMeta> = {
  online: {
    label: "Online",
    dot: "bg-emerald-500",
    pulse: false,
    hint: "Ollama is reachable.",
  },
  offline: {
    label: "Offline",
    dot: "bg-red-500",
    pulse: false,
    hint: "Can't reach Ollama. Is the daemon running on :11434?",
  },
  checking: {
    label: "Checking",
    dot: "bg-amber-500",
    pulse: true,
    hint: "Checking the Ollama connection…",
  },
};

interface HealthIndicatorProps {
  /** Hide the text label and show only the dot (useful in tight spaces). */
  compact?: boolean;
  className?: string;
}

/**
 * A colored status dot + label reflecting the live Ollama connection health.
 * Reads {@link useModelStore} directly so it can be dropped in anywhere with no
 * props. online=green, offline=red, checking=amber (pulsing).
 */
export function HealthIndicator({ compact = false, className }: HealthIndicatorProps) {
  const health = useModelStore((s) => s.health);
  const meta = useMemo(() => HEALTH_META[health], [health]);

  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            className={cn(
              "inline-flex items-center gap-2 text-xs text-muted-foreground",
              className,
            )}
            role="status"
            aria-live="polite"
            aria-label={`Ollama status: ${meta.label}`}
          >
            <span className="relative flex h-2.5 w-2.5">
              {meta.pulse ? (
                <span
                  className={cn(
                    "absolute inline-flex h-full w-full animate-ping rounded-full opacity-75",
                    meta.dot,
                  )}
                />
              ) : null}
              <span
                className={cn(
                  "relative inline-flex h-2.5 w-2.5 rounded-full",
                  meta.dot,
                )}
              />
            </span>
            {compact ? null : (
              <span className="font-medium text-foreground">{meta.label}</span>
            )}
          </span>
        </TooltipTrigger>
        <TooltipContent>{meta.hint}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
