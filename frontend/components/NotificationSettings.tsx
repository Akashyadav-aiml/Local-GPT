"use client";

/**
 * Per-user notification preferences UI. Reads/writes through
 * `useNotifications()` (→ /api/notification-settings), so a change here is
 * persisted server-side and honored on every device the user is logged in on.
 *
 * Controls:
 *   - Desktop popups  (toggle + one-time browser-permission prompt)
 *   - Sound chime     (toggle + volume + a "Test" button)
 *   - Mute            (snooze all alerts for a fixed window)
 *   - Quiet hours     (silence within a daily window)
 *
 * No hex — design tokens only (text-text-*, bg-bg-*, border-border-*).
 */

import { useEffect, useState } from "react";
import {
  Bell,
  Volume2,
  Moon,
  MonitorSmartphone,
  Smartphone,
  Trash2,
  Info,
  ChevronDown,
  ChevronUp,
} from "lucide-react";
import { useNotifications } from "@/lib/hooks/useNotifications";
import { useNotificationSound } from "@/lib/notification-context";
import {
  isPushSupported,
  isStandalonePWA,
  getPushPermission,
  subscribeToPush,
  unsubscribeFromPush,
  listMyPushDevices,
  sendTestPush,
  type PushDevice,
  type PushPermission,
} from "@/lib/push";

const HOURS = Array.from({ length: 24 }, (_, h) => h);

const MUTE_WINDOWS: { label: string; ms: number }[] = [
  { label: "30 minutes", ms: 30 * 60_000 },
  { label: "1 hour", ms: 60 * 60_000 },
  { label: "8 hours", ms: 8 * 60 * 60_000 },
];

function fmtHour(h: number) {
  const am = h < 12;
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:00 ${am ? "AM" : "PM"}`;
}

export default function NotificationSettings() {
  const {
    settings,
    updateSettings,
    desktopPermission,
    requestDesktopPermission,
  } = useNotifications();
  const sound = useNotificationSound();
  const [busy, setBusy] = useState(false);
  // Local draft for the volume slider while the user is dragging. The provider
  // re-renders on every socket `chats` / `chat:update` (unread total changes);
  // without this, a controlled `value={settings.volume}` snaps the slider back
  // mid-drag, making the high end of the range feel unreachable.
  const [volumeDraft, setVolumeDraft] = useState<number | null>(null);

  if (!settings) {
    return (
      <div className="text-sm text-text-tertiary">Loading notification settings…</div>
    );
  }

  const muted = !!settings.muteUntil && Date.now() < settings.muteUntil;

  async function patch(p: Parameters<typeof updateSettings>[0]) {
    setBusy(true);
    try {
      await updateSettings(p);
    } finally {
      setBusy(false);
    }
  }

  async function onToggleDesktop(next: boolean) {
    if (next && desktopPermission !== "granted") {
      const res = await requestDesktopPermission();
      // Don't flip the pref on if the browser refused — the popup can't fire.
      if (res !== "granted") {
        await patch({ desktopEnabled: false });
        return;
      }
    }
    await patch({ desktopEnabled: next });
  }

  return (
    <div className="bg-bg-surface rounded-lg border border-border-subtle divide-y divide-border-subtle">
      {/* Desktop popups */}
      <Row icon={<MonitorSmartphone size={18} />} title="Desktop notifications" desc="Show a popup on your screen when a new message arrives — even when this tab is in the background.">
        <Toggle
          checked={settings.desktopEnabled}
          disabled={busy || desktopPermission === "unsupported"}
          onChange={onToggleDesktop}
        />
      </Row>
      {settings.desktopEnabled && desktopPermission !== "granted" && (
        <div className="px-5 py-3 text-xs text-text-tertiary bg-bg-elevated/40">
          {desktopPermission === "denied" ? (
            <span>
              Browser permission is blocked. Re-enable notifications for this
              site in your browser&apos;s site settings, then reload.
            </span>
          ) : desktopPermission === "unsupported" ? (
            <span>This browser doesn&apos;t support desktop notifications.</span>
          ) : (
            <button
              type="button"
              onClick={() => requestDesktopPermission()}
              className="text-text-accent hover:underline font-medium"
            >
              Allow browser notifications
            </button>
          )}
        </div>
      )}

      {/* Sound */}
      <Row icon={<Bell size={18} />} title="Notification sound" desc="Play a chime for new incoming messages.">
        <Toggle
          checked={settings.soundEnabled}
          disabled={busy}
          onChange={(v) => patch({ soundEnabled: v })}
        />
      </Row>
      {settings.soundEnabled && (
        <div className="px-5 py-4 flex items-center gap-3">
          <Volume2 size={16} className="text-text-tertiary shrink-0" />
          <input
            type="range"
            min={0}
            max={100}
            step={5}
            value={volumeDraft ?? settings.volume}
            onChange={(e) => {
              const v = Number(e.target.value);
              setVolumeDraft(v);
              // Live preview without a network write on every drag tick; the
              // commit happens on pointer / key release.
              sound.setVolume(v / 100);
            }}
            onPointerUp={async (e) => {
              const v = Number((e.target as HTMLInputElement).value);
              try {
                await patch({ volume: v });
              } finally {
                setVolumeDraft(null);
              }
            }}
            onKeyUp={async (e) => {
              const v = Number((e.target as HTMLInputElement).value);
              try {
                await patch({ volume: v });
              } finally {
                setVolumeDraft(null);
              }
            }}
            className="flex-1 accent-text-accent"
            aria-label="Notification volume"
          />
          <span className="text-xs tabular-nums text-text-tertiary w-9 text-right">
            {volumeDraft ?? settings.volume}%
          </span>
          <button
            type="button"
            onClick={() => sound.play()}
            className="text-xs text-text-accent hover:underline font-medium shrink-0"
          >
            Test
          </button>
        </div>
      )}

      {/* Mute */}
      <Row icon={<Bell size={18} />} title="Mute" desc={muted ? `Muted until ${new Date(settings.muteUntil as number).toLocaleString()}.` : "Silence all alerts for a set time."}>
        {muted ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => patch({ muteUntil: null })}
            className="px-3 py-1.5 text-xs font-medium rounded-md border border-border-subtle text-text-primary hover:bg-bg-elevated disabled:opacity-60"
          >
            Unmute
          </button>
        ) : (
          <select
            disabled={busy}
            value=""
            onChange={(e) => {
              const ms = Number(e.target.value);
              if (ms > 0) patch({ muteUntil: Date.now() + ms });
            }}
            className="text-sm rounded-md border border-border-subtle bg-bg-base text-text-primary px-2 py-1.5 outline-none focus:border-text-accent"
            aria-label="Mute for"
          >
            <option value="">Mute for…</option>
            {MUTE_WINDOWS.map((w) => (
              <option key={w.ms} value={w.ms}>
                {w.label}
              </option>
            ))}
          </select>
        )}
      </Row>

      {/* Quiet hours */}
      <Row icon={<Moon size={18} />} title="Quiet hours" desc="No sound or popups during this daily window (wraps past midnight, e.g. 10 PM → 7 AM).">
        <div className="flex items-center gap-2">
          <HourSelect
            value={settings.quietHoursStart}
            disabled={busy}
            onChange={(v) => patch({ quietHoursStart: v })}
          />
          <span className="text-xs text-text-tertiary">to</span>
          <HourSelect
            value={settings.quietHoursEnd}
            disabled={busy}
            onChange={(v) => patch({ quietHoursEnd: v })}
          />
        </div>
      </Row>

      {/* Mobile push (PWA + Web Push). Lives at the bottom because most users
          will configure it once and forget. */}
      <MobilePushSection />
    </div>
  );
}

function MobilePushSection() {
  const [perm, setPerm] = useState<PushPermission>(getPushPermission());
  const [devices, setDevices] = useState<PushDevice[]>([]);
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [iosOpen, setIosOpen] = useState(false);

  const supported = isPushSupported();
  const standalone = isStandalonePWA();
  const ios =
    typeof navigator !== "undefined" &&
    /iPad|iPhone|iPod/.test(navigator.userAgent || "");

  async function refreshDevices() {
    const r = await listMyPushDevices();
    setDevices(r.subscriptions);
    setEnabled(r.enabled);
  }

  useEffect(() => {
    refreshDevices();
    // Keep the permission pill fresh — granting/revoking happens in browser
    // UI, not via our buttons.
    const id = window.setInterval(() => setPerm(getPushPermission()), 3000);
    return () => window.clearInterval(id);
  }, []);

  async function onEnable() {
    setBusy(true);
    setTestResult(null);
    try {
      const r = await subscribeToPush();
      setPerm(getPushPermission());
      if (!r.ok) {
        setTestResult(
          r.reason === "denied"
            ? "Browser permission denied — re-enable in site settings."
            : r.reason === "unsupported"
              ? "This browser doesn't support push."
              : r.reason === "no_vapid"
                ? "Push is not configured on the server. Ask the admin to set VAPID keys."
                : "Could not enable push."
        );
      } else {
        setTestResult("Push enabled on this device.");
      }
      await refreshDevices();
    } finally {
      setBusy(false);
    }
  }

  async function onDisable() {
    setBusy(true);
    setTestResult(null);
    try {
      await unsubscribeFromPush();
      setPerm(getPushPermission());
      await refreshDevices();
      setTestResult("Push disabled on this device.");
    } finally {
      setBusy(false);
    }
  }

  async function onTest() {
    setTesting(true);
    setTestResult(null);
    try {
      const r = await sendTestPush();
      setTestResult(
        r.ok
          ? `Sent — check your devices (${r.sent ?? 0} delivery attempts).`
          : "Could not send test push."
      );
    } finally {
      setTesting(false);
    }
  }

  const headerDesc = !supported
    ? "This browser doesn't support mobile push."
    : !enabled
      ? "Mobile push is not configured on the server yet."
      : "Get lock-screen notifications even when the browser is closed.";

  return (
    <>
      <Row
        icon={<Smartphone size={18} />}
        title="Mobile push"
        desc={headerDesc}
      >
        <PermissionPill perm={perm} />
      </Row>

      {/* Enable / disable */}
      {supported && enabled && (
        <div className="px-5 py-4 flex items-center gap-3 flex-wrap">
          {perm !== "granted" ? (
            <button
              type="button"
              disabled={busy || perm === "unsupported"}
              onClick={onEnable}
              className="text-sm px-3 py-1.5 rounded-md bg-status-online text-text-primary font-medium hover:opacity-90 disabled:opacity-50"
            >
              Enable push on this device
            </button>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={onDisable}
              className="text-sm px-3 py-1.5 rounded-md border border-border-subtle text-text-primary hover:bg-bg-elevated disabled:opacity-50"
            >
              Disable on this device
            </button>
          )}
          {perm === "granted" && (
            <button
              type="button"
              disabled={testing}
              onClick={onTest}
              className="text-xs px-3 py-1.5 rounded-md border border-border-subtle text-text-accent hover:bg-bg-elevated disabled:opacity-50"
            >
              {testing ? "Sending…" : "Send test push"}
            </button>
          )}
          {testResult && (
            <span className="text-xs text-text-tertiary">{testResult}</span>
          )}
        </div>
      )}

      {/* iOS install nudge — only show on iOS when not already a PWA. */}
      {supported && ios && !standalone && (
        <div className="px-5 py-3 bg-bg-elevated/40 text-xs text-text-tertiary">
          <button
            type="button"
            onClick={() => setIosOpen((v) => !v)}
            className="flex items-center gap-1.5 text-text-accent hover:underline font-medium"
          >
            <Info size={12} />
            iPhone setup — required for push to work
            {iosOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          </button>
          {iosOpen && (
            <ol className="mt-2 ml-5 list-decimal space-y-1 leading-relaxed">
              <li>
                Tap the <strong>Share</strong> icon in Safari&apos;s toolbar.
              </li>
              <li>
                Scroll down and tap <strong>Add to Home Screen</strong>.
              </li>
              <li>
                Open the new <strong>4XBO</strong> icon from your home screen
                (not Safari).
              </li>
              <li>
                Sign in inside the installed app, then return here and tap{" "}
                <strong>Enable push on this device</strong>.
              </li>
              <li>
                Apple requires iOS 16.4 or newer for web push.
              </li>
            </ol>
          )}
        </div>
      )}

      {/* Registered devices */}
      {supported && enabled && devices.length > 0 && (
        <div className="px-5 py-4">
          <div className="text-xs font-semibold text-text-tertiary uppercase tracking-wide mb-2">
            Your push devices
          </div>
          <ul className="space-y-1.5">
            {devices.map((d) => (
              <li
                key={d.id}
                className="flex items-center justify-between gap-3 text-sm bg-bg-base border border-border-subtle rounded-md px-3 py-2"
              >
                <div className="min-w-0">
                  <div className="text-text-primary truncate">
                    {prettyDeviceName(d.userAgent)}
                  </div>
                  <div className="text-xs text-text-tertiary">
                    {d.endpointHost} · added {fmtAgo(d.createdAt)}
                    {d.lastPushAt
                      ? ` · last push ${fmtAgo(d.lastPushAt)}`
                      : ""}
                  </div>
                </div>
                {/* Devices can be unregistered from the device itself (the
                    "Disable on this device" button). A full per-device revoke
                    from any device would need a separate per-id endpoint —
                    intentionally omitted for v1 to avoid letting a stolen
                    session blanket-revoke every device. */}
                {d.failCount > 0 && (
                  <span
                    className="text-xs text-status-warning"
                    title={`Push has failed ${d.failCount} times — endpoint may be stale.`}
                  >
                    <Trash2 size={12} />
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

function PermissionPill({ perm }: { perm: PushPermission }) {
  const map: Record<PushPermission, { label: string; cls: string }> = {
    granted: {
      label: "Allowed",
      cls: "bg-status-online/20 text-status-online border-status-online/40",
    },
    denied: {
      label: "Blocked",
      cls: "bg-status-error/20 text-status-error border-status-error/40",
    },
    default: {
      label: "Not asked",
      cls: "bg-bg-elevated text-text-tertiary border-border-subtle",
    },
    unsupported: {
      label: "Unsupported",
      cls: "bg-bg-elevated text-text-tertiary border-border-subtle",
    },
  };
  const m = map[perm] || map.default;
  return (
    <span
      className={
        "inline-flex items-center text-xs px-2 py-0.5 rounded-full border font-medium " +
        m.cls
      }
    >
      {m.label}
    </span>
  );
}

function prettyDeviceName(ua: string | null): string {
  if (!ua) return "Unknown device";
  // Tiny heuristic — no UA-parser dep. Good enough to disambiguate phones
  // from laptops in a list of 1-5 devices.
  if (/iPhone|iPad|iPod/.test(ua)) return "iPhone / iPad";
  if (/Android/.test(ua)) return "Android";
  if (/Macintosh|Mac OS X/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows PC";
  if (/Linux/.test(ua)) return "Linux";
  return "Browser";
}

function fmtAgo(ts: number): string {
  const ms = Date.now() - ts;
  if (ms < 60_000) return "just now";
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
}

function Row({
  icon,
  title,
  desc,
  children,
}: {
  icon: React.ReactNode;
  title: string;
  desc: string;
  children: React.ReactNode;
}) {
  return (
    <div className="px-5 py-4 flex items-start gap-3">
      <div className="shrink-0 w-9 h-9 rounded-md bg-bg-elevated border border-border-subtle flex items-center justify-center text-text-accent">
        {icon}
      </div>
      <div className="flex-1 min-w-0">
        <div className="text-sm font-semibold text-text-primary">{title}</div>
        <div className="text-xs text-text-tertiary mt-0.5 leading-relaxed">{desc}</div>
      </div>
      <div className="shrink-0 pt-0.5">{children}</div>
    </div>
  );
}

function Toggle({
  checked,
  disabled,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={
        "relative inline-flex h-6 w-11 items-center rounded-full transition-colors disabled:opacity-50 " +
        (checked ? "bg-status-online" : "bg-bg-elevated border border-border-subtle")
      }
    >
      <span
        className={
          "inline-block h-4 w-4 transform rounded-full bg-bg-base shadow transition-transform " +
          (checked ? "translate-x-6" : "translate-x-1")
        }
      />
    </button>
  );
}

function HourSelect({
  value,
  disabled,
  onChange,
}: {
  value: number | null;
  disabled?: boolean;
  onChange: (v: number | null) => void;
}) {
  return (
    <select
      disabled={disabled}
      value={value === null ? "" : String(value)}
      onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))}
      className="text-sm rounded-md border border-border-subtle bg-bg-base text-text-primary px-2 py-1.5 outline-none focus:border-text-accent"
      aria-label="Hour"
    >
      <option value="">Off</option>
      {HOURS.map((h) => (
        <option key={h} value={h}>
          {fmtHour(h)}
        </option>
      ))}
    </select>
  );
}
