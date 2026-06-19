"use client";

import { useEffect, useState } from "react";
import { Search, X } from "lucide-react";

import { Input } from "@/components/ui/input";
import { useDebounce } from "@/hooks/use-debounce";
import { useChatStore } from "@/store";
import { cn } from "@/utils";

/**
 * Search box for filtering conversations by title. Keeps a local controlled
 * value for snappy typing and pushes a debounced (300ms) value into the chat
 * store's `searchQuery`, which the ConversationList reads.
 */
export function SearchBar() {
  const setSearchQuery = useChatStore((state) => state.setSearchQuery);

  const [value, setValue] = useState("");
  const debounced = useDebounce(value, 300);

  useEffect(() => {
    setSearchQuery(debounced.trim());
  }, [debounced, setSearchQuery]);

  // Clear the store query if this component unmounts (e.g. Sheet closes).
  useEffect(() => {
    return () => {
      setSearchQuery("");
    };
  }, [setSearchQuery]);

  const hasValue = value.length > 0;

  return (
    <div className="relative">
      <Search
        className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
        aria-hidden="true"
      />
      <Input
        type="search"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        placeholder="Search chats"
        aria-label="Search chats"
        className={cn(
          "h-9 border-sidebar-border bg-sidebar-accent/40 pl-8 text-sidebar-foreground placeholder:text-muted-foreground focus-visible:bg-background",
          hasValue ? "pr-8" : "pr-3",
          // Hide the native search clear affordance — we render our own.
          "[&::-webkit-search-cancel-button]:appearance-none",
        )}
      />
      {hasValue ? (
        <button
          type="button"
          onClick={() => setValue("")}
          aria-label="Clear search"
          className="absolute right-2 top-1/2 -translate-y-1/2 rounded-sm p-0.5 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}
