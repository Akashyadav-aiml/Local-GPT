"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import clsx from "clsx";
import {
  Search,
  MessageSquare,
  ArrowLeft,
  Search as SearchIcon,
  Lock,
  Phone,
  X,
  Star,
} from "lucide-react";
import StarredMessagesPanel, { type StarredScope } from "./StarredMessagesPanel";
import { getJSON, postJSON } from "@/lib/api";
import type { Chat } from "@/lib/types";
import { toast } from "sonner";
import FilterBar, { DEFAULT_INBOX_FILTER, type InboxFilter } from "./inbox/FilterBar";
import { ChatFilterChips, type ChipFilter } from "./inbox/ChatFilterChips";
import { ChatListDialog } from "./inbox/ChatListDialog";
import { createChatList, deleteChatList, listChatLists, updateChatList, type ChatList as SavedChatList } from "@/lib/chat-lists";
import { useConfirm } from "./ConfirmDialog";
import BulkActionBar from "./inbox/BulkActionBar";
import QRLogin from "./QRLogin";
import { BrandedLoader } from "./ui/AppBootScreen";
import ChatList from "./ChatList";
import ChatPanel from "./ChatPanel";
import ChatHeaderMenu from "./ChatHeaderMenu";
import MessageSearchPanel from "./MessageSearchPanel";
import { useAuth } from "./AuthGate";
import { useChats } from "@/lib/hooks/useChats";
import { useSyncState } from "@/lib/hooks/useSyncState";
import { useConnectionState, useRealtime } from "@/lib/realtime";
import { useCompanySession } from "@/lib/company-session";
import { useNotification } from "@/lib/notification-context";
import { useBackInterceptor } from "@/lib/native/back-button";
import { chatInitials } from "@/lib/sender";
import Avatar from "./Avatar";
import ContactInfoPanel from "./ContactInfoPanel";
import { useResizablePane } from "@/lib/hooks/useResizablePane";

function prettyName(name: string) {
  if (!name) return "";
  if (!name.includes("@")) return name;
  const local = name.split("@")[0];
  if (/^\d+$/.test(local)) return "+" + local;
  return local;
}

const isGroupChat = (c: Chat) => !!c.isGroup || c.id.endsWith("@g.us");

/**
 * Shared company-inbox UI. Renders inline as a full-page CRM panel: chat list
 * on the left, active conversation on the right. Mounted by /whatsapp route
 * (`app/whatsapp/page.tsx`) inside the portal shell — no floating window, no
 * minimize/maximize/close chrome.
 *
 * One paired WhatsApp account for the whole org. Admins see + scan the QR;
 * everyone else gets either the live chat list (if paired) or a "waiting for
 * admin" splash (if not).
 */
export default function WhatsAppWidget() {
  const { user } = useAuth();
  const connection = useConnectionState();
  const rt = useRealtime();
  const { state: company, connect, refreshQR, initialized: companyInitialized } = useCompanySession();
  const isAdmin = user?.role === "admin";

  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  // Chat list width (desktop): WhatsApp's 30% by default, draggable, kept per
  // device. The list never goes under 320px and the chat keeps at least 400px.
  const listPane = useResizablePane({
    storageKey: "wa-chat-list-width",
    defaultPct: 30,
    minPx: 320,
    minRestPx: 400,
  });
  const [filter, setFilter] = useState("");
  const filterInputRef = useRef<HTMLInputElement>(null);
  // WhatsApp-style chips under the search (All / Unread / Groups / my lists).
  const [chipFilter, setChipFilter] = useState<ChipFilter>({ kind: "all" });
  const [chatLists, setChatLists] = useState<SavedChatList[]>([]);
  // undefined = closed, null = new list, otherwise the list being edited.
  const [listDialog, setListDialog] = useState<SavedChatList | null | undefined>(undefined);
  const [confirmListDelete, listDeleteDialog] = useConfirm();
  // Per-user chat prefs (pin/archive/mute). Loaded once on mount and
  // refreshed on any local pref change. Merged into visible chats below.
  const [chatPrefs, setChatPrefs] = useState<
    Map<string, { pinnedAt: number | null; archivedAt: number | null }>
  >(new Map());
  const refreshChatPrefs = useCallback(() => {
    getJSON<Array<{ chatId: string; pinnedAt: number | null; archivedAt: number | null }>>(
      "/api/wa/company/chats/prefs/all"
    )
      .then((rows) => {
        const m = new Map<string, { pinnedAt: number | null; archivedAt: number | null }>();
        for (const r of rows) m.set(r.chatId, { pinnedAt: r.pinnedAt, archivedAt: r.archivedAt });
        setChatPrefs(m);
      })
      .catch(() => {});
  }, []);
  useEffect(() => {
    refreshChatPrefs();
    // Refresh periodically because prefs can change from another tab.
    const t = setInterval(refreshChatPrefs, 30_000);
    return () => clearInterval(t);
  }, [refreshChatPrefs]);
  const [showArchived, setShowArchived] = useState(false);
  // Tag filter chips above the chat list.
  const [inboxFilter, setInboxFilter] = useState<InboxFilter>(DEFAULT_INBOX_FILTER);
  // Multi-select mode for bulk operations.
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  function toggleSelect(id: string) {
    setSelectedIds((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function exitSelectMode() {
    setSelectMode(false);
    setSelectedIds(new Set());
  }
  // Contact-info side drawer. Opens on chat-header click. Closes on
  // chat switch so the drawer never displays a stale identity.
  const [contactInfoOpen, setContactInfoOpen] = useState(false);
  // A 1:1 chat opened from a group's member list may have no messages yet, so
  // it isn't in `chats` (the list hides empty 1:1 chats, as WhatsApp does).
  // Hold the row the open route returned until the list carries it.
  const [openedChat, setOpenedChat] = useState<Chat | null>(null);
  // "View" on a member opens their chat AND their Contact info. The
  // chat-switch effect below closes the drawer on every switch, so the
  // request to reopen it is handed through that effect.
  const showInfoAfterSwitchRef = useRef(false);
  const openMemberChat = useCallback(async (jid: string, showInfo: boolean) => {
    try {
      const { chat } = await postJSON<{ chat: Chat | null }>(
        `/api/wa/company/chats/${encodeURIComponent(jid)}/open`,
        {}
      );
      if (chat) setOpenedChat(chat);
      showInfoAfterSwitchRef.current = showInfo;
      setActiveChatId(jid);
    } catch {
      toast.error("Couldn't open that chat. Try again.");
    }
  }, []);
  // A person tapped in a reaction's "who reacted" sheet: their chat + Contact
  // info. Already in their chat (a 1:1 reaction) → just the Contact info: no
  // chat switch happens, so the switch effect below wouldn't open it.
  const openContact = useCallback(
    (jid: string) => {
      if (jid === activeChatId) setContactInfoOpen(true);
      else void openMemberChat(jid, true);
    },
    [activeChatId, openMemberChat]
  );
  // In-chat message search. `searchJumpRef` is filled by ChatPanel with its
  // own scroll-to-message function, so the panel can drive the thread without
  // this component holding any message state.
  const [searchOpen, setSearchOpen] = useState(false);
  const searchJumpRef = useRef<((messageId: string) => void) | null>(null);
  // Starred messages panel: this chat's or every chat's (null = closed). It
  // shares the side slot with search, so opening one closes the other.
  const [starredScope, setStarredScope] = useState<StarredScope | null>(null);
  const openStarred = useCallback((scope: StarredScope) => {
    setSearchOpen(false);
    setStarredScope(scope);
  }, []);
  const openStarredMessage = useCallback(
    (chatId: string, messageId: string) => {
      if (chatId === activeChatId) {
        searchJumpRef.current?.(messageId);
      } else {
        setActiveChatId(chatId);
        setFocusMessage({ chatId, messageId });
      }
      // A phone has no room for the panel beside the chat.
      if (window.matchMedia("(max-width: 639px)").matches) setStarredScope(null);
    },
    [activeChatId]
  );

  // Ctrl/Cmd+F opens the panel (the component focuses its own input on mount).
  // Only while a chat is open, and we let the browser keep its own Find when
  // no conversation is showing.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        if (!activeChatId) return;
        e.preventDefault();
        setStarredScope(null);
        setSearchOpen(true);
      } else if (e.key === "Escape") {
        setSearchOpen((v) => (v ? false : v));
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeChatId]);

  // Switching conversations closes search — results belong to one chat.
  useEffect(() => {
    setSearchOpen(false);
  }, [activeChatId]);
  useEffect(() => {
    setContactInfoOpen(showInfoAfterSwitchRef.current);
    showInfoAfterSwitchRef.current = false;
  }, [activeChatId]);

  // Android hardware back button (Capacitor shell only; no-op on web/PWA).
  // Unwind ONE layer of in-pane UI:
  //   contact drawer → multi-select → open chat → (nothing left to unwind).
  //
  // Shared verbatim by the two things that mean "go back": Android's hardware
  // back button and the Esc key. Defining the order once is the point — two
  // copies would drift, and the failure is silent (Esc closing the whole chat
  // while the contact drawer is still open reads as a bug, not a shortcut).
  // Returns true if it consumed the press.
  const unwindOneLayer = useCallback(() => {
    if (contactInfoOpen) {
      setContactInfoOpen(false);
      return true;
    }
    if (starredScope) {
      setStarredScope(null);
      return true;
    }
    if (selectMode) {
      exitSelectMode();
      return true;
    }
    if (activeChatId) {
      setActiveChatId(null);
      return true;
    }
    return false;
    // exitSelectMode is a plain function declaration (new identity every
    // render) but only calls stable setters, so it is deliberately not a dep —
    // including it would re-register the key listener on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contactInfoOpen, starredScope, selectMode, activeChatId]);

  useBackInterceptor(unwindOneLayer);

  // Esc = the back arrow, matching WhatsApp Web.
  //
  // Bound on WINDOW, not document, and that is load-bearing: children that
  // claim Esc for themselves (the emoji picker's document listener, the search
  // panel's and @mention dropdown's React handlers) all fire while the event
  // is still bubbling through the document, and window is the last stop. So by
  // the time we look, anything that wanted the key has already called
  // preventDefault, and we act only on an unclaimed Esc. Bind this on document
  // instead and listener-registration order decides the winner — the emoji
  // picker mounts later, so we would close the whole chat out from under it.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (unwindOneLayer()) e.preventDefault();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [unwindOneLayer]);

  // Kick the backend to start Baileys when an admin lands on the inbox page
  // and the company session isn't connected yet. Idempotent — backend ignores
  // repeat /connect calls on a live session.
  useEffect(() => {
    if (!isAdmin) return;
    if (company.connected) return;
    if (!company.paired || !company.qr) {
      connect().catch(() => {});
    }
  }, [isAdmin, company.connected, company.paired, company.qr, connect]);

  const sessionId = company.sessionId || "company";
  // `paired` means a company session row exists (its creds may be gone);
  // `connected` is the CURRENT socket state, which drops on every WhatsApp
  // reconnect, backend restart or brief network blip.
  //
  // The inbox is driven by PostgreSQL, not by the live socket: /chats and
  // /messages carry no requireCompanyConnected gate (only the send routes do),
  // so chats stay readable while the link is down. Gating the whole UI on
  // `connected` meant a two-second reconnect blanked the entire inbox and
  // replaced it with "an admin needs to scan the pairing QR" — alarming, and
  // untrue. WhatsApp Web keeps the list up and shows a reconnect banner; so do
  // we (ConnectionBanner already renders for exactly this state).
  const ready = company.paired;

  const { chats, refetch } = useChats({
    sessionId,
    enabled: !!user && ready,
  });
  const sync = useSyncState(sessionId);
  // First-sync splash still keys off a LIVE connection — history only arrives
  // while the socket is up, so showing it during a drop would be misleading.
  const showInitialSync =
    company.connected &&
    chats.length === 0 &&
    (sync.active || (!sync.completedAt && !sync.isLatest));

  useEffect(() => {
    setActiveChatId(null);
    setFilter("");
  }, [sessionId]);

  // Deep link from a desktop-notification click: `/whatsapp?chat=<jid>`, or
  // from a ticket: `/whatsapp?chat=<jid>&msg=<id>`, which also scrolls the
  // thread to that message. Open that conversation, then strip the params so
  // a refresh or back-nav doesn't re-trigger it. The chat row may not be in
  // `chats` yet (still loading) — setting the id eagerly is fine; the panel
  // resolves it once the list arrives.
  const router = useRouter();
  const searchParams = useSearchParams();
  const chatParam = searchParams.get("chat");
  const msgParam = searchParams.get("msg");
  const [focusMessage, setFocusMessage] = useState<{ chatId: string; messageId: string } | null>(null);
  useEffect(() => {
    if (!chatParam) return;
    setActiveChatId(chatParam);
    setFocusMessage(msgParam ? { chatId: chatParam, messageId: msgParam } : null);
    router.replace("/whatsapp", { scroll: false });
  }, [chatParam, msgParam, router]);

  // Mirror the locally-selected chat into the notification provider so the
  // sound suppresses correctly when the user is actively reading the same
  // conversation. Clears on unmount so background tabs don't permanently
  // pin an old active id.
  const { setActiveChatId: setNotifyActiveChat, unreadByChat } = useNotification();
  useEffect(() => {
    setNotifyActiveChat(activeChatId);
    return () => setNotifyActiveChat(null);
  }, [activeChatId, setNotifyActiveChat]);

  // My custom chat lists. Loaded once; the dialog handlers keep them in sync.
  useEffect(() => {
    listChatLists()
      .then(setChatLists)
      .catch(() => setChatLists([]));
  }, []);

  async function saveChatList(name: string, chatIds: string[]) {
    if (listDialog) {
      const updated = await updateChatList(listDialog.id, { name, chatIds });
      setChatLists((all) => all.map((l) => (l.id === updated.id ? updated : l)));
    } else {
      const created = await createChatList(name, chatIds);
      setChatLists((all) => [...all, created]);
      setChipFilter({ kind: "list", id: created.id });
    }
    setListDialog(undefined);
  }

  async function removeChatList(list: SavedChatList) {
    const ok = await confirmListDelete({
      title: `Delete "${list.name}"?`,
      body: "Only the list is deleted. Its chats stay in your inbox.",
      confirmLabel: "Delete list",
    });
    if (!ok) return;
    try {
      await deleteChatList(list.id);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't delete the list.");
      return;
    }
    setChatLists((all) => all.filter((l) => l.id !== list.id));
    setChipFilter((f) => (f.kind === "list" && f.id === list.id ? { kind: "all" } : f));
    setListDialog(undefined);
  }

  // Lazy avatar refresh on chat-open.
  //
  // Server-side scheduleAvatarFetch already short-circuits on the 24h
  // freshness window + in-flight dedupe, so spamming this endpoint is
  // cheap. We still add a local 30s per-chat throttle so rapid-tap
  // navigation doesn't generate a POST flood across the network.
  //
  // Fire-and-forget — never blocks chat rendering. The bubble shows
  // whatever avatarUrl is currently in chat state; the next chats-list
  // broadcast (or a refetch) picks up the fresh URL once the background
  // fetch lands.
  const avatarThrottleRef = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    if (!activeChatId) return;
    // Skip non-WA JIDs — @lid, @broadcast, @newsletter — the backend
    // route would respond ok:true with scheduled:false anyway, no point
    // sending the request.
    if (
      !activeChatId.endsWith("@g.us") &&
      !activeChatId.endsWith("@s.whatsapp.net")
    ) {
      return;
    }
    const throttle = avatarThrottleRef.current;
    const now = Date.now();
    const last = throttle.get(activeChatId) || 0;
    if (now - last < 30_000) return; // 30s per-chat debounce
    throttle.set(activeChatId, now);
    postJSON(
      `/api/wa/company/chats/${encodeURIComponent(activeChatId)}/avatar/refresh`,
      {}
    ).catch(() => {
      // Endpoint is best-effort. 401/403/503 etc. don't degrade the chat
      // panel — the cached avatar (if any) keeps rendering.
    });
  }, [activeChatId]);

  // Per-user unread (same source as the list badges), falling back to the
  // shared count until the per-user map has loaded.
  const unreadOf = useCallback((c: Chat) => unreadByChat.get(c.id) ?? c.unread ?? 0, [unreadByChat]);

  // Chats in the current archive view: what the chip counts are taken from.
  const inView = useMemo(
    () => chats.filter((c) => (showArchived ? !!chatPrefs.get(c.id)?.archivedAt : !chatPrefs.get(c.id)?.archivedAt)),
    [chats, chatPrefs, showArchived]
  );
  const chipCounts = useMemo(() => {
    const unread = inView.filter((c) => unreadOf(c) > 0);
    return { unread: unread.length, unreadGroups: unread.filter(isGroupChat).length, unreadIds: new Set(unread.map((c) => c.id)) };
  }, [inView, unreadOf]);
  const activeList = chipFilter.kind === "list" ? chatLists.find((l) => l.id === chipFilter.id) : undefined;

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    let out = inView;
    if (q) out = out.filter((c) => (c.name || c.id).toLowerCase().includes(q));
    if (inboxFilter.tagIds.length > 0) {
      out = out.filter((c) =>
        (c.tags || []).some((t) => inboxFilter.tagIds.includes(t.id))
      );
    }
    if (chipFilter.kind === "unread") {
      // Keep the open chat in view after reading it, as WhatsApp does.
      out = out.filter((c) => unreadOf(c) > 0 || c.id === activeChatId);
    } else if (chipFilter.kind === "groups") {
      out = out.filter(isGroupChat);
    } else if (chipFilter.kind === "list") {
      const members = new Set(activeList?.chatIds ?? []);
      out = out.filter((c) => members.has(c.id));
    }
    // Pin-sort — pinned chats float to the top; secondary sort by last_ts
    // is preserved from the backend ORDER BY.
    out = [...out].sort((a, b) => {
      const pa = chatPrefs.get(a.id)?.pinnedAt || 0;
      const pb = chatPrefs.get(b.id)?.pinnedAt || 0;
      if (pa && !pb) return -1;
      if (pb && !pa) return 1;
      if (pa && pb) return pb - pa;
      return 0;
    });
    return out;
  }, [inView, filter, inboxFilter, chatPrefs, chipFilter, activeList, unreadOf, activeChatId]);

  // Cross-chat message search — only fires when the local chat-name filter
  // is at least 2 chars. Debounced 300ms. Calls /api/wa/company/search
  // backed by the messages.search_tsv GIN index.
  const [searchResults, setSearchResults] = useState<Array<{
    chatId: string;
    chatName: string;
    chatAvatarUrl: string | null;
    chatIsGroup: boolean;
    messageId: string;
    ts: number;
    snippet: string;
    fromMe: boolean;
  }>>([]);
  const [searchBusy, setSearchBusy] = useState(false);
  useEffect(() => {
    const q = filter.trim();
    if (q.length < 2) {
      setSearchResults([]);
      setSearchBusy(false);
      return;
    }
    let alive = true;
    setSearchBusy(true);
    const t = setTimeout(() => {
      getJSON<{ q: string; results: any[] }>(
        `/api/wa/company/search?q=${encodeURIComponent(q)}&limit=30`
      )
        .then((r) => {
          if (!alive) return;
          setSearchResults(r.results || []);
        })
        .catch(() => {
          if (alive) setSearchResults([]);
        })
        .finally(() => {
          if (alive) setSearchBusy(false);
        });
    }, 300);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [filter]);

  const activeChat =
    chats.find((c) => c.id === activeChatId) ||
    (openedChat?.id === activeChatId ? openedChat : null);

  if (!user) return null;

  // Disconnect company WhatsApp lives in the global Topbar's user dropdown
  // (admin-only); the Topbar also shows the Connected / Disconnected status
  // next to the "Chat" title.

  // Pairing view = "this account needs linking", NOT "the socket is
  // momentarily down". A transient disconnect never shows it: a session with
  // creds reconnects without a QR. But the backend reports `paired: true` for
  // any session row, so a session whose creds were wiped (phone logged the
  // device out, repair, disconnect) would otherwise sit on an empty
  // "Disconnected" inbox while its QRs rotate unseen. Baileys only emits a QR
  // when there are no creds, so a pending QR on a down socket means "scan me".
  const pairing = !company.paired || (!company.connected && company.hasQR);

  return (
    <div ref={listPane.containerRef} className="h-full w-full flex bg-wa-panel text-wa-text">
      {!companyInitialized ? (
          // Until the first GET /api/wa/company resolves we don't yet know
          // whether the inbox is paired/connected. Show the branded loader so
          // the QR/pairing screen never flashes before the real state is known.
          <BrandedLoader label="Connecting 4XBO…" className="flex-1" />
        ) : pairing ? (
          <PairingView
            isAdmin={isAdmin}
            company={company}
            onRefresh={refreshQR}
          />
        ) : (
          <>
            {/*
              Two-pane on md+, single-pane stack on mobile. On <md, the list is
              hidden while a chat is open (panel takes full width) and the panel
              is hidden when no chat is selected (list takes full width). The
              ArrowLeft back button below clears activeChatId, restoring the
              list view.
            */}
            {/* Chat list panel.
                Desktop: the same column whether or not a chat is open, as on
                WhatsApp Web: 30% of the inbox by default, and the user can
                drag its right edge (the separator below) to resize it. It
                used to be flex-1 with no chat open, so closing a chat (Esc,
                back) split the inbox 50/50 and the list jumped wider.
                shrink-0 keeps it from being compressed by the thread's
                content. Mobile: full width when no chat is open, hidden when
                one is so the thread fills the viewport. */}
            <div
              style={{ "--wa-list-w": `${listPane.pct}%` } as React.CSSProperties}
              className={clsx(
                "relative flex-col min-h-0 min-w-0 border-r border-wa-divider",
                "md:w-[var(--wa-list-w)] md:min-w-[320px] md:max-w-[calc(100%_-_400px)] md:shrink-0",
                activeChat || starredScope ? "hidden md:flex" : "flex flex-1 md:flex-none"
              )}
            >
              {/* Drag to resize the list; double-click or Home resets it.
                  WhatsApp-style: the divider stays the plain 1px line, only
                  slightly lighter (grey, never the accent colour) under the
                  pointer or while dragging. */}
              <div
                {...listPane.separatorProps}
                className="group hidden md:block absolute top-0 -right-[4px] z-20 h-full w-[7px] cursor-col-resize touch-none outline-none"
              >
                <span
                  className={clsx(
                    "absolute inset-y-0 left-[3px] w-px bg-wa-text-muted transition-opacity",
                    listPane.dragging ? "opacity-60" : "opacity-0 group-hover:opacity-40 group-focus-visible:opacity-60"
                  )}
                />
              </div>
              <div className="flex-1 flex flex-col min-h-0 bg-wa-panel">
                <div className="px-3 pt-2 pb-2 bg-wa-panel flex items-center gap-1">
                  {/*
                    The focus ring belongs to the whole search bar, not the
                    bare <input>. globals.css gives every focused input a
                    `box-shadow: var(--focus-ring)` with `border-radius: 4px`,
                    which drew a gold rectangle around only the text field —
                    inset from the bar, and with a tighter corner radius than
                    the `rounded-lg` container it sat inside. `focus-within`
                    hoists that same token onto the bar so the ring traces the
                    real control, magnifier included.
                  */}
                  <div className="flex-1 min-w-0 flex items-center bg-wa-header rounded-lg light:rounded-full px-3 gap-2 focus-within:shadow-[var(--focus-ring)] transition-shadow">
                    <Search size={16} className="text-wa-text-muted" />
                    <input
                      ref={filterInputRef}
                      value={filter}
                      onChange={(e) => setFilter(e.target.value)}
                      placeholder="Search or start new chat"
                      className="bg-transparent flex-1 min-w-0 px-3 py-2 text-base md:text-[14px] outline-none focus-visible:shadow-none text-wa-text placeholder:text-wa-text-muted"
                      aria-label="search chats"
                    />
                    {filter ? (
                      <button
                        type="button"
                        onClick={() => {
                          setFilter("");
                          filterInputRef.current?.focus();
                        }}
                        className="shrink-0 -mr-1 p-1 rounded-full text-wa-text hover:bg-wa-text-muted/15 transition-colors"
                        aria-label="Clear search"
                        title="Clear search"
                      >
                        <X size={20} strokeWidth={2} />
                      </button>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    onClick={() => (starredScope === "all" ? setStarredScope(null) : openStarred("all"))}
                    className={clsx(
                      "shrink-0 min-w-9 min-h-9 inline-flex items-center justify-center rounded-full transition-colors",
                      starredScope === "all"
                        ? "bg-wa-hover text-wa-text"
                        : "text-wa-text-muted hover:text-wa-text hover:bg-wa-hover"
                    )}
                    aria-label="Starred messages"
                    title="Starred messages"
                  >
                    <Star size={18} />
                  </button>
                </div>
                <ChatFilterChips
                  value={chipFilter}
                  onChange={setChipFilter}
                  unreadCount={chipCounts.unread}
                  unreadGroupCount={chipCounts.unreadGroups}
                  lists={chatLists}
                  listUnread={(l) => l.chatIds.filter((id) => chipCounts.unreadIds.has(id)).length}
                  onNewList={() => setListDialog(null)}
                  onEditList={(l) => setListDialog(l)}
                />
                <ChatListDialog
                  open={listDialog !== undefined}
                  list={listDialog ?? null}
                  chats={chats}
                  onClose={() => setListDialog(undefined)}
                  onSave={saveChatList}
                  onDelete={removeChatList}
                />
                {listDeleteDialog}
                <FilterBar value={inboxFilter} onChange={setInboxFilter} />
                {selectMode && (
                  <BulkActionBar
                    selectedIds={selectedIds}
                    onCleared={exitSelectMode}
                    onRefetch={refetch}
                  />
                )}
                {connection !== "connected" && (
                  <ConnectionBanner
                    state={connection}
                    onRetry={() => {
                      // Force socket reconnect — on `connect` event, useChats
                      // + useMessages both refetch via useOnReconnect, so the
                      // active thread catches up alongside the sidebar.
                      const s = rt?.socket;
                      if (s && !s.connected) s.connect();
                      refetch();
                    }}
                  />
                )}
                {sync.active && (
                  <SyncBanner
                    chatsTotal={sync.chatsTotal}
                    messagesTotal={sync.messagesTotal}
                  />
                )}
                {filter.trim().length >= 2 && searchResults.length > 0 && (
                  <div className="border-b border-wa-divider max-h-[40%] overflow-y-auto bg-wa-panel">
                    <div className="px-3 py-2 text-[11px] font-semibold uppercase tracking-wide text-text-tertiary flex items-center justify-between">
                      <span>Messages</span>
                      <span className="text-[10px] text-text-tertiary">
                        {searchResults.length}
                        {searchBusy && " · …"}
                      </span>
                    </div>
                    <ul role="list">
                      {searchResults.map((r) => (
                        <li key={`${r.chatId}::${r.messageId}`}>
                          <button
                            type="button"
                            onClick={() => {
                              setActiveChatId(r.chatId);
                              setFilter("");
                            }}
                            className="w-full text-left px-3 py-2 hover:bg-wa-hover flex items-start gap-2 transition-colors"
                          >
                            <Avatar
                              src={r.chatAvatarUrl}
                              alt={r.chatName}
                              initials={chatInitials(r.chatName || r.chatId)}
                              isGroup={r.chatIsGroup}
                              size={32}
                            />
                            <div className="flex-1 min-w-0">
                              <div className="flex items-baseline justify-between gap-2">
                                <span className="text-[13px] font-semibold text-wa-text truncate">
                                  {r.chatName || r.chatId}
                                </span>
                                <span className="text-[11px] text-wa-text-muted shrink-0">
                                  {new Date(r.ts).toLocaleDateString()}
                                </span>
                              </div>
                              <div
                                className="text-[12.5px] text-wa-text-muted truncate"
                                // Snippet contains <b>...</b> markers from
                                // Postgres ts_headline — render as HTML to
                                // highlight the matched terms.
                                dangerouslySetInnerHTML={{ __html: r.snippet }}
                              />
                            </div>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {showInitialSync ? (
                  <SyncingEmpty />
                ) : (
                  <ChatList
                    chats={visible}
                    activeId={activeChatId}
                    onSelect={setActiveChatId}
                    selectMode={selectMode}
                    selectedIds={selectedIds}
                    onToggleSelect={toggleSelect}
                  />
                )}
              </div>
            </div>

            <div
              className={clsx(
                "flex-1 min-w-0 flex-col min-h-0",
                activeChat || starredScope ? "flex" : "hidden md:flex"
              )}
            >
              {activeChat ? (
                <>
                  <div className="h-[60px] px-2 sm:px-3 flex items-center gap-2 bg-wa-header light:bg-wa-panel border-b border-wa-divider sticky top-0 z-10">
                    <button
                      onClick={() => setActiveChatId(null)}
                      className="min-w-11 min-h-11 inline-flex items-center justify-center rounded-full text-wa-text-muted hover:bg-wa-hover hover:text-wa-text transition-colors"
                      title="back"
                      aria-label="back to chat list"
                    >
                      <ArrowLeft size={20} />
                    </button>
                    {/* Identity cluster — clicking the avatar OR the name
                        opens the Contact Info side drawer. WhatsApp-Web
                        parity: chat header is the discoverable trigger
                        for the panel. */}
                    <button
                      type="button"
                      onClick={() => setContactInfoOpen(true)}
                      className="flex items-center gap-2 flex-1 min-w-0 text-left rounded-md hover:bg-wa-hover transition-colors"
                      aria-label="Open contact info"
                    >
                      <Avatar
                        src={activeChat.avatarUrl}
                        alt={activeChat.name || activeChat.id}
                        initials={chatInitials(prettyName(activeChat.name || activeChat.id))}
                        isGroup={activeChat.isGroup}
                        size={36}
                      />
                      <div className="flex-1 min-w-0">
                        <div className="font-semibold text-[15px] text-wa-text truncate">
                          {prettyName(activeChat.name || activeChat.id)}
                        </div>
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setStarredScope(null);
                        setSearchOpen((v) => !v);
                      }}
                      className={clsx(
                        "min-w-9 min-h-9 inline-flex items-center justify-center rounded-full transition-colors",
                        searchOpen
                          ? "bg-wa-hover text-wa-text"
                          : "text-wa-text-muted hover:text-wa-text hover:bg-wa-hover"
                      )}
                      aria-label="Search messages"
                      title="Search messages (Ctrl+F)"
                    >
                      <SearchIcon size={19} />
                    </button>
                    <button
                      type="button"
                      onClick={() => (starredScope ? setStarredScope(null) : openStarred("chat"))}
                      className={clsx(
                        "min-w-9 min-h-9 inline-flex items-center justify-center rounded-full transition-colors",
                        starredScope
                          ? "bg-wa-hover text-wa-text"
                          : "text-wa-text-muted hover:text-wa-text hover:bg-wa-hover"
                      )}
                      aria-label="Starred messages"
                      title="Starred messages"
                    >
                      <Star size={18} />
                    </button>
                    <ChatHeaderMenu chat={activeChat} />
                  </div>
                  <div className="flex-1 min-h-0 flex">
                    <ChatPanel
                      sessionId={sessionId}
                      chat={activeChat}
                      embedded
                      jumpRef={searchJumpRef}
                      focusMessageId={focusMessage?.chatId === activeChat.id ? focusMessage.messageId : null}
                      onFocusHandled={() => setFocusMessage(null)}
                      onOpenChatAt={(chatId, messageId) => {
                        // Same path as a ticket's "Open in chat" deep link.
                        setActiveChatId(chatId);
                        setFocusMessage({ chatId, messageId });
                      }}
                      onOpenContact={openContact}
                    />
                    {searchOpen ? (
                      <MessageSearchPanel
                        chat={activeChat}
                        onJump={(messageId) => searchJumpRef.current?.(messageId)}
                        onClose={() => setSearchOpen(false)}
                      />
                    ) : null}
                    {starredScope ? (
                      <StarredMessagesPanel
                        chat={activeChat}
                        scope={starredScope}
                        onScope={setStarredScope}
                        onOpen={openStarredMessage}
                        onClose={() => setStarredScope(null)}
                      />
                    ) : null}
                  </div>
                </>
              ) : starredScope ? (
                <div className="flex-1 min-h-0 flex">
                  <StarredMessagesPanel
                    chat={null}
                    scope="all"
                    fill
                    onScope={setStarredScope}
                    onOpen={openStarredMessage}
                    onClose={() => setStarredScope(null)}
                  />
                </div>
              ) : (
                <EmptyChatState />
              )}
            </div>
          </>
        )}
      <ContactInfoPanel
        chatId={activeChatId}
        // The list row already knows this chat's resolved name. Handing it
        // over means the panel header is correct on FIRST PAINT, and stays
        // correct even if the /info request fails — that failure used to
        // surface as "Unknown contact" on a chat the sidebar was happily
        // naming two inches to the left.
        fallbackName={activeChat?.name || null}
        fallbackAvatarUrl={activeChat?.avatarUrl || null}
        open={contactInfoOpen && !!activeChat}
        onClose={() => setContactInfoOpen(false)}
        onOpenMemberChat={openMemberChat}
        // "Groups in common" row → that group's chat (the switch closes the drawer).
        onOpenGroup={setActiveChatId}
        onOpenStarred={() => {
          setContactInfoOpen(false);
          openStarred("chat");
        }}
      />
    </div>
  );
}

function PairingView({
  isAdmin,
  company,
  onRefresh,
}: {
  isAdmin: boolean;
  company: ReturnType<typeof useCompanySession>["state"];
  onRefresh: () => Promise<void>;
}) {
  // Admin: full QR pairing experience.
  // Non-admin: read-only "waiting for admin" splash — no QR ever rendered.
  if (isAdmin) {
    return (
      <div className="flex-1 flex flex-col min-h-0">
        <QRLogin sessionId={company.sessionId || "company"} onReady={() => { /* status flips */ }} />
      </div>
    );
  }
  return (
    <div className="flex-1 flex items-center justify-center bg-wa-panel px-8">
      <div className="max-w-sm text-center">
        <div className="w-16 h-16 mx-auto rounded-full bg-wa-header flex items-center justify-center mb-4">
          <Phone size={26} className="text-wa-text-muted" />
        </div>
        <h2 className="text-[16px] font-semibold text-wa-text tracking-tight mb-2">
          Company WhatsApp not connected
        </h2>
        <p className="text-[13px] text-wa-text-muted leading-relaxed">
          An admin needs to scan the pairing QR before this inbox comes
          online. Once they do, all team members will see chats here in
          real time — no action needed on your side.
        </p>
        <div className="mt-6 flex items-center justify-center gap-1.5 text-[12px] text-wa-text-muted">
          <Lock size={11} />
          <span>You'll never need to pair your own WhatsApp.</span>
        </div>
      </div>
    </div>
  );
}

function SyncBanner({
  chatsTotal,
  messagesTotal,
}: {
  chatsTotal: number;
  messagesTotal: number;
}) {
  return (
    <div className="px-3 py-2 bg-wa-header border-b border-wa-divider flex items-center gap-2 text-[12px]">
      <span className="relative inline-flex h-2 w-2 shrink-0">
        <span className="absolute inset-0 rounded-full bg-status-online opacity-60 animate-ping" />
        <span className="relative rounded-full h-2 w-2 bg-status-online" />
      </span>
      <span className="text-wa-text-muted">
        Syncing from phone… <span className="text-wa-text tabular-nums">{chatsTotal}</span> chats ·{" "}
        <span className="text-wa-text tabular-nums">{messagesTotal}</span> messages
      </span>
    </div>
  );
}

function SyncingEmpty() {
  return (
    <div className="flex-1 flex flex-col items-center justify-center bg-wa-panel px-6 text-center">
      <div className="w-16 h-16 rounded-full bg-wa-header flex items-center justify-center mb-4">
        <MessageSquare size={28} className="text-wa-text-muted animate-pulse" strokeWidth={1.5} />
      </div>
      <h3 className="text-[14px] font-semibold text-wa-text tracking-tight mb-1">
        Syncing chats from phone…
      </h3>
      <p className="text-[12px] text-wa-text-muted max-w-[260px] leading-relaxed">
        WhatsApp is streaming chat history. A few seconds is typical.
      </p>
    </div>
  );
}

function ConnectionBanner({
  state,
  onRetry,
}: {
  state: "connecting" | "disconnected" | "connected";
  onRetry: () => void;
}) {
  if (state === "connected") return null;
  return (
    <div className="px-3 py-1.5 bg-wa-header text-[12px] text-wa-text-muted flex items-center justify-between border-b border-wa-divider">
      <span>{state === "connecting" ? "Reconnecting…" : "Offline — updates paused"}</span>
      <button
        onClick={onRetry}
        className="text-wa-text hover:underline text-[12px]"
        type="button"
      >
        Retry
      </button>
    </div>
  );
}

function EmptyChatState() {
  return (
    <div className="flex-1 flex flex-col items-center justify-center bg-wa-panel border-t-[3px] border-wa-out px-8 text-center">
      <div className="w-32 h-32 rounded-full bg-wa-header flex items-center justify-center mb-6">
        <MessageSquare size={56} className="text-wa-text-muted" strokeWidth={1.2} />
      </div>
      <h2 className="text-2xl font-semibold text-wa-text tracking-tight mb-2">4XBO Chat</h2>
      <p className="text-[14px] text-wa-text-muted max-w-md leading-relaxed">
        Select a chat from the list to start messaging. Send images and
        documents to your customers in realtime.
      </p>
      <div className="mt-10 flex items-center gap-1.5 text-[12px] text-wa-text-muted">
        <Lock size={11} />
        <span>Your personal messages are end-to-end encrypted</span>
      </div>
    </div>
  );
}
