"use client";

import { motion } from "framer-motion";

import { cn } from "@/utils";

const DOTS = [0, 1, 2] as const;

export interface StreamingIndicatorProps {
  className?: string;
}

/**
 * Three softly bouncing dots shown in an assistant row before the first token
 * arrives. Purely decorative, so it is hidden from assistive tech via a
 * descriptive aria-label on the wrapper.
 */
export function StreamingIndicator({ className }: StreamingIndicatorProps) {
  return (
    <div
      className={cn("flex items-center gap-1 py-1", className)}
      role="status"
      aria-label="Assistant is thinking"
    >
      {DOTS.map((i) => (
        <motion.span
          key={i}
          className="block h-2 w-2 rounded-full bg-muted-foreground/60"
          animate={{ y: [0, -4, 0], opacity: [0.4, 1, 0.4] }}
          transition={{
            duration: 0.9,
            repeat: Infinity,
            ease: "easeInOut",
            delay: i * 0.15,
          }}
        />
      ))}
    </div>
  );
}
