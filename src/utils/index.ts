import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

/** Tailwind-aware className combiner used by every shadcn component. */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** Format a byte count as a human-readable string (e.g. "4.7 GB"). */
export function formatBytes(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1,
  );
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

/** Compact a token count for the model selector, e.g. 32768 -> "32K". */
export function formatContext(tokens: number | undefined): string {
  if (!tokens || tokens <= 0) return "";
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
  return String(tokens);
}

/**
 * Group a timestamp into "Today / Yesterday / Previous 7 days / …" buckets,
 * matching the ChatGPT sidebar. Accepts an epoch-ms timestamp.
 */
export function relativeDateGroup(timestamp: number): string {
  const date = new Date(timestamp);
  const now = new Date();
  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();
  const dayMs = 86_400_000;
  const diff =
    startOfToday -
    new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

  if (diff <= 0) return "Today";
  if (diff <= dayMs) return "Yesterday";
  if (diff <= 7 * dayMs) return "Previous 7 days";
  if (diff <= 30 * dayMs) return "Previous 30 days";
  return "Older";
}

/** Derive a chat title from its first user message. */
export function deriveTitle(firstMessage: string): string {
  const trimmed = firstMessage.trim().replace(/\s+/g, " ");
  if (!trimmed) return "New Chat";
  if (trimmed.length <= 48) return trimmed;
  return `${trimmed.slice(0, 48).trimEnd()}…`;
}
