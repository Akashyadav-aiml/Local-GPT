"use client";

import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { MoreHorizontal, Pencil, Pin, PinOff, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { useChatStore } from "@/store";
import type { Chat } from "@/types";
import { cn } from "@/utils";

export interface ConversationItemProps {
  chat: Chat;
  /** Fired after this row is selected — lets a mobile Sheet close itself. */
  onSelect?: () => void;
}

function ConversationItemImpl({ chat, onSelect }: ConversationItemProps) {
  const isActive = useChatStore((state) => state.currentChatId === chat.id);
  const selectChat = useChatStore((state) => state.selectChat);
  const renameChat = useChatStore((state) => state.renameChat);
  const deleteChat = useChatStore((state) => state.deleteChat);
  const togglePin = useChatStore((state) => state.togglePin);

  const [menuOpen, setMenuOpen] = useState(false);
  const [isRenaming, setIsRenaming] = useState(false);
  const [draftTitle, setDraftTitle] = useState(chat.title);
  const [confirmOpen, setConfirmOpen] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);

  // Focus + select the title text whenever rename mode opens.
  useEffect(() => {
    if (isRenaming) {
      const input = inputRef.current;
      if (input) {
        input.focus();
        input.select();
      }
    }
  }, [isRenaming]);

  const handleSelect = useCallback(() => {
    if (isRenaming) return;
    selectChat(chat.id);
    onSelect?.();
  }, [chat.id, isRenaming, onSelect, selectChat]);

  const beginRename = useCallback(() => {
    setDraftTitle(chat.title);
    setIsRenaming(true);
  }, [chat.title]);

  const commitRename = useCallback(() => {
    const next = draftTitle.trim();
    if (next && next !== chat.title) {
      renameChat(chat.id, next);
    }
    setIsRenaming(false);
  }, [chat.id, chat.title, draftTitle, renameChat]);

  const cancelRename = useCallback(() => {
    setDraftTitle(chat.title);
    setIsRenaming(false);
  }, [chat.title]);

  const handleRenameKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key === "Enter") {
        event.preventDefault();
        commitRename();
      } else if (event.key === "Escape") {
        event.preventDefault();
        cancelRename();
      }
    },
    [cancelRename, commitRename],
  );

  const confirmDelete = useCallback(() => {
    deleteChat(chat.id);
    setConfirmOpen(false);
  }, [chat.id, deleteChat]);

  const handleTogglePin = useCallback(() => {
    void togglePin(chat.id);
  }, [chat.id, togglePin]);

  if (isRenaming) {
    return (
      <div className="px-1 py-0.5">
        <Input
          ref={inputRef}
          value={draftTitle}
          onChange={(event) => setDraftTitle(event.target.value)}
          onKeyDown={handleRenameKeyDown}
          onBlur={commitRename}
          aria-label="Rename chat"
          className="h-9 border-sidebar-border bg-background text-sidebar-foreground"
        />
      </div>
    );
  }

  return (
    <div
      className={cn(
        "group/item relative flex items-center rounded-md transition-colors",
        isActive
          ? "bg-sidebar-accent text-sidebar-foreground"
          : "text-sidebar-foreground/80 hover:bg-sidebar-accent/60",
      )}
    >
      <button
        type="button"
        onClick={handleSelect}
        aria-current={isActive ? "page" : undefined}
        title={chat.title}
        className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-3 py-2 text-left text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        {chat.pinned ? (
          <Pin
            className="size-3.5 shrink-0 fill-current text-sidebar-foreground/60"
            aria-label="Pinned"
          />
        ) : null}
        <span className="min-w-0 flex-1 truncate">{chat.title}</span>
      </button>

      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`Options for ${chat.title}`}
            className={cn(
              "mr-1 size-7 shrink-0 text-sidebar-foreground/70 opacity-0 transition-opacity hover:bg-sidebar-border/60 focus-visible:opacity-100 group-hover/item:opacity-100 data-[state=open]:opacity-100",
              isActive && "opacity-100",
            )}
          >
            <MoreHorizontal className="size-4" aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-40">
          <DropdownMenuItem onSelect={beginRename}>
            <Pencil className="size-4" aria-hidden="true" />
            Rename
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={handleTogglePin}>
            {chat.pinned ? (
              <PinOff className="size-4" aria-hidden="true" />
            ) : (
              <Pin className="size-4" aria-hidden="true" />
            )}
            {chat.pinned ? "Unpin" : "Pin"}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onSelect={() => setConfirmOpen(true)}
            className="text-destructive focus:text-destructive"
          >
            <Trash2 className="size-4" aria-hidden="true" />
            Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Delete chat?</DialogTitle>
            <DialogDescription>
              {`"${chat.title}" will be permanently removed. This can't be undone.`}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setConfirmOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={confirmDelete}
            >
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export const ConversationItem = memo(ConversationItemImpl);
ConversationItem.displayName = "ConversationItem";
