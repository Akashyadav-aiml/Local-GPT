"use client";

/**
 * Meetings — the Google Meet scheduler inside the portal.
 *
 * The scheduler is its own app (`Meet Scheduler/`, a separate Node process)
 * that next.config.js proxies at /meet on this origin. This page frames its
 * panel same-origin under a portal header (same layout as Forex News). There
 * is no second sign-in: the scheduler reads the portal session cookie and asks
 * /api/auth/me who it belongs to (Meet Scheduler/src/crm.js). Each user
 * connects their own Google account once; their meetings, Meet links and
 * emails then run on it. Framed, the panel hides its own top bar
 * (Meet Scheduler/public/js/theme.js adds `in-portal`), so this header carries
 * the Google status and the shortcuts.
 *
 * Connect Google cannot run in a frame (Google refuses to be framed), so the
 * panel sends the whole window to /meet/auth/google, and Google's answer comes
 * back here as /meetings?google=<result>&welcome=<…>. This page hands those on
 * to the panel, which shows the result, and drops them from the address.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { CalendarClock, CalendarPlus, RefreshCw, Settings2, Video } from "lucide-react";

import { useTheme } from "@/lib/theme";
import { isNativeApp } from "@/lib/native/capacitor";

const PANEL = "/meet/admin";
const FORWARD = ["google", "welcome"] as const;

type Status = "checking" | "ready" | "down";

// The parts of the panel's GET /api/admin/overview this header shows.
type Overview = {
  me: { email: string | null };
  googleConnected: boolean;
  google: { required: boolean; account: string | null; authError: string | null };
};

export default function MeetingsPage() {
  const { resolved } = useTheme();
  const frame = useRef<HTMLIFrameElement>(null);
  const [src, setSrc] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>("checking");
  const [native, setNative] = useState(false);
  const [info, setInfo] = useState<Overview | null>(null);
  // Strict Mode runs effects twice in dev; the second run would read the
  // address this one already cleaned and drop the result.
  const handedOver = useRef(false);

  useEffect(() => {
    if (handedOver.current) return;
    handedOver.current = true;
    const here = new URLSearchParams(window.location.search);
    const pass = new URLSearchParams();
    for (const k of FORWARD) {
      const v = here.get(k);
      if (v) pass.set(k, v);
    }
    setSrc(pass.toString() ? `${PANEL}?${pass}` : PANEL);
    if (window.location.search) window.history.replaceState(null, "", window.location.pathname);
    setNative(isNativeApp());
  }, []);

  // A stopped scheduler would otherwise show the proxy's error page in the frame.
  const check = useCallback(async () => {
    setStatus("checking");
    try {
      const r = await fetch("/meet/api/public/config", { cache: "no-store" });
      setStatus(r.ok ? "ready" : "down");
    } catch {
      setStatus("down");
    }
  }, []);
  useEffect(() => {
    check();
  }, [check]);

  // Google status for the header. Read again on every frame load, because
  // connecting, reconnecting and disconnecting all reload the panel.
  const loadInfo = useCallback(async () => {
    try {
      const r = await fetch("/meet/api/admin/overview", { cache: "no-store" });
      setInfo(r.ok ? ((await r.json()) as Overview) : null);
    } catch {
      setInfo(null);
    }
  }, []);

  // The panel follows the portal's theme. Both use data-theme="dark" on <html>.
  // Its theme.js reads `ms-theme` (same origin) before paint, so a reload in the
  // frame starts in the right theme; the attribute covers the frame already shown.
  const applyTheme = useCallback(() => {
    try {
      window.localStorage.setItem("ms-theme", resolved);
      const root = frame.current?.contentDocument?.documentElement;
      if (!root) return;
      if (resolved === "dark") root.dataset.theme = "dark";
      else delete root.dataset.theme;
    } catch {
      // Storage blocked or frame not readable yet: the next load applies it.
    }
  }, [resolved]);
  useEffect(applyTheme, [applyTheme]);

  const onFrameLoad = useCallback(() => {
    applyTheme();
    loadInfo();
  }, [applyTheme, loadInfo]);

  // Header shortcuts open a section of the panel (its hash router).
  const openSection = useCallback((section: string) => {
    try {
      const w = frame.current?.contentWindow;
      if (w) w.location.hash = section;
    } catch {
      // Frame not ready yet.
    }
  }, []);

  const usable = Boolean(info && !info.google.required);
  const needsReconnect = Boolean(info?.google.authError);
  const statusLabel = !info
    ? null
    : info.google.required
      ? "Google not connected"
      : needsReconnect
        ? "Reconnect Google"
        : info.google.account || info.me.email || "Google connected";

  return (
    <div className="h-full flex flex-col">
      {/* Header */}
      <div className="shrink-0 border-b border-border-subtle bg-bg-surface px-4 md:px-6 py-4">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-text-accent/10 flex items-center justify-center shrink-0">
              <CalendarClock size={18} className="text-text-accent" />
            </div>
            <div className="min-w-0">
              <h1 className="text-lg font-semibold text-text-primary tracking-tight">Meetings</h1>
              <p className="text-xs text-text-tertiary truncate">
                Google Meet · booking links · scheduling · reminders
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 min-w-0">
            {statusLabel && (
              <span
                className="inline-flex items-center gap-1.5 min-w-0 max-w-[260px] text-xs text-text-secondary"
                title={statusLabel}
              >
                <span
                  className={clsx(
                    "w-2 h-2 rounded-full shrink-0",
                    usable && !needsReconnect ? "bg-status-online" : "bg-status-away",
                  )}
                  aria-hidden
                />
                <span className="truncate">{statusLabel}</span>
              </span>
            )}
            {usable && info?.googleConnected && !needsReconnect && (
              <button
                type="button"
                onClick={() => openSection("instant")}
                title="Start a Google Meet now and copy its link"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium border border-border-subtle text-text-primary hover:bg-bg-elevated transition-colors"
              >
                <Video size={15} />
                Instant meeting
              </button>
            )}
            {usable && (
              <button
                type="button"
                onClick={() => openSection("schedule")}
                title="Schedule a meeting"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium bg-text-accent text-bg-base hover:opacity-90 transition-opacity"
              >
                <CalendarPlus size={15} />
                Schedule meeting
              </button>
            )}
            {usable && (
              <button
                type="button"
                onClick={() => openSection("settings")}
                title="Meeting settings"
                aria-label="Meeting settings"
                className="p-2 rounded-lg text-text-tertiary hover:bg-bg-elevated hover:text-text-primary transition-colors"
              >
                <Settings2 size={16} />
              </button>
            )}
          </div>
        </div>
      </div>

      {native && (
        <p className="shrink-0 px-4 md:px-6 py-2 text-[12px] text-text-secondary border-b border-border-subtle bg-bg-surface">
          Google does not allow its sign-in inside apps. To connect your Google account, open 4XBO
          Portal in a web browser once; after that, Meetings works here too.
        </p>
      )}

      {/* Body */}
      {status === "down" ? (
        <div className="flex-1 overflow-y-auto bg-bg-base">
          <div className="max-w-2xl mx-auto p-4 md:p-6">
            <section className="rounded-lg border border-border-subtle bg-bg-surface p-4">
              <div className="flex items-start gap-3">
                <span className="mt-0.5 shrink-0 text-text-tertiary">
                  <CalendarClock size={18} />
                </span>
                <div className="min-w-0 flex-1">
                  <h2 className="text-sm font-semibold text-text-primary">
                    The meeting scheduler is not running
                  </h2>
                  <p className="mt-1 text-[13px] text-text-tertiary leading-relaxed">
                    Ask an admin to start it, then try again.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={check}
                  className="shrink-0 h-9 px-4 rounded-full border border-border-subtle bg-bg-elevated text-text-secondary hover:text-text-primary hover:bg-bg-base transition-colors text-sm font-medium inline-flex items-center gap-2"
                >
                  <RefreshCw size={14} /> Try again
                </button>
              </div>
            </section>
          </div>
        </div>
      ) : status === "ready" && src ? (
        <iframe
          ref={frame}
          src={src}
          title="Meetings"
          onLoad={onFrameLoad}
          className="flex-1 w-full min-h-0 border-0 bg-bg-base"
        />
      ) : (
        <div className="flex-1 p-6 text-sm text-text-tertiary bg-bg-base" role="status">
          Loading meetings…
        </div>
      )}
    </div>
  );
}
