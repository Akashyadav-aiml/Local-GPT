"use client";

import { useState } from "react";
import { Settings } from "lucide-react";

import { HealthIndicator } from "@/components/models/health-indicator";
import { SettingsDialog } from "@/components/settings/settings-dialog";
import { ThemeToggle } from "@/components/settings/theme-toggle";
import { Button } from "@/components/ui/button";

/**
 * Bottom section of the sidebar (ChatGPT-style): a health dot, the theme
 * toggle, and a settings button that opens the controlled SettingsDialog.
 */
export function SidebarFooter() {
  const [settingsOpen, setSettingsOpen] = useState(false);

  return (
    <div className="border-t border-sidebar-border px-2 py-2">
      <div className="flex items-center justify-between gap-1">
        <HealthIndicator />
        <div className="flex items-center gap-1">
          <ThemeToggle />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={() => setSettingsOpen(true)}
            aria-label="Open settings"
            className="size-9 text-sidebar-foreground/80 hover:bg-sidebar-accent hover:text-sidebar-foreground"
          >
            <Settings className="size-4" aria-hidden="true" />
          </Button>
        </div>
      </div>

      <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />
    </div>
  );
}
