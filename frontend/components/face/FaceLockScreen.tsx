"use client";
import { useState } from "react";
import { Loader2, ScanFace } from "lucide-react";
import { useConfirm } from "@/components/ConfirmDialog";
import { BrandLogo } from "@/components/ui/BrandLogo";
import { FaceCapture } from "@/components/face/FaceCapture";
import { FaceEnrollWizard } from "@/components/face/FaceEnrollWizard";
import { logout, type SessionUser } from "@/lib/auth";
import { faceErrorText, unlockWithPassword, verifyFace } from "@/lib/face";
import { notify } from "@/lib/notify";

type Mode = "face" | "password" | "setup" | "enroll";

const UNAVAILABLE = "Face check isn't available right now. Use your password.";

/**
 * The daily unlock, shown by AuthGate instead of the whole app while
 * `user.faceLock.locked`. Nothing else is mounted meanwhile (no socket, no
 * providers); the backend answers every other API call with 403
 * `face_required` until this session passes the check. In password mode
 * (`faceLock.method === "password"`, Face unlock paused) only the password
 * form shows.
 */
export default function FaceLockScreen({
  user,
  reload,
}: {
  user: SessionUser;
  /** AuthGate's reload(): re-reads /api/auth/me (unlocked → the app shows). */
  reload: () => Promise<void>;
}) {
  const lock = user.faceLock;
  const passwordOnly = lock?.method === "password";
  const available = !passwordOnly && !!lock?.available;
  const setup = !passwordOnly && (lock?.reason === "setup" || !lock?.enrolled);
  const [mode, setMode] = useState<Mode>(
    passwordOnly ? "password" : setup ? "setup" : available ? "face" : "password"
  );
  const [note, setNote] = useState<string | null>(!passwordOnly && !setup && !available ? UNAVAILABLE : null);
  const [confirm, confirmDialog] = useConfirm();
  const name = (user.displayName && user.displayName.trim()) || user.username;

  function toPassword(message: string | null) {
    setNote(message);
    setMode("password");
  }

  async function onSignOut() {
    const ok = await confirm({
      title: "Sign out?",
      body: "You'll need to sign in again to use the portal on this device.",
      confirmLabel: "Sign out",
    });
    if (!ok) return;
    try {
      await logout();
      notify.success("Signed out");
    } catch {
      notify.info("Signed out locally");
    }
    // A 401 now: AuthGate sends this tab to /login.
    await reload();
  }

  let title = "Face check";
  let subtitle = `Signed in as ${name}. Look at the camera to unlock the portal for today.`;
  if (mode === "password") {
    title = passwordOnly ? "Enter your password" : "Unlock with password";
    subtitle = passwordOnly
      ? `Signed in as ${name}. Enter your password once a day to keep using the portal.`
      : `Signed in as ${name}.`;
  } else if (mode === "setup") {
    title = "Your admin requires Face unlock";
    subtitle = `Signed in as ${name}. Set it up now, or use your password today.`;
  } else if (mode === "enroll") {
    title = "Set up Face unlock";
    subtitle = `Signed in as ${name}.`;
  }

  return (
    <div className="min-h-screen w-full bg-bg-base flex flex-col items-center justify-center px-4 py-10">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex flex-col items-center text-center">
          <div className="relative mb-4 h-12 w-12">
            <BrandLogo className="absolute inset-0 h-12 w-12" lightClassName="rounded-xl" />
          </div>
          <h1 className="text-xl font-semibold tracking-tight text-text-primary">{title}</h1>
          <p className="mt-1 text-sm text-text-tertiary">{subtitle}</p>
        </div>

        <div className="rounded-xl border border-border-subtle bg-bg-surface p-5">
          {mode === "face" && (
            <FaceCapture
              purpose="verify"
              submit={async (challengeId) => {
                await verifyFace(challengeId);
              }}
              onSuccess={() => void reload()}
              onFallback={toPassword}
            />
          )}

          {mode === "password" && (
            <PasswordUnlock note={note} onUnlocked={() => void reload()} />
          )}

          {mode === "setup" && (
            <div className="space-y-4">
              <div className="flex items-start gap-3">
                <span className="mt-0.5 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-bg-elevated text-text-accent">
                  <ScanFace size={18} />
                </span>
                <p className="text-sm text-text-secondary">
                  {available
                    ? "Once a day the portal checks it's really you with a quick look at the camera. Setup takes under a minute."
                    : "Face setup isn't available right now. Use your password today."}
                </p>
              </div>
              <div className="flex flex-col gap-2">
                {available && (
                  <button
                    type="button"
                    onClick={() => setMode("enroll")}
                    className="h-10 w-full rounded-md bg-text-accent text-sm font-semibold text-bg-base hover:opacity-90 transition-opacity"
                  >
                    Set up now
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => toPassword(null)}
                  className="h-10 w-full rounded-md border border-border-subtle text-sm font-medium text-text-primary hover:bg-bg-elevated transition-colors"
                >
                  Use password today
                </button>
              </div>
            </div>
          )}

          {mode === "enroll" && (
            <FaceEnrollWizard
              onDone={() => void reload()}
              onCancel={() => setMode("setup")}
              cancelLabel="Back"
            />
          )}
        </div>

        <div className="mt-4 flex items-center justify-center gap-4 text-sm">
          {mode === "face" && (
            <button
              type="button"
              onClick={() => toPassword(null)}
              className="font-medium text-text-accent hover:underline"
            >
              Use password instead
            </button>
          )}
          {mode === "password" && available && !setup && (
            <button
              type="button"
              onClick={() => {
                setNote(null);
                setMode("face");
              }}
              className="font-medium text-text-accent hover:underline"
            >
              Use face instead
            </button>
          )}
          {mode === "password" && setup && (
            <button
              type="button"
              onClick={() => setMode("setup")}
              className="font-medium text-text-accent hover:underline"
            >
              Back
            </button>
          )}
          <button type="button" onClick={onSignOut} className="text-text-tertiary hover:text-text-primary">
            Sign out
          </button>
        </div>
      </div>
      {confirmDialog}
    </div>
  );
}

function PasswordUnlock({ note, onUnlocked }: { note: string | null; onUnlocked: () => void }) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!password) {
      setErr("Enter your password.");
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      await unlockWithPassword(password);
      onUnlocked();
    } catch (e2) {
      setErr(faceErrorText(e2));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="space-y-4">
      {note && <p className="text-sm text-text-secondary">{note}</p>}
      <div className="space-y-1.5">
        <label htmlFor="face-unlock-password" className="block text-sm font-medium text-text-primary">
          Password
        </label>
        <input
          id="face-unlock-password"
          type="password"
          autoComplete="current-password"
          autoFocus
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="h-10 w-full rounded-md border border-border-subtle bg-bg-base px-3 text-sm text-text-primary outline-none focus:shadow-focus"
        />
        {err && <p className="text-xs text-status-offline">{err}</p>}
      </div>
      <button
        type="submit"
        disabled={busy}
        className="flex h-10 w-full items-center justify-center gap-2 rounded-md bg-text-accent text-sm font-semibold text-bg-base hover:opacity-90 transition-opacity disabled:opacity-60"
      >
        {busy && <Loader2 size={16} className="animate-spin" aria-hidden />}
        {busy ? "Unlocking…" : "Unlock"}
      </button>
    </form>
  );
}
