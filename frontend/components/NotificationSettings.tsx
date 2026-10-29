"use client";

/**
 * Per-user notification preferences UI. Reads/writes through
 * `useNotifications()` (→ /api/notification-settings), so a change here is
 * persisted server-side and honored on every device the user is logged in on.
 *
 * Controls:
 *   - Desktop popups  (toggle + one-time browser-permission prompt)
 *   - Sound chime     (toggle + volume + a "Test" button + your own uploaded sound)
 *   - Mute            (snooze all alerts for a fixed window)
 *   - Quiet hours     (silence within a daily window)
 *
 * No hex — design tokens only (text-text-*, bg-bg-*, border-border-*).
 */

import { useEffect, useRef, useState } from "react";
import {
  Bell,
  Volume2,
  Moon,
  MonitorSmartphone,
  Smartphone,
  Mic,
  Trash2,
  Info,
  ChevronDown,
  ChevronUp,
  Music,
  Upload,
} from "lucide-react";
import { toast } from "sonner";
import { useNotifications } from "@/lib/hooks/useNotifications";
import { localTimeZone, useNotificationSound } from "@/lib/notification-context";
import { Skeleton } from "@/components/ui/Skeleton";
import { notificationDesktop } from "@/lib/notification-desktop";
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
import { isNativeApp } from "@/lib/native/capacitor";
import { isDesktopApp } from "@/lib/native/tauri";
import { useConfirm } from "@/components/ConfirmDialog";
import {
  getNativePushStatus,
  getNativePushPermission,
  hasLocalPushToken,
  enableNativePush,
  disableNativePush,
  sendTestNativePush,
  type NativePushStatus,
} from "@/lib/native/push-native";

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
    uploadSound,
    resetSound,
    desktopPermission,
    requestDesktopPermission,
  } = useNotifications();
  const sound = useNotificationSound();
  const [busy, setBusy] = useState(false);
  const [soundErr, setSoundErr] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  // Local draft for the volume slider while the user is dragging. The provider
  // re-renders on every socket `chats` / `chat:update` (unread total changes);
  // without this, a controlled `value={settings.volume}` snaps the slider back
  // mid-drag, making the high end of the range feel unreachable.
  const [volumeDraft, setVolumeDraft] = useState<number | null>(null);

  if (!settings) {
    // Skeleton mirrors the settings rows (icon tile + title/description +
    // trailing control) inside the same bordered, divided card.
    return (
      <div className="bg-bg-surface rounded-lg border border-border-subtle divide-y divide-border-subtle">
        {Array.from({ length: 5 }).map((_, i) => (
          <div key={i} className="px-5 py-4 flex items-start gap-3">
            <Skeleton className="w-9 h-9 rounded-md shrink-0" />
            <div className="flex-1 min-w-0 space-y-2">
              <Skeleton className="h-4 w-40" />
              <Skeleton className="h-3 w-full max-w-[260px]" />
            </div>
            <Skeleton className="h-6 w-11 rounded-full shrink-0" />
          </div>
        ))}
      </div>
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

  async function onPickSound(file: File | undefined) {
    if (!file) return;
    setSoundErr(null);
    // Same limit as the server (NOTIFICATION_SOUND_MAX_BYTES); the server also
    // checks the file really is audio.
    if (file.size > 1024 * 1024) {
      setSoundErr("The sound must be 1 MB or smaller.");
      return;
    }
    setBusy(true);
    try {
      await uploadSound(file);
      toast.success("Notification sound updated");
      sound.play();
    } catch (e: unknown) {
      setSoundErr(e instanceof Error && e.message ? e.message : "Couldn't upload the sound.");
    } finally {
      setBusy(false);
    }
  }

  async function onDefaultSound() {
    setSoundErr(null);
    setBusy(true);
    try {
      await resetSound();
      toast.success("Back to the default sound");
    } catch (e: unknown) {
      setSoundErr(e instanceof Error && e.message ? e.message : "Couldn't reset the sound.");
    } finally {
      setBusy(false);
    }
  }

  async function onToggleDesktop(next: boolean) {
    // If the user is enabling, prompt the browser for permission. Don't
    // auto-disable on failure — persist the user's intent so the help strip
    // below can surface WHY popups can't fire (insecure context, blocked
    // permission, unsupported browser) and the user can act on it. The
    // notification fire-path is already gated on permission === "granted",
    // so persisting `desktopEnabled:true` without permission is safe.
    if (next && desktopPermission !== "granted") {
      await requestDesktopPermission();
    }
    await patch({ desktopEnabled: next });
  }

  // Plain-HTTP origins (non-localhost) are not a secure context — Chrome,
  // Firefox, and Safari all refuse `Notification.requestPermission()` and
  // Service Worker registration from them. Permission silently resolves to
  // "denied" without prompting. Detect this so the help strip can tell the
  // user the real fix (HTTPS) rather than "re-enable in site settings".
  const isInsecure =
    typeof window !== "undefined" &&
    !window.isSecureContext &&
    window.location.hostname !== "localhost" &&
    window.location.hostname !== "127.0.0.1";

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
          {isInsecure ? (
            <span>
              This portal is loaded over plain HTTP. Browser notifications,
              Web Push and the PWA install prompt all require HTTPS — ask the
              administrator to enable TLS for this site (or visit it via
              <code className="mx-1 px-1 rounded bg-bg-elevated text-text-primary">
                http://localhost:3000
              </code>
              from the server itself).
            </span>
          ) : desktopPermission === "denied" ? (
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
      {settings.desktopEnabled && desktopPermission === "granted" && (
        <div className="px-5 py-3 text-xs bg-bg-elevated/40 flex items-center gap-2 flex-wrap">
          <span className="text-text-tertiary">
            Confirm popups appear on this device:
          </span>
          <button
            type="button"
            onClick={() => {
              if (settings.soundEnabled) sound.play();
              notificationDesktop.show({
                title: "Test Message",
                body: "Notification system working",
                tag: "__notif_test__",
                onClick: () => {
                  try {
                    window.focus();
                  } catch {}
                },
              });
            }}
            className="text-sm px-3 py-1.5 rounded-md bg-status-online text-text-primary font-medium hover:opacity-90"
          >
            Send Test Notification
          </button>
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
        <>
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
        <div className="px-5 py-4 flex items-start gap-3 flex-wrap md:flex-nowrap">
          <Music size={16} className="text-text-tertiary shrink-0 mt-0.5" />
          <div className="flex-1 min-w-0">
            <div className="text-sm text-text-primary">
              Sound:{" "}
              <span className="font-medium break-all">
                {settings.customSound ? settings.customSound.name : "Default chime"}
              </span>
            </div>
            <div className="text-xs text-text-tertiary mt-0.5 leading-relaxed">
              Upload your own sound (MP3, WAV, OGG, M4A, up to 1 MB). It plays for new messages on every
              device you&apos;re signed in on while the portal is open. Phone and computer notifications
              shown while it&apos;s closed use the device&apos;s own sound.
            </div>
            {soundErr && (
              <div role="alert" className="text-xs text-status-offline mt-1">
                {soundErr}
              </div>
            )}
          </div>
          <div className="flex items-center gap-2 w-full pl-7 md:w-auto md:pl-0 shrink-0">
            <input
              ref={fileRef}
              type="file"
              accept="audio/*,.mp3,.wav,.ogg,.m4a,.aac,.webm,.flac"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                // Same file picked twice in a row must still fire onChange.
                e.target.value = "";
                onPickSound(f);
              }}
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => fileRef.current?.click()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium border border-border-subtle text-text-secondary hover:bg-bg-elevated hover:text-text-primary transition-colors disabled:opacity-50"
            >
              <Upload size={13} /> {settings.customSound ? "Change" : "Upload sound"}
            </button>
            {settings.customSound && (
              <button
                type="button"
                disabled={busy}
                onClick={onDefaultSound}
                className="px-3 py-1.5 rounded-md text-xs font-medium text-text-accent hover:underline disabled:opacity-50"
              >
                Use default
              </button>
            )}
          </div>
        </div>
        </>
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
        {/* Mobile (<768px): stack the From/To dropdowns vertically, each
            full-width, so they never crowd the description. Desktop (md+):
            md:flex-row + the selects' md:w-auto restore the original inline row. */}
        <div className="flex flex-col gap-2 md:flex-row md:items-center">
          <HourSelect
            value={settings.quietHoursStart}
            disabled={busy}
            onChange={(v) => patch({ quietHoursStart: v, timeZone: localTimeZone() })}
          />
          <span className="text-xs text-text-tertiary">to</span>
          <HourSelect
            value={settings.quietHoursEnd}
            disabled={busy}
            onChange={(v) => patch({ quietHoursEnd: v, timeZone: localTimeZone() })}
          />
        </div>
      </Row>

      {/* Mobile push (PWA + Web Push). Lives at the bottom because most users
          will configure it once and forget. */}
      <MobilePushSection />

      {/* Microphone permission for voice-note recording. Browsers only show
          the permission prompt in response to a real user gesture, so we
          surface a dedicated button here that fires getUserMedia just to
          trigger the prompt — the stream is stopped immediately. */}
      <MicrophoneSection />
    </div>
  );
}

type MicPermission = "granted" | "denied" | "prompt" | "unsupported" | "unknown";

async function readMicPermission(): Promise<MicPermission> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices) return "unsupported";
  // Permissions API not in every browser (Safari < 16 etc.); fall through to
  // "unknown" so the button still works as a manual probe.
  const permApi: any = (navigator as any).permissions;
  if (!permApi?.query) return "unknown";
  try {
    const s = await permApi.query({ name: "microphone" as PermissionName });
    return (s.state as MicPermission) || "unknown";
  } catch {
    return "unknown";
  }
}

function MicrophoneSection() {
  // `queryPerm` is what the Permissions API reports — ADVISORY ONLY. It can be
  // stale / profile-divergent (it can keep returning "denied" after the user
  // sets Microphone → Allow, e.g. when the change was made in another tab), so
  // it must NEVER be the sole basis for the "Blocked" UI. `probe` is the result
  // of a real getUserMedia attempt and is authoritative. The displayed `perm`
  // below combines them: a verified probe wins, and an UNVERIFIED query "denied"
  // is shown as "prompt" so we surface the Enable button (a real probe) instead
  // of falsely claiming Blocked when Chrome actually reports Allow.
  const [queryPerm, setQueryPerm] = useState<MicPermission>("unknown");
  const [probe, setProbe] = useState<"granted" | "denied" | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const supported =
    typeof navigator !== "undefined" &&
    !!navigator.mediaDevices &&
    typeof navigator.mediaDevices.getUserMedia === "function";

  useEffect(() => {
    let alive = true;
    const read = () =>
      readMicPermission().then((p) => {
        if (!alive) return;
        setQueryPerm(p);
        // A live "granted" from the browser clears a stale verified-denied so
        // an unblock recovers without forcing a manual page reload.
        if (p === "granted") setProbe((cur) => (cur === "denied" ? null : cur));
      });
    read();
    // Re-check periodically — user might grant via browser UI without
    // pressing our button.
    const id = window.setInterval(read, 3000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, []);

  // Effective, displayed permission. getUserMedia (probe) is the source of
  // truth; the Permissions API is advisory and an unverified "denied" is
  // downgraded to "prompt" so the Blocked UI only ever appears after a real
  // getUserMedia NotAllowedError.
  const perm: MicPermission = probe ?? (queryPerm === "denied" ? "prompt" : queryPerm);

  async function onEnable() {
    if (!supported) {
      setMsg("This browser does not support microphone capture.");
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      // eslint-disable-next-line no-console
      console.log("[mic-settings] getUserMedia SUCCESS — permission granted");
      // Immediately release the device — we only wanted to trigger the
      // permission prompt. Keeping the stream open lights the mic LED for
      // no reason.
      stream.getTracks().forEach((t) => t.stop());
      setProbe("granted");
      setMsg("Microphone enabled. You can now record voice notes from any chat.");
    } catch (e: any) {
      const name = e?.name || "";
      // eslint-disable-next-line no-console
      console.error("[mic-settings] getUserMedia FAILURE", { name, message: e?.message });
      if (name === "NotAllowedError") {
        // ONLY a real getUserMedia denial sets the Blocked state — never the
        // Permissions API query alone.
        setProbe("denied");
        setMsg(
          "Browser blocked the microphone. Click the lock icon in the address bar, " +
            "open Site settings, set Microphone to Allow, then reload.",
        );
      } else if (name === "NotFoundError" || name === "OverconstrainedError") {
        setMsg("No microphone detected on this device.");
      } else if (name === "NotReadableError") {
        setMsg("Microphone is in use by another app. Close it and try again.");
      } else if (name === "SecurityError") {
        setMsg("Voice recording needs a secure context (HTTPS or localhost).");
      } else {
        setMsg(e?.message || "Could not open the microphone.");
      }
    } finally {
      setBusy(false);
    }
  }

  const headerDesc = !supported
    ? "This browser does not support microphone capture."
    : perm === "granted"
      ? "Microphone is enabled. Voice notes will record without prompting again."
      : perm === "denied"
        ? "Microphone is blocked by the browser. Unblock it in the address-bar lock icon, then reload."
        : "Allow microphone access so you can record voice notes from any chat.";

  return (
    <>
      <Row icon={<Mic size={18} />} title="Microphone" desc={headerDesc}>
        <MicPermissionPill perm={perm} />
      </Row>
      {supported && perm !== "granted" && perm !== "denied" && (
        <div className="px-5 py-4 flex items-center gap-3 flex-wrap">
          <button
            type="button"
            disabled={busy}
            onClick={onEnable}
            className="text-sm px-3 py-1.5 rounded-md bg-status-online text-text-primary font-medium hover:opacity-90 disabled:opacity-50"
          >
            {busy ? "Requesting…" : "Enable microphone"}
          </button>
          {msg && <span className="text-xs text-text-tertiary">{msg}</span>}
        </div>
      )}
      {supported && perm === "denied" && <MicResetInstructions onTryAgain={onEnable} busy={busy} />}
      {supported && perm === "granted" && msg && (
        <div className="px-5 py-2">
          <span className="text-xs text-text-tertiary">{msg}</span>
        </div>
      )}
    </>
  );
}

/**
 * Step-by-step unblock guidance shown when the browser has hard-denied
 * microphone access. Web standard forbids JavaScript from re-triggering
 * the permission prompt once a user has clicked Deny — only manual
 * reset via the browser's address-bar lock icon (or chrome://settings
 * for Chromium-family browsers) restores the "prompt" state.
 *
 * Copy-button gets the user to the right settings page in one click;
 * the "I unblocked it — Try again" button re-fires getUserMedia so
 * the pill flips to Allowed without a page reload.
 */
function MicResetInstructions({ onTryAgain, busy }: { onTryAgain: () => void; busy: boolean }) {
  const [copied, setCopied] = useState<string | null>(null);
  // Chromium settings page that lands directly on the per-site permissions
  // for localhost:3000. Pasting this in a new tab is faster than walking
  // through the lock-icon menu manually.
  const origin =
    typeof window !== "undefined" ? window.location.origin : "http://localhost:3000";
  const chromeUrl = `chrome://settings/content/siteDetails?site=${encodeURIComponent(origin)}`;
  async function copy(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(label);
      setTimeout(() => setCopied(null), 2000);
    } catch {
      setCopied(`Copy failed — select the URL manually`);
    }
  }
  return (
    <div className="px-5 py-4 space-y-3">
      <div className="text-xs text-text-tertiary leading-relaxed">
        The browser has blocked microphone access for this site. JavaScript
        cannot re-prompt once you have clicked Deny — you have to reset the
        permission manually. Two ways:
      </div>
      <div className="text-xs text-text-primary space-y-2">
        <div>
          <div className="font-semibold mb-1">Option 1 — Address bar (fastest)</div>
          <ol className="ml-5 list-decimal space-y-0.5 text-text-tertiary leading-relaxed">
            <li>Click the 🔒 or ⓘ icon left of the URL at the top of the browser.</li>
            <li>Open <strong>Site settings</strong>.</li>
            <li>Set <strong>Microphone</strong> from Block → <strong>Allow</strong>.</li>
            <li>Reload this page (Ctrl+Shift+R).</li>
          </ol>
        </div>
        <div>
          <div className="font-semibold mb-1 mt-3">Option 2 — Settings page (Chrome/Edge/Brave)</div>
          <div className="flex items-center gap-2 flex-wrap">
            <code className="text-[11px] bg-bg-elevated border border-border-subtle px-2 py-1 rounded select-all">
              {chromeUrl}
            </code>
            <button
              type="button"
              onClick={() => copy(chromeUrl, "URL copied")}
              className="text-[11px] px-2 py-1 rounded-md border border-border-subtle text-text-primary hover:bg-bg-elevated"
            >
              Copy URL
            </button>
            {copied && <span className="text-[11px] text-status-online">{copied}</span>}
          </div>
          <div className="text-text-tertiary mt-1 leading-relaxed">
            Paste in a new tab, find <strong>Microphone</strong>, change it to <strong>Allow</strong>, then come back here.
          </div>
        </div>
      </div>
      <div className="pt-2">
        <button
          type="button"
          disabled={busy}
          onClick={onTryAgain}
          className="text-sm px-3 py-1.5 rounded-md bg-status-online text-text-primary font-medium hover:opacity-90 disabled:opacity-50"
        >
          {busy ? "Checking…" : "I unblocked it — Try again"}
        </button>
      </div>
    </div>
  );
}

function MicPermissionPill({ perm }: { perm: MicPermission }) {
  const map: Record<MicPermission, { label: string; cls: string }> = {
    granted: { label: "Allowed", cls: "bg-status-online/15 text-status-online border-status-online/40" },
    denied: { label: "Blocked", cls: "bg-status-error/15 text-status-error border-status-error/40" },
    prompt: { label: "Not granted", cls: "bg-bg-elevated text-text-tertiary border-border-subtle" },
    unsupported: { label: "Unsupported", cls: "bg-bg-elevated text-text-tertiary border-border-subtle" },
    unknown: { label: "Unknown", cls: "bg-bg-elevated text-text-tertiary border-border-subtle" },
  };
  const { label, cls } = map[perm];
  return (
    <span
      className={`inline-flex items-center text-[10.5px] px-2 py-0.5 rounded-full border font-medium ${cls}`}
    >
      {label}
    </span>
  );
}

// Dispatcher: inside the Capacitor app we deliver via native FCM (the Web Push
// API is unavailable in the Android WebView); inside the Windows desktop app
// there is no Web Push either (WebView2), and popups come from the app itself;
// everywhere else we use Web Push. Branching here — before any hooks — keeps
// the panels' state independent.
function MobilePushSection() {
  if (isNativeApp()) return <NativeMobilePush />;
  if (isDesktopApp()) return <DesktopAppPush />;
  return <WebMobilePush />;
}

// Windows desktop app: nothing to enable. Its popups are native Windows
// notifications raised by the app while it runs (also minimized to the tray).
function DesktopAppPush() {
  return (
    <Row
      icon={<Smartphone size={18} />}
      title="Mobile push"
      desc="Not needed in the desktop app: notifications come from the app while it is running, even when minimized to the tray. Install the Android app for lock-screen alerts on your phone."
    >
      <span className="inline-flex items-center text-[10.5px] px-2 py-0.5 rounded-full border border-border-subtle bg-bg-elevated text-text-tertiary font-medium">
        Desktop app
      </span>
    </Row>
  );
}

// Native (Capacitor Android) push panel — FCM. Shows server config status,
// whether this device is registered, last token refresh, and a test button.
function NativeMobilePush() {
  const [status, setStatus] = useState<NativePushStatus | null>(null);
  // Fast local permission, set BEFORE the network status call so the panel never
  // flashes the "Enable" button on remount when the OS permission is already
  // granted (e.g. returning from a chat after the mic prompt).
  const [perm, setPerm] = useState<NativePushStatus["permission"] | null>(null);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [confirm, confirmDialog] = useConfirm();

  async function refresh() {
    setPerm(await getNativePushPermission()); // instant, local — no network
    setStatus(await getNativePushStatus()); // enriches with server config + device count
  }
  useEffect(() => {
    refresh();
    // Re-validate when the screen becomes visible again. Navigating into a chat
    // (and granting the mic permission) backgrounds/remounts this panel; without
    // this it would reset to the "Enable" button until the next manual refresh.
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);

  async function onEnable() {
    setBusy(true);
    setMsg(null);
    try {
      const r = await enableNativePush();
      setMsg(
        r.ok
          ? "Notifications enabled on this device."
          : r.permission === "denied"
            ? "Permission denied — enable notifications for 4XBO Support in Android settings."
            : "Could not enable notifications."
      );
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  async function onDisable() {
    const ok = await confirm({
      title: "Unregister this device?",
      body: "This phone will stop getting lock-screen notifications for new messages until you enable them again here.",
      confirmLabel: "Unregister",
    });
    if (!ok) return;
    setBusy(true);
    setMsg(null);
    try {
      await disableNativePush();
      setMsg("This device unregistered.");
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  async function onTest() {
    setTesting(true);
    setMsg(null);
    try {
      const r = await sendTestNativePush();
      setMsg(
        r.ok
          ? `Sent — check your lock screen (${r.sent ?? 0} device${(r.sent ?? 0) === 1 ? "" : "s"}).`
          : r.reason === "fcm_not_configured"
            ? "Server push (FCM) isn't configured yet. Ask the admin to add the Firebase key."
            : "Could not send test notification."
      );
    } finally {
      setTesting(false);
    }
  }

  // Trust the authoritative server status once loaded; fall back to the fast
  // local permission while it's still in flight so the Enable button never flashes.
  const granted = (status?.permission ?? perm) === "granted";
  // Don't regress a registered device to "Off" if /fcm/status lagged or failed —
  // a remembered local token is a reliable optimistic signal.
  const registered =
    granted && ((status?.deviceCount ?? 0) > 0 || hasLocalPushToken());
  const headerDesc = !status && perm === null
    ? "Checking…"
    : status && !status.enabled
      ? "Server push (FCM) is not configured yet."
      : granted
        ? "You'll get notifications even when the app is closed."
        : "Turn on notifications to get alerts when the app is closed.";

  return (
    <>
      <Row icon={<Smartphone size={18} />} title="Mobile push" desc={headerDesc}>
        <span
          className={`inline-flex items-center text-[10.5px] px-2 py-0.5 rounded-full border font-medium ${
            registered
              ? "bg-status-online/15 text-status-online border-status-online/30"
              : "bg-bg-elevated text-text-tertiary border-border-subtle"
          }`}
        >
          {registered ? "Registered" : granted ? "Not registered" : "Off"}
        </span>
      </Row>

      <div className="px-5 py-4 space-y-3">
        {/* Status grid */}
        <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
          <dt className="text-text-tertiary">Push status</dt>
          <dd className="text-text-primary">
            {status?.enabled ? "Server configured" : "Not configured on server"}
          </dd>
          <dt className="text-text-tertiary">Permission</dt>
          <dd className="text-text-primary capitalize">
            {status?.permission ?? perm ?? "…"}
          </dd>
          <dt className="text-text-tertiary">Device registered</dt>
          <dd className="text-text-primary">
            {registered ? `Yes (${status?.deviceCount})` : "No"}
          </dd>
          <dt className="text-text-tertiary">Last token refresh</dt>
          <dd className="text-text-primary">
            {status?.lastTokenRefresh ? fmtAgo(status.lastTokenRefresh) : "—"}
          </dd>
        </dl>

        {/* Actions */}
        <div className="flex items-center gap-3 flex-wrap pt-1">
          {!granted ? (
            <button
              type="button"
              disabled={busy}
              onClick={onEnable}
              className="text-sm px-3 py-1.5 rounded-md bg-status-online text-text-primary font-medium hover:opacity-90 disabled:opacity-50"
            >
              {busy ? "Enabling…" : "Enable notifications"}
            </button>
          ) : (
            <>
              <button
                type="button"
                disabled={testing}
                onClick={onTest}
                className="text-sm px-3 py-1.5 rounded-md border border-border-subtle text-text-accent hover:bg-bg-elevated disabled:opacity-50"
              >
                {testing ? "Sending…" : "Send test notification"}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={onDisable}
                className="text-xs px-3 py-1.5 rounded-md border border-border-subtle text-text-tertiary hover:bg-bg-elevated disabled:opacity-50"
              >
                Unregister this device
              </button>
            </>
          )}
          {msg && <span className="text-xs text-text-tertiary">{msg}</span>}
        </div>
      </div>
      {confirmDialog}
    </>
  );
}

// Web Push panel (browser + installed PWA). Unchanged behaviour.
function WebMobilePush() {
  const [perm, setPerm] = useState<PushPermission>(getPushPermission());
  const [devices, setDevices] = useState<PushDevice[]>([]);
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [iosOpen, setIosOpen] = useState(false);
  const [confirm, confirmDialog] = useConfirm();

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
    const ok = await confirm({
      title: "Disable push on this device?",
      body: "This device will stop getting lock-screen notifications for new messages until you enable them again here.",
      confirmLabel: "Disable",
    });
    if (!ok) return;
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
            Setup — required for push to work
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
      {confirmDialog}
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
  // Mobile (<768px): allow the row to wrap so a wide control (e.g. Quiet
  // Hours' two dropdowns) drops to its own full-width line below the text
  // instead of crushing the description into a narrow vertical column. The
  // control aligns under the text (pl-12 clears the w-9 icon + gap-3).
  // Desktop (md+): flex-nowrap + md: overrides restore the original single-row
  // layout exactly — no visual change at >=768px.
  return (
    <div className="px-5 py-4 flex items-start gap-3 flex-wrap md:flex-nowrap">
      <div className="shrink-0 w-9 h-9 rounded-md bg-bg-elevated border border-border-subtle flex items-center justify-center text-text-accent">
        {icon}
      </div>
      <div className="flex-1 min-w-0">
        <div className="text-sm font-semibold text-text-primary">{title}</div>
        <div className="text-xs text-text-tertiary mt-0.5 leading-relaxed">{desc}</div>
      </div>
      <div className="shrink-0 w-full pl-12 md:w-auto md:pl-0 md:pt-0.5">{children}</div>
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
      className="text-sm rounded-md border border-border-subtle bg-bg-base text-text-primary px-2 py-1.5 outline-none focus:border-text-accent w-full md:w-auto"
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
