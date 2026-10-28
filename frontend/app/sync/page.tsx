"use client";

/**
 * Sync & Recovery — a dedicated home for the two WhatsApp maintenance actions.
 *
 * These already existed as pill buttons in the Topbar, but only on the
 * /whatsapp route: an employee who noticed a gap in history while looking at
 * any other page had to navigate back to the inbox to find them. This page
 * gives them a permanent, linkable place.
 *
 * Kept deliberately sparse — two rows, two buttons. The actions are for
 * repairing a gap, not for reading about; long explanatory copy just pushes
 * the buttons down the page.
 *
 * Admin-only, like the backend routes (/api/whatsapp/resync and /recover use
 * requireRole("admin") + CSRF). The sidebar entry is adminOnly too; anyone
 * else who opens /sync by URL gets a notice instead of buttons that 403.
 *
 * No new API surface — the calls, the payloads and the error mapping are the
 * same ones the Topbar uses, so the two entry points can never drift in
 * behaviour.
 */

import { useState } from "react";
import { Inbox, RefreshCw, ShieldAlert } from "lucide-react";

import { useAuth } from "@/components/AuthGate";
import { EmptyState } from "@/components/ui/EmptyState";

import { postJSON } from "@/lib/api";
import { notify } from "@/lib/notify";

type Busy = "sync" | "recover" | null;

export default function SyncPage() {
  const { user } = useAuth();
  const [busy, setBusy] = useState<Busy>(null);
  // Last outcome per action, so the page still says what happened after the
  // toast has faded — the toast is the notification, this is the record.
  const [lastSync, setLastSync] = useState<string | null>(null);
  const [lastRecover, setLastRecover] = useState<string | null>(null);

  async function onSync() {
    if (busy) return;
    setBusy("sync");
    try {
      const r = await postJSON<{
        ok: boolean;
        chatsSynced?: number;
        scheduledChats?: number;
        avatarsScheduled?: number;
      }>("/api/whatsapp/resync", {
        // force=true bypasses the 24h avatar cache: the user clicked the
        // button to explicitly poll WhatsApp again.
        refreshAvatars: true,
        forceAvatarCheck: true,
      });
      const chats = r?.chatsSynced ?? r?.scheduledChats ?? 0;
      const avatars = r?.avatarsScheduled ?? 0;
      const msg = chats
        ? `Recent history synced · ${chats} chats · ${avatars} avatars checking`
        : "Recent history synced successfully";
      notify.success(msg);
      setLastSync(`${msg} — ${new Date().toLocaleTimeString()}`);
    } catch (e: any) {
      const msg = mapError(e, "Sync");
      setLastSync(`${msg} — ${new Date().toLocaleTimeString()}`);
    } finally {
      // 2.5s lockout matches the Topbar control. The backend's per-user rate
      // limit (1 token / 120s) is the real throttle; this only stops the
      // double-click that would burn it for nothing.
      setTimeout(() => setBusy(null), 2500);
    }
  }

  async function onRecover() {
    if (busy) return;
    setBusy("recover");
    try {
      const r = await postJSON<{ ok: boolean; scheduledChats: number }>(
        "/api/whatsapp/recover",
        {}
      );
      const msg = r?.scheduledChats
        ? `Recovering missing messages · ${r.scheduledChats} chats queued`
        : "Recovery scheduled";
      notify.info(msg);
      setLastRecover(`${msg} — ${new Date().toLocaleTimeString()}`);
    } catch (e: any) {
      const msg = mapError(e, "Recovery");
      setLastRecover(`${msg} — ${new Date().toLocaleTimeString()}`);
    } finally {
      setTimeout(() => setBusy(null), 2500);
    }
  }

  if (user?.role !== "admin") {
    return (
      <div className="p-4 md:p-6 max-w-2xl">
        <EmptyState
          icon={ShieldAlert}
          title="Admins only"
          description="Only admins can run Sync & Recovery."
        />
      </div>
    );
  }

  return (
    <div className="p-4 md:p-6 max-w-2xl">
      <div className="space-y-3">
        <ActionCard
          icon={
            <RefreshCw
              size={18}
              className={busy === "sync" ? "animate-spin" : undefined}
            />
          }
          title="Re-sync Recent History"
          description="Recent chats. Try this first."
          buttonLabel={busy === "sync" ? "Syncing…" : "Re-sync"}
          onClick={onSync}
          disabled={busy !== null}
          busy={busy === "sync"}
          lastResult={lastSync}
        />

        <ActionCard
          icon={
            <Inbox
              size={18}
              className={busy === "recover" ? "animate-pulse" : undefined}
            />
          }
          title="Recover Missing Messages"
          description="Last 7 days, wider sweep. Slower."
          buttonLabel={busy === "recover" ? "Recovering…" : "Recover"}
          onClick={onRecover}
          disabled={busy !== null}
          busy={busy === "recover"}
          lastResult={lastRecover}
        />
      </div>
    </div>
  );
}

/** Shared error → message mapping, identical to the Topbar's. */
function mapError(e: any, what: string): string {
  if (e?.status === 409) {
    const m = `${what} already running`;
    notify.info(m);
    return m;
  }
  if (e?.status === 429) {
    const m = "Please wait before retrying";
    notify.info(m);
    return m;
  }
  if (e?.status === 503) {
    const m = "WhatsApp not connected";
    notify.info(m);
    return m;
  }
  const m = e?.message || `${what} failed`;
  notify.error(m);
  return m;
}

function ActionCard({
  icon,
  title,
  description,
  buttonLabel,
  onClick,
  disabled,
  busy,
  lastResult,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
  buttonLabel: string;
  onClick: () => void;
  disabled: boolean;
  busy: boolean;
  lastResult: string | null;
}) {
  return (
    <section className="rounded-lg border border-border-subtle bg-bg-surface p-4">
      <div className="flex items-start gap-3">
        <span className="mt-0.5 shrink-0 text-text-tertiary">{icon}</span>
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-text-primary">{title}</h2>
          <p className="mt-1 text-[13px] text-text-tertiary leading-relaxed">
            {description}
          </p>
          {lastResult && (
            <p className="mt-2 text-[12px] text-text-secondary">{lastResult}</p>
          )}
        </div>
        <button
          type="button"
          onClick={onClick}
          disabled={disabled}
          aria-busy={busy}
          className="shrink-0 h-9 px-4 rounded-full border border-border-subtle bg-bg-elevated text-text-secondary hover:text-text-primary hover:bg-bg-base disabled:opacity-60 disabled:cursor-not-allowed transition-colors text-sm font-medium"
        >
          {buttonLabel}
        </button>
      </div>
    </section>
  );
}
