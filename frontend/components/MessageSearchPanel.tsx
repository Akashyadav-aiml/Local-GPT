"use client";

/**
 * WhatsApp-Web-style in-chat message search panel.
 *
 * Self-contained: it owns its query, paging, keyboard handling and date jump,
 * and talks to the parent through exactly two callbacks — `onJump` (scroll the
 * thread to a message) and `onClose`. It never reads or mutates the thread's
 * own message state, so opening search cannot disturb the conversation's
 * scroll position or its live socket updates.
 *
 * Matching and highlight offsets are computed SERVER-side
 * (GET /api/wa/company/chats/:chatId/messages/search) and arrive as
 * `matchRanges` on a pre-truncated `snippet`; this component only paints them.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CalendarSearch, Check, CheckCheck, Search, X } from "lucide-react";

import type { Chat } from "@/lib/types";
import { API } from "@/lib/api";

/** Strip a trailing WhatsApp suffix so headings read as a plain name. */
function prettyName(name: string) {
  return String(name || "").replace(/@(s\.whatsapp\.net|g\.us|lid)$/, "");
}

const PAGE_SIZE = 30;
const DEBOUNCE_MS = 250;

export type SearchHit = {
  messageId: string;
  chatId: string;
  senderId: string | null;
  senderName: string | null;
  direction: "in" | "out";
  body: string;
  snippet: string;
  matchRanges: [number, number][];
  timestamp: number;
  status: number | null;
  messageType: string;
};

type SearchResponse = {
  results: SearchHit[];
  nextCursor: string | null;
  total: number;
};

/** "10:11 PM" today, "Yesterday", else "23 Aug". */
function formatWhen(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) {
    return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  const yest = new Date(now);
  yest.setDate(yest.getDate() - 1);
  if (d.toDateString() === yest.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { day: "2-digit", month: "short" });
}

/** Delivery ticks for outgoing rows. Mirrors the thread's StatusTick states. */
function ResultTick({ status }: { status: number | null }) {
  if (status === null || status === undefined) return null;
  if (status >= 4) return <CheckCheck size={13} className="text-wa-out-tick shrink-0" />;
  if (status >= 3) return <CheckCheck size={13} className="text-wa-text-muted shrink-0" />;
  return <Check size={13} className="text-wa-text-muted shrink-0" />;
}

/**
 * Paint `snippet` with every `matchRanges` span emphasised. Ranges are already
 * snippet-relative and non-overlapping, ascending — we walk them in order and
 * emit the gaps between as plain text.
 */
function Highlighted({
  snippet,
  ranges,
}: {
  snippet: string;
  ranges: [number, number][];
}) {
  if (!ranges || ranges.length === 0) return <>{snippet}</>;
  const out: React.ReactNode[] = [];
  let cursor = 0;
  ranges.forEach(([start, end], i) => {
    if (start > cursor) out.push(<span key={`t${i}`}>{snippet.slice(cursor, start)}</span>);
    out.push(
      <span key={`m${i}`} className="font-semibold text-status-online">
        {snippet.slice(start, end)}
      </span>
    );
    cursor = end;
  });
  if (cursor < snippet.length) out.push(<span key="tail">{snippet.slice(cursor)}</span>);
  return <>{out}</>;
}

function SkeletonRow() {
  return (
    <div className="px-4 py-3 border-b border-wa-divider animate-pulse">
      <div className="h-2.5 w-12 rounded bg-wa-hover mb-2" />
      <div className="h-3 w-3/4 rounded bg-wa-hover" />
    </div>
  );
}

export default function MessageSearchPanel({
  chat,
  onJump,
  onClose,
}: {
  chat: Chat;
  /** Scroll the thread to this message and flash it. */
  onJump: (messageId: string, ts: number) => void;
  onClose: () => void;
}) {
  const [raw, setRaw] = useState("");
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [total, setTotal] = useState(0);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [selected, setSelected] = useState(0);
  const [dateOpen, setDateOpen] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // One controller per in-flight request so a new keystroke cancels the old.
  const abortRef = useRef<AbortController | null>(null);

  const chatName = prettyName(chat.name || chat.id);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Debounce the raw input into the query that actually hits the network.
  useEffect(() => {
    const t = setTimeout(() => setQ(raw.trim()), DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [raw]);

  const runSearch = useCallback(
    async (query: string, nextCursor: string | null) => {
      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;
      const append = !!nextCursor;
      if (append) setLoadingMore(true);
      else setLoading(true);
      setError(null);
      try {
        const url =
          `${API}/api/wa/company/chats/${encodeURIComponent(chat.id)}/messages/search` +
          `?q=${encodeURIComponent(query)}&limit=${PAGE_SIZE}` +
          (nextCursor ? `&cursor=${encodeURIComponent(nextCursor)}` : "");
        const r = await fetch(url, { credentials: "include", signal: ac.signal });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const body = (await r.json()) as SearchResponse;
        setHits((cur) => (append ? [...cur, ...body.results] : body.results));
        setTotal(body.total);
        setCursor(body.nextCursor);
        if (!append) setSelected(0);
      } catch (e) {
        // An aborted request is the expected outcome of typing, not a failure.
        if ((e as Error)?.name === "AbortError") return;
        setError((e as Error)?.message || "search failed");
        if (!append) setHits([]);
      } finally {
        if (append) setLoadingMore(false);
        else setLoading(false);
      }
    },
    [chat.id]
  );

  // Fire on every settled query, including the transition back to empty.
  useEffect(() => {
    if (!q) {
      abortRef.current?.abort();
      setHits([]);
      setTotal(0);
      setCursor(null);
      setLoading(false);
      return;
    }
    runSearch(q, null);
  }, [q, runSearch]);

  // Infinite scroll — fetch the next page as the list nears its end.
  const onScroll = useCallback(() => {
    const el = listRef.current;
    if (!el || !cursor || loadingMore || loading) return;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 240) {
      runSearch(q, cursor);
    }
  }, [cursor, loading, loadingMore, q, runSearch]);

  const jumpTo = useCallback(
    (hit: SearchHit) => {
      setActiveId(hit.messageId);
      onJump(hit.messageId, hit.timestamp);
    },
    [onJump]
  );

  // Keyboard: Esc closes, arrows move the selection, Enter jumps to it.
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
      return;
    }
    if (!hits.length) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelected((i) => Math.min(hits.length - 1, i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelected((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const hit = hits[selected];
      if (hit) jumpTo(hit);
    }
  };

  // Keep the keyboard-selected row inside the viewport.
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(
      `[data-hit-index="${selected}"]`
    );
    el?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const isGroup = !!chat.isGroup;

  const body = useMemo(() => {
    if (!q) {
      return (
        <div className="flex-1 flex items-center justify-center px-8 text-center">
          <p className="text-[13.5px] text-wa-text-muted">
            Search for messages within {chatName}.
          </p>
        </div>
      );
    }
    if (loading) {
      return (
        <div className="flex-1 overflow-hidden">
          {Array.from({ length: 6 }, (_, i) => (
            <SkeletonRow key={i} />
          ))}
        </div>
      );
    }
    if (error) {
      return (
        <div className="flex-1 flex items-center justify-center px-8 text-center">
          <p className="text-[13px] text-status-error">{error}</p>
        </div>
      );
    }
    if (!hits.length) {
      return (
        <div className="flex-1 flex items-center justify-center px-8 text-center">
          <p className="text-[13.5px] text-wa-text-muted">
            No messages found for &ldquo;{q}&rdquo;.
          </p>
        </div>
      );
    }
    return (
      <div ref={listRef} onScroll={onScroll} className="flex-1 overflow-y-auto">
        <div className="px-4 py-2 text-[12px] text-wa-text-muted border-b border-wa-divider">
          {total} {total === 1 ? "result" : "results"}
        </div>
        {hits.map((h, i) => (
          <button
            key={`${h.messageId}-${i}`}
            type="button"
            data-hit-index={i}
            onClick={() => {
              setSelected(i);
              jumpTo(h);
            }}
            className={
              "w-full text-left px-4 py-2.5 border-b border-wa-divider transition-colors " +
              (h.messageId === activeId
                ? "bg-wa-hover"
                : i === selected
                  ? "bg-wa-hover/50"
                  : "hover:bg-wa-hover/40")
            }
          >
            <div className="text-[11.5px] text-wa-text-muted mb-0.5">
              {formatWhen(h.timestamp)}
            </div>
            <div className="flex items-start gap-1.5 min-w-0">
              {h.direction === "out" ? <ResultTick status={h.status} /> : null}
              <span className="text-[13.5px] text-wa-text truncate">
                {isGroup && h.direction === "in" && h.senderName ? (
                  <span className="text-wa-text-muted">{h.senderName}: </span>
                ) : null}
                <Highlighted snippet={h.snippet} ranges={h.matchRanges} />
              </span>
            </div>
          </button>
        ))}
        {loadingMore ? <SkeletonRow /> : null}
      </div>
    );
  }, [
    activeId,
    chatName,
    error,
    hits,
    isGroup,
    jumpTo,
    loading,
    loadingMore,
    onScroll,
    q,
    selected,
    total,
  ]);

  return (
    <aside
      onKeyDown={onKeyDown}
      className="w-full sm:w-[38%] sm:min-w-[320px] sm:max-w-[460px] shrink-0 flex flex-col min-h-0 bg-wa-panel border-l border-wa-divider"
      aria-label="Search messages"
    >
      <div className="h-[60px] px-3 flex items-center gap-3 bg-wa-header border-b border-wa-divider shrink-0">
        <button
          type="button"
          onClick={onClose}
          className="min-w-9 min-h-9 inline-flex items-center justify-center rounded-full text-wa-text-muted hover:text-wa-text hover:bg-wa-hover transition-colors"
          aria-label="Close search"
          title="Close search"
        >
          <X size={20} />
        </button>
        <span className="text-[15px] text-wa-text">Search messages</span>
      </div>

      <div className="px-3 py-2.5 flex items-center gap-2 shrink-0">
        <div className="relative shrink-0">
          <button
            type="button"
            onClick={() => setDateOpen((v) => !v)}
            className="min-w-9 min-h-9 inline-flex items-center justify-center rounded-full text-wa-text-muted hover:text-wa-text hover:bg-wa-hover transition-colors"
            aria-label="Jump to date"
            title="Jump to date"
          >
            <CalendarSearch size={19} />
          </button>
          {dateOpen ? (
            <>
              <div className="fixed inset-0 z-30" onClick={() => setDateOpen(false)} />
              <div className="absolute z-40 top-11 left-0 bg-bg-surface border border-border-subtle rounded-lg shadow-lg p-3">
                <label className="block text-[11.5px] text-wa-text-muted mb-1.5">
                  Jump to date
                </label>
                <input
                  type="date"
                  className="bg-wa-panel text-wa-text text-[13px] rounded px-2 py-1.5 border border-wa-divider"
                  onChange={async (e) => {
                    const date = e.target.value;
                    if (!date) return;
                    setDateOpen(false);
                    try {
                      const r = await fetch(
                        `${API}/api/wa/company/chats/${encodeURIComponent(chat.id)}` +
                          `/messages/at-date?date=${encodeURIComponent(date)}`,
                        { credentials: "include" }
                      );
                      const j = (await r.json()) as {
                        messageId: string | null;
                        timestamp?: number;
                      };
                      if (j.messageId) {
                        setActiveId(j.messageId);
                        onJump(j.messageId, j.timestamp || 0);
                      } else {
                        setError(`No messages on ${date}.`);
                      }
                    } catch {
                      setError("Could not jump to that date.");
                    }
                  }}
                />
              </div>
            </>
          ) : null}
        </div>

        <div className="flex-1 min-w-0 relative">
          <Search
            size={16}
            className="absolute left-3 top-1/2 -translate-y-1/2 text-wa-text-muted pointer-events-none"
          />
          <input
            ref={inputRef}
            value={raw}
            onChange={(e) => setRaw(e.target.value)}
            placeholder="Search"
            aria-label="Search messages"
            className="w-full bg-wa-panel border border-wa-divider focus:border-status-online outline-none rounded-full pl-9 pr-9 py-2 text-[13.5px] text-wa-text placeholder:text-wa-text-muted transition-colors"
          />
          {raw ? (
            <button
              type="button"
              onClick={() => {
                setRaw("");
                inputRef.current?.focus();
              }}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-wa-text-muted hover:text-wa-text"
              aria-label="Clear search"
            >
              <X size={16} />
            </button>
          ) : null}
        </div>
      </div>

      {body}
    </aside>
  );
}
