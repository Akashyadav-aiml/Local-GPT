"use client";

import { useCallback, useState } from "react";
import { Menu } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { useMediaQuery } from "@/hooks/use-media-query";
import { cn } from "@/utils";

import { ConversationList } from "./conversation-list";
import { NewChatButton } from "./new-chat-button";
import { SearchBar } from "./search-bar";
import { SidebarFooter } from "./sidebar-footer";

/** Shared inner layout for both the desktop column and the mobile Sheet. */
function SidebarBody({ onNavigate }: { onNavigate?: () => void }) {
  return (
    <div className="flex h-full min-h-0 flex-col bg-sidebar text-sidebar-foreground">
      <div className="flex flex-col gap-2 px-2 pb-1 pt-3">
        <NewChatButton onAfter={onNavigate} />
        <SearchBar />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-thin">
        <ConversationList onSelect={onNavigate} />
      </div>
      <SidebarFooter />
    </div>
  );
}

export interface SidebarProps {
  className?: string;
}

/**
 * ChatGPT-style conversation sidebar.
 *
 * - Desktop (>= md): a fixed-width column rendered inline.
 * - Mobile (< md): a hamburger Button that opens the same content in a Sheet.
 */
export function Sidebar({ className }: SidebarProps) {
  const isDesktop = useMediaQuery("(min-width: 768px)");
  const [open, setOpen] = useState(false);

  const closeSheet = useCallback(() => setOpen(false), []);

  if (isDesktop) {
    return (
      <aside
        aria-label="Sidebar"
        className={cn(
          "hidden h-dvh w-[260px] shrink-0 border-r border-sidebar-border md:flex md:flex-col lg:w-[280px]",
          className,
        )}
      >
        <SidebarBody />
      </aside>
    );
  }

  return (
    <div className={cn("md:hidden", className)}>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        onClick={() => setOpen(true)}
        aria-label="Open sidebar"
        aria-expanded={open}
        className="size-9"
      >
        <Menu className="size-5" aria-hidden="true" />
      </Button>

      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent
          side="left"
          className="w-[284px] border-sidebar-border bg-sidebar p-0 text-sidebar-foreground"
        >
          <SheetHeader className="sr-only">
            <SheetTitle>Conversations</SheetTitle>
            <SheetDescription>
              Browse, search, and manage your chats.
            </SheetDescription>
          </SheetHeader>
          <SidebarBody onNavigate={closeSheet} />
        </SheetContent>
      </Sheet>
    </div>
  );
}
