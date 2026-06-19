"use client";

import { useEffect, useState } from "react";
import { useTheme } from "next-themes";
import { Laptop, Moon, Sun } from "lucide-react";

import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { ThemeMode } from "@/types";
import { cn } from "@/utils";

interface ThemeOption {
  value: ThemeMode;
  label: string;
  Icon: typeof Sun;
}

const THEME_OPTIONS: ThemeOption[] = [
  { value: "light", label: "Light", Icon: Sun },
  { value: "dark", label: "Dark", Icon: Moon },
  { value: "system", label: "System", Icon: Laptop },
];

interface ThemeToggleProps {
  className?: string;
}

/**
 * A segmented light / dark / system theme switch backed by next-themes. A
 * mounted guard prevents the SSR markup (which can't know the resolved theme)
 * from mismatching the client render.
 */
export function ThemeToggle({ className }: ThemeToggleProps) {
  const { theme, setTheme } = useTheme();
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  // Before mount we don't know the active theme; render an inert placeholder of
  // identical size so layout is stable and hydration matches.
  if (!mounted) {
    return (
      <div
        className={cn(
          "inline-flex h-9 w-[7.5rem] items-center rounded-lg border border-input bg-muted/40",
          className,
        )}
        aria-hidden="true"
      />
    );
  }

  const active: ThemeMode = (theme as ThemeMode | undefined) ?? "system";

  return (
    <TooltipProvider delayDuration={200}>
      <div
        className={cn(
          "inline-flex items-center gap-1 rounded-lg border border-input bg-muted/40 p-1",
          className,
        )}
        role="radiogroup"
        aria-label="Theme"
      >
        {THEME_OPTIONS.map(({ value, label, Icon }) => {
          const isActive = active === value;
          return (
            <Tooltip key={value}>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  role="radio"
                  aria-checked={isActive}
                  aria-label={`${label} theme`}
                  onClick={() => setTheme(value)}
                  className={cn(
                    "inline-flex h-7 w-9 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                    isActive
                      ? "bg-background text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Icon className="h-4 w-4" />
                </button>
              </TooltipTrigger>
              <TooltipContent>{label}</TooltipContent>
            </Tooltip>
          );
        })}
      </div>
    </TooltipProvider>
  );
}
