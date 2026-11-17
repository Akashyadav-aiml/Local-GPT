"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import clsx from "clsx";
import { motion, AnimatePresence } from "framer-motion";
import { useNotifications } from "@/lib/hooks/useNotifications";
import { useSocketEvent } from "@/lib/realtime";
import { TICKETS_CHANGED_EVENT, getTicketCounts, getTicketingConfig } from "@/lib/ticketing";
import { canUseTelegram, getTelegramConfig, getTgUnread } from "@/lib/telegram";
import type { Role } from "@/lib/auth";
import { faceUnlockOn } from "@/lib/face";
import { canAccessCredentials } from "@/lib/credentials";
import { BrandLogo } from "@/components/ui/BrandLogo";
import { useAuth } from "@/components/AuthGate";
import {
  Users,
  MessageSquare,
  User,
  Activity,
  Settings,
  LayoutDashboard,
  Building2,
  ShieldCheck,
  Bell,
  CircleDot,
  PanelLeftClose,
  PanelLeftOpen,
  Newspaper,
  RefreshCw,
  CalendarClock,
  Download,
  Lock,
  ChevronDown,
  Ticket,
  Tags,
  Smartphone,
  ScanFace,
  Send,
} from "lucide-react";

type NavItem = {
  href: string;
  label: string;
  icon: typeof Users;
  match?: (path: string) => boolean;
  adminOnly?: boolean;
  // Shown only when it returns true for the signed-in role.
  visible?: (role: Role) => boolean;
  // Shown only while the backend has TICKETING_ENABLED=1.
  requiresTicketing?: boolean;
  // Shown only while the backend has TELEGRAM_ENABLED=1.
  requiresTelegram?: boolean;
  // Shown only while the backend has Face unlock on (DAILY_LOCK=face).
  requiresFaceLock?: boolean;
};

// Top of the sidebar, under Chat. Meetings is the Google Meet scheduler
// (/meetings frames Meet Scheduler at /meet); every user has their own
// dashboard there, so it is not adminOnly. Credentials holds client logins,
// so viewers don't get the link (the API refuses them too).
const TOP_NAV: NavItem[] = [
  { href: "/credentials", label: "Credentials", icon: Lock, visible: canAccessCredentials },
  { href: "/meetings", label: "Meetings", icon: CalendarClock },
  { href: "/employees", label: "Employees", icon: Users },
  // WhatsApp tickets (docs/ticketing-plan.md). Badge: every open ticket, for everyone.
  { href: "/tickets", label: "Tickets", icon: Ticket, requiresTicketing: true },
  // The mobile app's task board (components/development), for everyone.
  { href: "/development", label: "Development", icon: Smartphone },
  // Company Telegram inbox (docs/telegram-inbox-plan.md). Admin + operator; only while TELEGRAM_ENABLED=1.
  { href: "/telegram", label: "Telegram", icon: Send, visible: canUseTelegram, requiresTelegram: true },
];

const TICKET_POLL_MS = 60_000;

// Every not-done ticket (the Open now tile), for the Tickets badge, shown to
// every employee whoever opened the ticket. Refreshed on a timer, when the tab
// is shown again, on navigation, after a change in this tab
// (TICKETS_CHANGED_EVENT) and on the server's `ticketing:changed`.
function useTicketBadge(path: string, on: boolean) {
  const [open, setOpen] = useState(0);
  const load = useCallback(() => {
    if (!on || document.hidden) return;
    getTicketCounts()
      .then((c) => setOpen(c.openNow))
      .catch(() => {});
  }, [on]);
  useEffect(() => {
    load();
    const id = window.setInterval(load, TICKET_POLL_MS);
    document.addEventListener("visibilitychange", load);
    window.addEventListener(TICKETS_CHANGED_EVENT, load);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", load);
      window.removeEventListener(TICKETS_CHANGED_EVENT, load);
    };
  }, [path, load]);
  const timer = useRef<number | null>(null);
  useSocketEvent(
    "ticketing:changed",
    () => {
      if (timer.current) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(load, 300);
    },
    [load]
  );
  return open;
}

// Unread Telegram messages, for the Telegram badge. Refreshed on a timer, when
// the tab is shown again, on navigation and (debounced) on `tg:chats` /
// `tg:message` from the server.
function useTelegramBadge(path: string, on: boolean) {
  const [unread, setUnread] = useState(0);
  const load = useCallback(() => {
    if (!on || document.hidden) return;
    getTgUnread()
      .then((u) => setUnread(u.total))
      .catch(() => {});
  }, [on]);
  useEffect(() => {
    if (!on) setUnread(0);
    load();
    const id = window.setInterval(load, TICKET_POLL_MS);
    document.addEventListener("visibilitychange", load);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", load);
    };
  }, [path, load, on]);
  const timer = useRef<number | null>(null);
  const nudge = useCallback(() => {
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(load, 500);
  }, [load]);
  useSocketEvent("tg:chats", nudge, [nudge]);
  useSocketEvent("tg:message", nudge, [nudge]);
  // Connect / disconnect / "Delete Telegram data" change the totals too.
  useSocketEvent("tg:status", nudge, [nudge]);
  return unread;
}
// Everything else is pinned to the bottom of the sidebar.
// Chat Tags (/admin/tags) and Canned Replies (/settings/canned-replies) are
// intentionally NOT listed here — they were removed from navigation per request.
// The routes, pages, APIs, DB tables, and permissions are all left intact and
// still reachable by URL; this is a navigation-visibility change only.
const BOTTOM_NAV: NavItem[] = [
  { href: "/admin/system-health", label: "System Health", icon: Activity, adminOnly: true },
  // Admin-only, like /api/whatsapp/{resync,recover} (requireRole admin + CSRF).
  { href: "/sync", label: "Sync & Recovery", icon: RefreshCw, adminOnly: true },
  { href: "/news-bot", label: "Forex News", icon: Newspaper, adminOnly: true },
  // Admin side of Ticketing: Group tags (each client's groups under one tag) and Settings.
  {
    href: "/ticketing/tags",
    label: "Ticketing",
    icon: Tags,
    adminOnly: true,
    requiresTicketing: true,
    match: (p) => p === "/ticketing" || p.startsWith("/ticketing/"),
  },
  { href: "/apps", label: "Download Apps", icon: Download },
];

// Whether the backend has Ticketing on (asked once).
function useTicketingEnabled() {
  const [on, setOn] = useState(false);
  useEffect(() => {
    getTicketingConfig()
      .then((c) => setOn(c.enabled))
      .catch(() => setOn(false));
  }, []);
  return on;
}

// Whether the backend has Telegram on (asked once, only for roles that use it).
function useTelegramEnabled(role: Role) {
  const [on, setOn] = useState(false);
  const allowed = canUseTelegram(role);
  useEffect(() => {
    if (!allowed) {
      setOn(false);
      return;
    }
    getTelegramConfig()
      .then((c) => setOn(c.enabled))
      .catch(() => setOn(false));
  }, [allowed]);
  return on;
}
// Last item of the sidebar: a Settings group that opens to show these.
const SETTINGS_NAV: NavItem[] = [
  { href: "/settings/notifications", label: "Notifications", icon: Bell },
  { href: "/settings/security", label: "Face unlock", icon: ScanFace, requiresFaceLock: true },
  { href: "/issues", label: "Issues", icon: CircleDot },
];

const STORAGE_KEY = "portal-sidebar-collapsed";

export function Sidebar({
  role,
  mobileOpen,
  onMobileClose,
}: {
  role: Role;
  mobileOpen: boolean;
  onMobileClose: () => void;
}) {
  const isAdmin = role === "admin";
  const path = usePathname() || "";
  const [collapsed, setCollapsed] = useState(false);
  const { unreadTotal } = useNotifications();
  const unreadLabel = unreadTotal > 99 ? "99+" : String(unreadTotal);
  const ticketingOn = useTicketingEnabled();
  const openTickets = useTicketBadge(path, ticketingOn);
  const telegramOn = useTelegramEnabled(role);
  const telegramUnread = useTelegramBadge(path, telegramOn);
  const faceLockOn = faceUnlockOn(useAuth().user?.faceLock);

  useEffect(() => {
    if (typeof window === "undefined") return;
    setCollapsed(window.localStorage.getItem(STORAGE_KEY) === "1");
  }, []);

  function toggleCollapsed() {
    const next = !collapsed;
    setCollapsed(next);
    if (typeof window !== "undefined") {
      window.localStorage.setItem(STORAGE_KEY, next ? "1" : "0");
    }
  }

  const shown = (it: NavItem) =>
    (!it.adminOnly || isAdmin) &&
    (!it.visible || it.visible(role)) &&
    (!it.requiresTicketing || ticketingOn) &&
    (!it.requiresTelegram || telegramOn) &&
    (!it.requiresFaceLock || faceLockOn);

  function isActive(it: NavItem): boolean {
    if (it.match) return it.match(path);
    return path === it.href || path.startsWith(it.href + "/");
  }

  // Open while one of its pages is showing; otherwise the user toggles it.
  const settingsActive = SETTINGS_NAV.some(isActive);
  const [settingsOpen, setSettingsOpen] = useState(settingsActive);
  useEffect(() => {
    if (settingsActive) setSettingsOpen(true);
  }, [settingsActive]);

  const waActive = path === "/whatsapp" || path.startsWith("/whatsapp/");

  const renderItems = (
    <>
      <Link
        href="/whatsapp"
        onClick={onMobileClose}
        title={collapsed ? "Chat" : undefined}
        aria-label="Chat"
        className={clsx(
          "group w-full flex items-center gap-3 px-3 py-2 rounded-lg transition-colors text-sm font-medium",
          waActive
            ? "bg-text-accent/10 text-text-accent"
            : "text-text-secondary hover:bg-bg-elevated hover:text-text-primary",
        )}
      >
        <span className="relative shrink-0">
          <MessageSquare
            size={22}
            strokeWidth={waActive ? 2.2 : 1.8}
          />
          {/* Collapsed rail: dot anchored to the icon since the label/count
              is hidden. */}
          {collapsed && unreadTotal > 0 && (
            <span
              className="absolute -top-1.5 -right-1.5 min-w-[16px] h-4 px-1 rounded-full bg-status-online text-bg-base text-[10px] font-bold inline-flex items-center justify-center"
              aria-hidden
            >
              {unreadLabel}
            </span>
          )}
        </span>
        {!collapsed && <span className="truncate">Chat</span>}
        {!collapsed && unreadTotal > 0 && (
          <span className="ml-auto min-w-[20px] h-5 px-1.5 rounded-full bg-status-online text-bg-base text-[11px] font-bold inline-flex items-center justify-center shrink-0">
            {unreadLabel}
          </span>
        )}
        {waActive && !collapsed && unreadTotal === 0 && (
          <motion.span
            layoutId="active-pill"
            className="ml-auto w-1.5 h-1.5 rounded-full bg-text-accent"
          />
        )}
      </Link>
      {TOP_NAV.filter(shown).map(navLink)}
    </>
  );

  function navLink(it: NavItem) {
    const Icon = it.icon;
    const active = isActive(it);
    const count = it.href === "/tickets" ? openTickets : it.href === "/telegram" ? telegramUnread : 0;
    const countLabel = count > 99 ? "99+" : String(count);
    const countCls = it.href === "/telegram" ? "bg-status-online text-bg-base" : "bg-text-accent text-bg-base";
    const countTitle =
      count <= 0
        ? undefined
        : it.href === "/telegram"
          ? `${count} unread message${count === 1 ? "" : "s"}`
          : `${count} open ticket${count === 1 ? "" : "s"}`;
    return (
      <Link
        key={it.href}
        href={it.href}
        onClick={onMobileClose}
        title={collapsed ? (countTitle ? `${it.label}: ${countTitle}` : it.label) : countTitle}
        aria-label={countTitle ? `${it.label}, ${countTitle}` : it.label}
        className={clsx(
          "group flex items-center gap-3 px-3 py-2 rounded-lg transition-colors text-sm font-medium",
          active
            ? "bg-text-accent/10 text-text-accent"
            : "text-text-secondary hover:bg-bg-elevated hover:text-text-primary",
        )}
      >
        <span className="relative shrink-0">
          <Icon size={22} strokeWidth={active ? 2.2 : 1.8} />
          {collapsed && count > 0 && (
            <span
              className={clsx(
                "absolute -top-1.5 -right-1.5 min-w-[16px] h-4 px-1 rounded-full text-[10px] font-bold inline-flex items-center justify-center",
                countCls,
              )}
              aria-hidden
            >
              {countLabel}
            </span>
          )}
        </span>
        {!collapsed && <span className="truncate">{it.label}</span>}
        {!collapsed && count > 0 && (
          <span
            className={clsx(
              "ml-auto min-w-[20px] h-5 px-1.5 rounded-full text-[11px] font-bold inline-flex items-center justify-center shrink-0",
              countCls,
            )}
            aria-hidden
          >
            {countLabel}
          </span>
        )}
        {active && !collapsed && count === 0 && (
          <motion.span
            layoutId="active-pill"
            className="ml-auto w-1.5 h-1.5 rounded-full bg-text-accent"
          />
        )}
      </Link>
    );
  }

  const renderBottom = (
    <div className="shrink-0 max-h-[55%] overflow-y-auto px-2 py-3 space-y-1 border-t border-border-subtle">
      {BOTTOM_NAV.filter(shown).map(navLink)}
      <button
        type="button"
        onClick={() => setSettingsOpen((o) => !o)}
        aria-expanded={settingsOpen}
        title={collapsed ? "Settings" : undefined}
        aria-label="Settings"
        className={clsx(
          "w-full flex items-center gap-3 px-3 py-2 rounded-lg transition-colors text-sm font-medium",
          settingsActive && !settingsOpen
            ? "bg-text-accent/10 text-text-accent"
            : "text-text-secondary hover:bg-bg-elevated hover:text-text-primary",
        )}
      >
        <Settings size={22} strokeWidth={settingsActive ? 2.2 : 1.8} className="shrink-0" />
        {!collapsed && <span className="truncate">Settings</span>}
        {!collapsed && (
          <ChevronDown
            size={15}
            aria-hidden
            className={clsx("ml-auto shrink-0 transition-transform duration-200", settingsOpen && "rotate-180")}
          />
        )}
      </button>
      {settingsOpen && (
        <div
          className={clsx(
            "space-y-1",
            collapsed ? "mx-2 border-y border-border-subtle py-1" : "ml-[1.3rem] pl-2 border-l border-border-subtle",
          )}
        >
          {SETTINGS_NAV.filter(shown).map(navLink)}
        </div>
      )}
    </div>
  );

  return (
    <>
      {/* Desktop sidebar.
          `relative` is load-bearing — without it, `z-10` has no effect
          (static-positioned elements ignore z-index) and the sidebar
          can stack BELOW the chat-list panel on browsers that paint
          siblings in DOM order regardless of declared z-index. `shrink-0`
          guarantees the column width is never compressed by the chat
          list growing into it. */}
      <aside
        className={clsx(
          "hidden md:flex relative z-10 shrink-0 flex-col border-r border-border-subtle bg-bg-surface transition-[width] duration-200",
          collapsed ? "w-20" : "w-60",
        )}
      >
        <div className="h-14 flex items-center justify-between px-3 border-b border-border-subtle">
          {!collapsed ? (
            <div className="flex items-center gap-2 px-2">
              <BrandLogo className="w-7 h-7" />
              <div className="font-semibold text-text-primary text-sm tracking-tight">
                4XBO Support
              </div>
            </div>
          ) : (
            <BrandLogo className="w-7 h-7 mx-auto" />
          )}
          <button
            type="button"
            onClick={toggleCollapsed}
            className="p-1.5 rounded-md text-text-tertiary hover:bg-bg-elevated hover:text-text-primary transition-colors"
            aria-label={collapsed ? "expand sidebar" : "collapse sidebar"}
          >
            {collapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
          </button>
        </div>
        <nav className="flex-1 px-2 py-4 space-y-1 overflow-y-auto">{renderItems}</nav>
        {renderBottom}
      </aside>

      {/* Mobile drawer */}
      <AnimatePresence>
        {mobileOpen && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.15 }}
              onClick={onMobileClose}
              className="md:hidden fixed inset-0 z-40 bg-[var(--scrim)]"
              aria-hidden
            />
            <motion.aside
              initial={{ x: "-100%" }}
              animate={{ x: 0 }}
              exit={{ x: "-100%" }}
              transition={{ duration: 0.2, ease: "easeOut" }}
              className="app-safe-top md:hidden fixed inset-y-0 left-0 z-50 w-[260px] bg-bg-surface border-r border-border-subtle flex flex-col"
            >
              <div className="h-14 flex items-center gap-2 px-4 border-b border-border-subtle">
                <BrandLogo className="w-7 h-7" />
                <div className="font-semibold text-text-primary text-sm tracking-tight">
                  4XBO Support
                </div>
              </div>
              <nav className="flex-1 px-2 py-4 space-y-1 overflow-y-auto">{renderItems}</nav>
              {renderBottom}
            </motion.aside>
          </>
        )}
      </AnimatePresence>
    </>
  );
}
