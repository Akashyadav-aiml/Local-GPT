"use client";
import clsx from "clsx";
import { ArrowDownRight, ArrowUpRight, type LucideIcon } from "lucide-react";
import { motion } from "framer-motion";

export function StatCard({
  label,
  value,
  delta,
  icon: Icon,
  hint,
}: {
  label: string;
  value: string | number;
  delta?: { value: number; suffix?: string };
  icon?: LucideIcon;
  hint?: string;
}) {
  const trend = delta ? (delta.value >= 0 ? "up" : "down") : null;
  const TrendIcon = trend === "up" ? ArrowUpRight : ArrowDownRight;

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.25, ease: "easeOut" }}
      className="bg-bg-surface border border-border-subtle rounded-xl p-5"
    >
      <div className="flex items-start justify-between mb-3">
        <div className="text-xs font-semibold uppercase tracking-wider text-text-tertiary">
          {label}
        </div>
        {Icon && (
          <div className="w-9 h-9 rounded-lg bg-bg-elevated flex items-center justify-center">
            <Icon size={16} className="text-text-accent" strokeWidth={2} />
          </div>
        )}
      </div>
      <div className="text-3xl font-semibold text-text-primary tabular-nums tracking-tight">
        {value}
      </div>
      <div className="flex items-center gap-2 mt-2 text-xs">
        {delta && (
          <span
            className={clsx(
              "inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md font-medium",
              trend === "up" ? "text-status-online bg-status-online/10" : "text-status-offline bg-status-offline/10",
            )}
          >
            <TrendIcon size={12} />
            {Math.abs(delta.value)}
            {delta.suffix || "%"}
          </span>
        )}
        {hint && <span className="text-text-tertiary">{hint}</span>}
      </div>
    </motion.div>
  );
}
