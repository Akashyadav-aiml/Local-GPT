"use client";
import { useEffect, useState } from "react";
import clsx from "clsx";
import { useAuth } from "./AuthGate";
import {
  getMyPresence,
  setMyStatus,
  PresenceStatus,
  PresenceBroadcast,
} from "@/lib/presence";
import { getSocket } from "@/lib/socket";

/**
 * Slider-switch toggle. Green track + ON label when online, grey track +
 * OFF label when offline. Drives the same backend manual presence POST.
 */
export default function PresenceIndicator() {
  const { user } = useAuth();
  const [status, setStatus] = useState<PresenceStatus>("offline");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!user) return;
    let alive = true;
    getMyPresence()
      // Reflect the MANUAL toggle choice. Never toggled means notifications are
      // on (the notification gate's default), so show ON, not the socket status.
      .then((p) => alive && setStatus(p.manual_status ?? "online"))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [user?.id]);

  useEffect(() => {
    if (!user) return;
    const s = getSocket();
    const onUpdate = (p: PresenceBroadcast) => {
      // Only a deliberate toggle moves the switch; ignore socket-connect/disconnect.
      if (p.user_id === user.id && p.source === "manual") setStatus(p.status);
    };
    s.on("presence:update", onUpdate);
    return () => {
      s.off("presence:update", onUpdate);
    };
  }, [user?.id]);

  async function toggle() {
    if (!user || busy) return;
    const next: PresenceStatus = status === "online" ? "offline" : "online";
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
    <button
      type="button"
      role="switch"
      aria-checked={online}
      aria-label={online ? "Notifications on. Tap to turn off notifications." : "Notifications off. Tap to turn on notifications."}
      title={online ? "Notifications On — tap to turn off notifications" : "Notifications Off — tap to turn on notifications"}
      disabled={busy}
      onClick={toggle}
      className={clsx(
        "relative inline-flex items-center w-16 h-7 rounded-full border transition-colors select-none shrink-0",
        online
          ? "bg-status-online border-status-online"
          : "bg-bg-elevated border-border-subtle",
        busy && "opacity-60 cursor-wait",
        !busy && "cursor-pointer"
      )}
    >
      <span
        className={clsx(
          "absolute text-[10px] font-bold tracking-wider transition-opacity",
          online ? "left-2 text-bg-base opacity-100" : "left-2 opacity-0"
        )}
        aria-hidden
      >
        ON
      </span>
      <span
        className={clsx(
          "absolute text-[10px] font-bold tracking-wider transition-opacity",
          online ? "right-2 opacity-0" : "right-2 text-text-tertiary opacity-100"
        )}
        aria-hidden
      >
        OFF
      </span>
      <span
        className={clsx(
          "absolute top-0.5 w-6 h-6 rounded-full shadow-sm transition-transform",
          online ? "translate-x-9 bg-bg-base" : "translate-x-0.5 bg-text-secondary"
        )}
      />
    </button>
  );
}
