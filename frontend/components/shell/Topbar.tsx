"use client";
import { useState, useRef, useEffect } from "react";
import { useRouter, usePathname } from "next/navigation";
import clsx from "clsx";
import {
  Menu,
  Sun,
  Moon,
  Bell,
  LogOut,
  ChevronDown,
  RefreshCw,
  Inbox,
  PowerOff,
  Loader2,
} from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";
import { useAuth } from "@/components/AuthGate";
import { logout } from "@/lib/auth";
import { useTheme } from "@/lib/theme";
import { notify } from "@/lib/notify";
import { postJSON } from "@/lib/api";
import { useCompanySession } from "@/lib/company-session";
import PresenceIndicator from "@/components/PresenceIndicator";

const TITLES: Array<{ test: (p: string) => boolean; label: string }> = [
  { test: (p) => p === "/", label: "Dashboard" },
  { test: (p) => p === "/whatsapp" || p.startsWith("/whatsapp/"), label: "4XBO Chat" },
  { test: (p) => p.startsWith("/employees/new"), label: "New employee" },
  { test: (p) => /^\/employees\/\d+/.test(p), label: "Employee" },
  { test: (p) => p === "/employees", label: "Employees" },
  { test: (p) => p === "/me", label: "My profile" },
  { test: (p) => p.startsWith("/me/change-password"), label: "Change password" },
  { test: (p) => p === "/admin/activity", label: "Activity" },
  { test: (p) => p === "/admin/users", label: "Users" },
  { test: (p) => p === "/admin/departments", label: "Departments" },
  { test: (p) => p === "/admin/presence", label: "Presence" },
  { test: (p) => p === "/admin/settings", label: "Settings" },
  { test: (p) => p === "/admin/system-health", label: "System Health" },
  { test: (p) => p === "/admin/whatsapp-status", label: "WhatsApp Status" },
];

function pageTitle(path: string): string {
  return TITLES.find((t) => t.test(path))?.label || "4XBO Support";
}

export function Topbar({ onMobileMenu }: { onMobileMenu: () => void }) {
  const { user, reload } = useAuth();
  const router = useRouter();
  const path = usePathname() || "/";
  const { resolved, toggle } = useTheme();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  // WhatsApp maintenance buttons live in the Topbar center cluster so
  // every logged-in user can self-service repair their inbox view from
  // anywhere — without diving into the WhatsApp module sub-toolbar.
  // Only rendered on the /whatsapp route so the buttons don't clutter
  // unrelated pages (Employees, etc.).
  const onWhatsApp = path === "/whatsapp" || path.startsWith("/whatsapp/");
  const [syncing, setSyncing] = useState(false);
  const [recovering, setRecovering] = useState(false);

  async function onSync() {
    if (syncing) return;
    setSyncing(true);
    try {
      const r = await postJSON<{
        ok: boolean;
        chatsSynced?: number;
        scheduledChats?: number;
        avatarsChecked?: number;
        avatarsScheduled?: number;
      }>("/api/whatsapp/resync", {
        // Always refresh avatars on user-triggered re-sync. force=true
        // bypasses the 24h cache window since the admin clicked the
        // button to explicitly poll WhatsApp again.
        refreshAvatars: true,
        forceAvatarCheck: true,
      });
      const chats = r?.chatsSynced ?? r?.scheduledChats ?? 0;
      const avatars = r?.avatarsScheduled ?? 0;
      notify.success(
        chats
          ? `Recent history synced · ${chats} chats · ${avatars} avatars checking`
          : "Recent history synced successfully"
      );
    } catch (e: any) {
      if (e?.status === 409) notify.info("Sync already running");
      else if (e?.status === 429) notify.info("Please wait before retrying");
      else if (e?.status === 503) notify.info("WhatsApp not connected");
      else notify.error(e?.message || "Sync failed");
    } finally {
      // 2.5s lockout matches the legacy in-widget control. Backend rate
      // limit is the real throttle; this just stops UI double-clicks.
      setTimeout(() => setSyncing(false), 2500);
    }
  }

  async function onRecover() {
    if (recovering) return;
    setRecovering(true);
    try {
      const r = await postJSON<{ ok: boolean; scheduledChats: number }>(
        "/api/whatsapp/recover",
        {}
      );
      notify.info(
        r?.scheduledChats
          ? `Recovering missing messages · ${r.scheduledChats} chats queued`
          : "Recovery scheduled"
      );
    } catch (e: any) {
      if (e?.status === 409) notify.info("Recovery already running");
      else if (e?.status === 429) notify.info("Please wait before retrying");
      else if (e?.status === 503) notify.info("WhatsApp not connected");
      else notify.error(e?.message || "Recovery failed");
    } finally {
      setTimeout(() => setRecovering(false), 2500);
    }
  }

  // Company WhatsApp disconnect — admin-only menu entry below the user
  // identity block. Reuses the same `disconnect()` from CompanySession
  // that the legacy in-widget icon used, so there's exactly one place
  // where the disconnect side-effect lives.
  const { disconnect: disconnectCompanyWhatsApp } = useCompanySession();
  const [confirmDisconnectOpen, setConfirmDisconnectOpen] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);

  async function performDisconnect() {
    if (disconnecting) return;
    setDisconnecting(true);
    try {
      await disconnectCompanyWhatsApp();
      notify.success("4XBO disconnected successfully");
      setConfirmDisconnectOpen(false);
      setMenuOpen(false);
      // Take the user to the WhatsApp page where the QR re-pair screen
      // will surface for admins. If they're already there, this is a
      // no-op.
      if (!path.startsWith("/whatsapp")) {
        router.push("/whatsapp");
      }
    } catch (e: any) {
      notify.error(e?.message || "Failed to disconnect 4XBO");
    } finally {
      setDisconnecting(false);
    }
  }

  useEffect(() => {
    function onClick(e: MouseEvent) {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    }
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, []);

  async function onLogout() {
    try {
      await logout();
      notify.success("Signed out");
    } catch {
      notify.info("Signed out locally");
    }
    await reload();
    router.replace("/login");
  }

  if (!user) return null;

  // Pick the first non-blank label among displayName/username, then take the
  // first letter of up to two whitespace-separated tokens. `.filter(Boolean)`
  // drops empty entries produced by leading/trailing whitespace in the
  // source string (which would otherwise inject undefined slots into the
  // join and leave a blank disc on certain HR-profile rows). Final `|| "?"`
  // is the last-line guarantee that the Avatar pill always paints a
  // visible character — required for non-admin users whose profile has a
  // single non-Latin glyph (Hindi, Chinese) that some system fonts won't
  // render as a glyph and would otherwise show as an empty tofu square.
  const labelForInitials =
    (user.displayName && user.displayName.trim()) ||
    (user.username && user.username.trim()) ||
    "?";
  const initials =
    labelForInitials
      .split(/\s+/)
      .map((s) => s[0])
      .filter(Boolean)
      .slice(0, 2)
      .join("")
      .toUpperCase() || "?";

  return (
    <header className="h-16 flex items-center justify-between gap-3 px-4 md:px-6 border-b border-border-subtle bg-bg-surface/80 backdrop-blur sticky top-0 z-30">
      <div className="flex items-center gap-3 min-w-0">
        <button
          type="button"
          onClick={onMobileMenu}
          className="md:hidden -ml-1 min-w-11 min-h-11 inline-flex items-center justify-center rounded-md text-text-secondary hover:bg-bg-elevated hover:text-text-primary transition-colors"
          aria-label="open menu"
        >
          <Menu size={20} />
        </button>
        <h1 className="text-base font-semibold text-text-primary tracking-tight truncate">
          {pageTitle(path)}
        </h1>
      </div>

      {/*
        WhatsApp maintenance cluster — pill buttons with icon + label.
        Centered horizontally between the left title and right controls
        via the parent's `justify-between` + this flex child's own
        flex-1 wrapper would over-stretch; instead we use a fixed flex
        item that absolute-centers within the gap available. Hidden on
        non-WhatsApp routes to avoid clutter elsewhere in the portal.

        Responsive:
          * desktop (lg+) : icon + full label
          * tablet  (sm-md) : icon + short label ("Re-sync" / "Recover")
          * mobile  (<sm)   : icon-only (text hidden)
        Width never collapses past the icon — prevents layout shift when
        the label flips between "Syncing…" and "Re-sync Recent History".
      */}
      {onWhatsApp && (
        <div className="flex items-center gap-3 mx-auto">
          <button
            type="button"
            onClick={onSync}
            disabled={syncing}
            aria-busy={syncing}
            title="Re-sync Recent History"
            aria-label="Re-sync recent history"
            className="h-9 inline-flex items-center gap-2 px-2 sm:px-3 rounded-full border border-border-subtle bg-bg-surface hover:bg-bg-elevated text-text-secondary hover:text-text-primary disabled:opacity-60 disabled:cursor-not-allowed transition-colors text-sm font-medium"
          >
            <RefreshCw
              size={14}
              className={syncing ? "animate-spin" : undefined}
            />
            <span className="hidden lg:inline">
              {syncing ? "Syncing…" : "Re-sync Recent History"}
            </span>
            <span className="hidden sm:inline lg:hidden">
              {syncing ? "Syncing" : "Re-sync"}
            </span>
          </button>
          <button
            type="button"
            onClick={onRecover}
            disabled={recovering}
            aria-busy={recovering}
            title="Recover Missing Messages"
            aria-label="Recover missing messages"
            className="h-9 inline-flex items-center gap-2 px-2 sm:px-3 rounded-full border border-border-subtle bg-bg-surface hover:bg-bg-elevated text-text-secondary hover:text-text-primary disabled:opacity-60 disabled:cursor-not-allowed transition-colors text-sm font-medium"
          >
            <Inbox
              size={14}
              className={recovering ? "animate-pulse" : undefined}
            />
            <span className="hidden lg:inline">
              {recovering ? "Recovering…" : "Recover Missing Messages"}
            </span>
            <span className="hidden sm:inline lg:hidden">
              {recovering ? "Recovering" : "Recover"}
            </span>
          </button>
        </div>
      )}

      <div className="flex items-center gap-2">
        <PresenceIndicator />
        <button
          type="button"
          onClick={toggle}
          className="min-w-11 min-h-11 inline-flex items-center justify-center rounded-md text-text-secondary hover:bg-bg-elevated hover:text-text-primary transition-colors"
          aria-label={resolved === "dark" ? "switch to light theme" : "switch to dark theme"}
          title="Toggle theme"
        >
          <AnimatePresence mode="wait" initial={false}>
            <motion.span
              key={resolved}
              initial={{ rotate: -90, opacity: 0 }}
              animate={{ rotate: 0, opacity: 1 }}
              exit={{ rotate: 90, opacity: 0 }}
              transition={{ duration: 0.18 }}
              className="inline-flex"
            >
              {resolved === "dark" ? <Sun size={16} /> : <Moon size={16} />}
            </motion.span>
          </AnimatePresence>
        </button>

        <button
          type="button"
          className="min-w-11 min-h-11 inline-flex items-center justify-center rounded-md text-text-secondary hover:bg-bg-elevated hover:text-text-primary transition-colors relative"
          aria-label="notifications"
          title="Notifications"
          onClick={() => notify.info("No new notifications")}
        >
          <Bell size={16} />
        </button>

        <div className="h-6 w-px bg-border-subtle mx-1 hidden sm:block" />

        <div className="relative" ref={menuRef}>
          <button
            type="button"
            onClick={() => setMenuOpen((v) => !v)}
            className={clsx(
              "flex items-center gap-2 pl-1 pr-2 py-1 rounded-md text-sm hover:bg-bg-elevated transition-colors",
              menuOpen && "bg-bg-elevated",
            )}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
          >
            <Avatar initials={initials} src={user.photoUrl} />
            <div className="hidden sm:block text-left">
              <div className="text-sm font-medium text-text-primary leading-tight truncate max-w-[140px]">
                {user.displayName || user.username}
              </div>
              <div className="text-[11px] text-text-tertiary capitalize leading-tight">
                {user.role}
              </div>
            </div>
            <ChevronDown size={14} className="text-text-tertiary hidden sm:block" />
          </button>

          <AnimatePresence>
            {menuOpen && (
              <motion.div
                initial={{ opacity: 0, y: -4, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -4, scale: 0.98 }}
                transition={{ duration: 0.12 }}
                role="menu"
                className="absolute right-0 top-full mt-2 w-56 bg-bg-surface border border-border-subtle rounded-lg shadow-xl overflow-hidden"
              >
                <div className="px-3 py-2.5 border-b border-border-subtle">
                  <div className="text-sm font-medium text-text-primary truncate">
                    {user.displayName || user.username}
                  </div>
                  <div className="text-xs text-text-tertiary capitalize">{user.role}</div>
                </div>
                {/* Admin-only: Disconnect company WhatsApp. Opens a
                    confirmation modal before calling the shared
                    `disconnect()` from CompanySession — same handler the
                    legacy in-widget icon used. */}
                {user.role === "admin" && (
                  <div className="border-t border-border-subtle">
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => setConfirmDisconnectOpen(true)}
                      disabled={disconnecting}
                      aria-busy={disconnecting}
                      className="w-full flex items-center gap-2 px-3 py-2 text-sm text-text-secondary hover:bg-bg-elevated hover:text-status-offline disabled:opacity-60 disabled:cursor-not-allowed transition-colors text-left"
                    >
                      {disconnecting ? (
                        <Loader2 size={14} className="animate-spin" />
                      ) : (
                        <PowerOff size={14} />
                      )}
                      {disconnecting
                        ? "Disconnecting…"
                        : "Disconnect 4XBO"}
                    </button>
                  </div>
                )}
                <div className="border-t border-border-subtle">
                  <button
                    type="button"
                    role="menuitem"
                    onClick={onLogout}
                    className="w-full flex items-center gap-2 px-3 py-2 text-sm text-text-secondary hover:bg-bg-elevated hover:text-text-primary transition-colors text-left"
                  >
                    <LogOut size={14} />
                    Sign out
                  </button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </div>

      {/* Disconnect confirmation modal. Mounted at the header root so
          the scrim overlays the entire viewport regardless of which
          page is below. Same z-stack tier as the mobile sidebar drawer
          (z-50) but renders above it since AnimatePresence keeps it
          last in DOM order while open. */}
      <AnimatePresence>
        {confirmDisconnectOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.12 }}
            className="fixed inset-0 z-[60] bg-[var(--scrim)] flex items-center justify-center px-4"
            onClick={(e) => {
              if (e.target === e.currentTarget && !disconnecting) {
                setConfirmDisconnectOpen(false);
              }
            }}
            role="dialog"
            aria-modal="true"
            aria-labelledby="disconnect-confirm-title"
          >
            <motion.div
              initial={{ opacity: 0, y: 8, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 8, scale: 0.98 }}
              transition={{ duration: 0.14 }}
              className="w-full max-w-sm bg-bg-surface border border-border-subtle rounded-lg shadow-xl p-5"
            >
              <h2
                id="disconnect-confirm-title"
                className="text-base font-semibold text-text-primary"
              >
                Disconnect 4XBO?
              </h2>
              <p className="mt-2 text-sm text-text-secondary leading-relaxed">
                This will disconnect the 4XBO session. Employees will no
                longer be able to send or receive messages until the
                admin reconnects.
              </p>
              <div className="mt-5 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmDisconnectOpen(false)}
                  disabled={disconnecting}
                  className="h-9 px-3 rounded-md text-sm font-medium text-text-secondary hover:bg-bg-elevated disabled:opacity-60 disabled:cursor-not-allowed transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={performDisconnect}
                  disabled={disconnecting}
                  aria-busy={disconnecting}
                  className="h-9 px-4 rounded-md text-sm font-semibold bg-status-offline text-white inline-flex items-center gap-2 hover:opacity-90 disabled:opacity-60 disabled:cursor-not-allowed transition-opacity"
                >
                  {disconnecting && (
                    <Loader2 size={14} className="animate-spin" />
                  )}
                  {disconnecting ? "Disconnecting…" : "Disconnect"}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </header>
  );
}

function Avatar({ initials, src }: { initials: string; src?: string | null }) {
  if (src) {
    // eslint-disable-next-line @next/next/no-img-element
    return (
      <img
        src={src.startsWith("http") || src.startsWith("/") ? src : "/" + src}
        alt=""
        className="w-7 h-7 rounded-full object-cover bg-bg-elevated"
      />
    );
  }
  return (
    <div className="w-7 h-7 rounded-full bg-text-accent/15 text-text-accent flex items-center justify-center text-xs font-semibold">
      {initials}
    </div>
  );
}
