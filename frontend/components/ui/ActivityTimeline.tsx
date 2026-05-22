"use client";
import clsx from "clsx";
import { motion } from "framer-motion";
import type { LucideIcon } from "lucide-react";

export type TimelineItem = {
  id: string | number;
  icon: LucideIcon;
  title: string;
  description?: string;
  time: string;
  tone?: "default" | "success" | "warning" | "danger" | "accent";
};

const TONE_BG: Record<NonNullable<TimelineItem["tone"]>, string> = {
  default: "bg-bg-elevated text-text-tertiary",
  success: "bg-status-online/10 text-status-online",
  warning: "bg-text-accent/10 text-text-accent",
  danger: "bg-status-offline/10 text-status-offline",
  accent: "bg-text-accent/10 text-text-accent",
};

export function ActivityTimeline({ items }: { items: TimelineItem[] }) {
  return (
    <ol className="relative space-y-3">
      <div
        aria-hidden
        className="absolute left-[19px] top-2 bottom-2 w-px bg-border-subtle"
      />
      {items.map((it, idx) => {
        const Icon = it.icon;
        return (
          <motion.li
            key={it.id}
            initial={{ opacity: 0, x: -6 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ duration: 0.2, delay: idx * 0.03 }}
            className="relative flex items-start gap-3 pl-1"
          >
            <div
              className={clsx(
                "relative z-10 w-10 h-10 rounded-full flex items-center justify-center border border-border-subtle shrink-0",
                TONE_BG[it.tone || "default"],
              )}
            >
              <Icon size={16} strokeWidth={2} />
            </div>
            <div className="flex-1 min-w-0 pt-1">
              <div className="text-sm font-medium text-text-primary leading-tight">{it.title}</div>
              {it.description && (
                <div className="text-xs text-text-tertiary mt-0.5 truncate">{it.description}</div>
              )}
            </div>
            <div className="text-xs text-text-tertiary whitespace-nowrap pt-1">{it.time}</div>
          </motion.li>
        );
      })}
    </ol>
  );
}
