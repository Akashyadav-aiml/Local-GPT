"use client";
import { useEffect, useState } from "react";
import clsx from "clsx";
import { Power } from "lucide-react";
import { useAuth } from "./AuthGate";
import {
  getMyPresence,
  setMyStatus,
  GO_OFFLINE_CONFIRM,
  PresenceStatus,
  PresenceBroadcast,
} from "@/lib/presence";
import { getSocket } from "@/lib/socket";
import { useConfirm } from "./ConfirmDialog";

function fmtAgo(ms: number | null | undefined) {
  if (!ms) return "—";
  const diff = Date.now() - ms;
  const s = Math.floor(diff / 1000);
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return new Date(ms).toLocaleString();
}

/**
 * Full-width Presence card. Big tap-toggle, status copy, and a "since"
 * timestamp. Wire into any page that wants a prominent presence control
 * (e.g. /me).
 */
export default function PresenceCard() {
  const { user } = useAuth();
  const [status, setStatus] = useState<PresenceStatus>("offline");
  const [since, setSince] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, confirmDialog] = useConfirm();

  useEffect(() => {
    if (!user) return;
    let alive = true;
    getMyPresence()
      .then((p) => {
        if (!alive) return;
        // Reflect the MANUAL toggle choice. Never toggled means online (the
        // notification gate's default), not whatever the socket status was.
        setStatus(p.manual_status ?? "online");
        setSince(p.since);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [user?.id]);

  useEffect(() => {
    if (!user) return;
    const s = getSocket();
    const onUpdate = (p: PresenceBroadcast) => {
      // Only a deliberate toggle moves the card; ignore socket-connect/disconnect.
      if (p.user_id !== user.id || p.source !== "manual") return;
      setStatus(p.status);
      setSince(p.since);
    };
    s.on("presence:update", onUpdate);
    return () => {
      s.off("presence:update", onUpdate);
    };
  }, [user?.id]);

  async function toggle() {
    if (!user || busy) return;
    const next: PresenceStatus = status === "online" ? "offline" : "online";
    // Going offline is the "disconnect" direction: ask first. Going online doesn't.
    if (next === "offline" && !(await confirm(GO_OFFLINE_CONFIRM))) return;
    const prev = status;
    setBusy(true);
    setStatus(next);
    try {
      await setMyStatus(next);
    } catch {
      setStatus(prev);
    } finally {
      setBusy(false);
    }
  }

  if (!user) return null;
  const online = status === "online";

  return (
    <div className="bg-bg-surface rounded-lg border border-border-subtle p-5">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <div className="text-xs font-semibold uppercase tracking-wider text-text-secondary">
            Availability
          </div>
          <div className="flex items-center gap-2 mt-1.5">
            <span
              className={clsx(
                "w-2.5 h-2.5 rounded-full shrink-0",
                online ? "bg-status-online" : "bg-status-offline"
              )}
            />
            <span className="text-lg font-semibold text-text-primary">
              {online ? "You're online" : "You're offline"}
            </span>
          </div>
          <div className="text-xs text-text-tertiary mt-1">
            {online
              ? "Coworkers and admins can see you. Tap to go offline."
              : "Hidden from coworkers. Tap to go back online."}
            {since ? <span className="text-text-disabled"> · since {fmtAgo(since)}</span> : null}
          </div>
        </div>

        <button
          type="button"
          onClick={toggle}
          disabled={busy}
          aria-pressed={online}
          aria-label={online ? "Go offline" : "Go online"}
          className={clsx(
            "shrink-0 inline-flex items-center gap-2 px-4 py-2 rounded-md border text-sm font-semibold transition-colors",
            online
              ? "bg-bg-elevated border-status-online text-text-primary hover:bg-bg-base"
              : "bg-text-accent border-text-accent text-bg-base hover:opacity-90",
            busy && "opacity-60 cursor-wait"
          )}
        >
          <Power size={14} />
          {online ? "Go offline" : "Go online"}
        </button>
      </div>
      {confirmDialog}
    </div>
  );
}
