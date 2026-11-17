"use client";
import { useEffect, useState } from "react";
import { Loader2, ScanFace, ShieldCheck } from "lucide-react";
import { useAuth } from "@/components/AuthGate";
import { useConfirm } from "@/components/ConfirmDialog";
import { Skeleton } from "@/components/ui/Skeleton";
import { FACE_PRIVACY_NOTE, FaceEnrollWizard } from "@/components/face/FaceEnrollWizard";
import { faceErrorText, faceUnlockOn, getFaceStatus, removeMyFace, type FaceStatus } from "@/lib/face";
import { notify } from "@/lib/notify";

type Mode = "view" | "enroll" | "remove";

function fmtDate(ts: number) {
  return new Date(ts).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

export default function FaceUnlockSettingsPage() {
  const { user, reload } = useAuth();
  const enabled = faceUnlockOn(user?.faceLock);
  const [status, setStatus] = useState<FaceStatus | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>("view");

  async function load() {
    setLoadErr(null);
    try {
      setStatus(await getFaceStatus());
    } catch (e) {
      setLoadErr(faceErrorText(e));
    }
  }

  useEffect(() => {
    if (enabled) void load();
  }, [enabled]);

  if (!user) return null;

  return (
    <div className="max-w-2xl mx-auto px-6 py-8">
      <h1 className="text-2xl font-semibold text-text-primary tracking-tight mb-6">Face unlock</h1>

      {!enabled ? (
        <div className="bg-bg-surface rounded-lg border border-border-subtle px-5 py-4 text-sm text-text-tertiary">
          Face unlock isn&apos;t turned on for this portal.
        </div>
      ) : loadErr && !status ? (
        <div className="bg-bg-surface rounded-lg border border-border-subtle px-5 py-4 space-y-3">
          <p className="text-sm text-text-secondary">{loadErr}</p>
          <button
            type="button"
            onClick={() => void load()}
            className="h-9 rounded-md border border-border-subtle px-3 text-sm font-medium text-text-primary hover:bg-bg-elevated transition-colors"
          >
            Try again
          </button>
        </div>
      ) : !status ? (
        <FaceSettingsSkeleton />
      ) : mode === "enroll" ? (
        <div className="bg-bg-surface rounded-lg border border-border-subtle p-5">
          <FaceEnrollWizard
            rescan={status.faceLock.enrolled}
            onCancel={() => setMode("view")}
            onDone={() => {
              notify.success("Face unlock is set up");
              setMode("view");
              void load();
              void reload();
            }}
          />
        </div>
      ) : (
        <FaceStatusCard
          status={status}
          removing={mode === "remove"}
          onEnroll={() => setMode("enroll")}
          onRemove={() => setMode("remove")}
          onCancelRemove={() => setMode("view")}
          onRemoved={() => {
            setMode("view");
            void load();
            void reload();
          }}
        />
      )}
    </div>
  );
}

function FaceSettingsSkeleton() {
  return (
    <div className="bg-bg-surface rounded-lg border border-border-subtle divide-y divide-border-subtle">
      {Array.from({ length: 2 }).map((_, i) => (
        <div key={i} className="px-5 py-4 flex items-start gap-3">
          <Skeleton className="w-9 h-9 rounded-md shrink-0" />
          <div className="flex-1 min-w-0 space-y-2">
            <Skeleton className="h-4 w-40" />
            <Skeleton className="h-3 w-full max-w-[300px]" />
          </div>
          <Skeleton className="h-9 w-24 shrink-0" />
        </div>
      ))}
    </div>
  );
}

function FaceStatusCard({
  status,
  removing,
  onEnroll,
  onRemove,
  onCancelRemove,
  onRemoved,
}: {
  status: FaceStatus;
  removing: boolean;
  onEnroll: () => void;
  onRemove: () => void;
  onCancelRemove: () => void;
  onRemoved: () => void;
}) {
  const { enrolled, available, requiredForAll } = status.faceLock;
  const [confirm, confirmDialog] = useConfirm();
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function onTurnOff(e: React.FormEvent) {
    e.preventDefault();
    if (!password) {
      setErr("Enter your password.");
      return;
    }
    const ok = await confirm({
      title: "Turn off Face unlock?",
      body: requiredForAll
        ? "Your face template is deleted from our server. Your admin requires Face unlock, so you'll be asked to set it up again."
        : "Your face template is deleted from our server. You can set it up again any time.",
      confirmLabel: "Turn off",
    });
    if (!ok) return;
    setBusy(true);
    setErr(null);
    try {
      await removeMyFace(password);
      setPassword("");
      notify.success("Face unlock turned off");
      onRemoved();
    } catch (e2) {
      setErr(faceErrorText(e2));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="bg-bg-surface rounded-lg border border-border-subtle divide-y divide-border-subtle">
      <div className="px-5 py-4 flex flex-wrap items-start gap-3">
        <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-bg-elevated text-text-accent">
          <ScanFace size={18} />
        </span>
        <div className="flex-1 min-w-[180px]">
          <p className="text-sm font-semibold text-text-primary">
            {enrolled && status.enrolledAt ? `On since ${fmtDate(status.enrolledAt)}` : enrolled ? "On" : "Not set up"}
          </p>
          <p className="mt-0.5 text-sm text-text-tertiary">
            {enrolled
              ? "Once a day, a quick look at the camera unlocks the portal on each device. Your password always works too."
              : requiredForAll
                ? "Your admin requires Face unlock. Until you set it up, you unlock each day with your password."
                : "Unlock the portal each day with a quick look at the camera instead of your password."}
          </p>
          {!available && (
            <p className="mt-1 text-xs text-text-tertiary">Face setup isn&apos;t available right now. Try again later.</p>
          )}
        </div>
        {!removing && (
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onEnroll}
              disabled={!available}
              className={
                enrolled
                  ? "h-9 rounded-md border border-border-subtle px-3 text-sm font-medium text-text-primary hover:bg-bg-elevated transition-colors disabled:opacity-60"
                  : "h-9 rounded-md bg-text-accent px-4 text-sm font-semibold text-bg-base hover:opacity-90 transition-opacity disabled:opacity-60"
              }
            >
              {enrolled ? "Re-scan face" : "Set up"}
            </button>
            {enrolled && (
              <button
                type="button"
                onClick={onRemove}
                className="h-9 rounded-md border border-border-subtle px-3 text-sm font-medium text-text-accent hover:bg-[var(--gold-hover)] transition-colors"
              >
                Turn off
              </button>
            )}
          </div>
        )}
      </div>

      {removing && (
        <form onSubmit={onTurnOff} className="px-5 py-4 space-y-3">
          <label htmlFor="face-off-password" className="block text-sm font-medium text-text-primary">
            Confirm your password to turn off Face unlock
          </label>
          <input
            id="face-off-password"
            type="password"
            autoComplete="current-password"
            autoFocus
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="h-10 w-full max-w-sm rounded-md border border-border-subtle bg-bg-base px-3 text-sm text-text-primary outline-none focus:shadow-focus"
          />
          {err && <p className="text-xs text-status-offline">{err}</p>}
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => {
                setPassword("");
                setErr(null);
                onCancelRemove();
              }}
              className="h-9 rounded-md px-3 text-sm font-medium text-text-secondary hover:bg-bg-elevated transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy}
              className="inline-flex h-9 items-center gap-2 rounded-md bg-status-offline px-4 text-sm font-semibold text-white hover:opacity-90 transition-opacity disabled:opacity-60"
            >
              {busy && <Loader2 size={14} className="animate-spin" aria-hidden />}
              Turn off
            </button>
          </div>
        </form>
      )}

      <div className="px-5 py-4 flex items-start gap-3">
        <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-bg-elevated text-text-tertiary">
          <ShieldCheck size={18} />
        </span>
        <p className="text-sm text-text-tertiary">{FACE_PRIVACY_NOTE}</p>
      </div>
      {confirmDialog}
    </div>
  );
}
