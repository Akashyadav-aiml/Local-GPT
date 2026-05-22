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

import { useState } from "react";
import { Bell, Volume2, Moon, MonitorSmartphone } from "lucide-react";
import { useNotifications } from "@/lib/hooks/useNotifications";
import { useNotificationSound } from "@/lib/notification-context";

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
            value={settings.volume}
            disabled={busy}
            onChange={(e) => {
              const v = Number(e.target.value);
              // Live preview without a network write on every drag tick; the
              // commit happens on pointer release (onMouseUp/onTouchEnd).
              sound.setVolume(v / 100);
            }}
            onMouseUp={(e) => patch({ volume: Number((e.target as HTMLInputElement).value) })}
            onTouchEnd={(e) => patch({ volume: Number((e.target as HTMLInputElement).value) })}
            className="flex-1 accent-text-accent"
            aria-label="Notification volume"
          />
          <span className="text-xs tabular-nums text-text-tertiary w-9 text-right">
            {settings.volume}%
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
    </div>
  );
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
