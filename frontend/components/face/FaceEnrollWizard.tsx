"use client";
import { useState } from "react";
import { CheckCircle2, ShieldCheck } from "lucide-react";
import { FaceCapture } from "@/components/face/FaceCapture";
import { confirmFacePassword, enrollFace, faceErrorCode, faceErrorText } from "@/lib/face";

export const FACE_PRIVACY_NOTE =
  "Only an encrypted face template is stored on our server, never photos. It is used only to unlock this portal.";

type Stage = "consent" | "password" | "capture" | "done";

/**
 * Face unlock setup: consent → password (checked by the server before the
 * camera opens, so a wrong password never reaches the capture, and a bystander
 * with an unlocked device can't enrol their own face) → guided capture of
 * centre, left, right, up, down and a blink → done.
 */
export function FaceEnrollWizard({
  rescan = false,
  onDone,
  onCancel,
  cancelLabel = "Cancel",
}: {
  /** Replacing an existing template (Settings → Re-scan face). */
  rescan?: boolean;
  onDone: () => void;
  onCancel: () => void;
  cancelLabel?: string;
}) {
  const [stage, setStage] = useState<Stage>("consent");
  const [password, setPassword] = useState("");
  const [passwordErr, setPasswordErr] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [fallback, setFallback] = useState<string | null>(null);

  if (stage === "consent") {
    return (
      <div className="space-y-4">
        <div className="flex items-start gap-3">
          <span className="mt-0.5 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-bg-elevated text-text-accent">
            <ShieldCheck size={18} />
          </span>
          <div className="space-y-2 text-sm text-text-secondary">
            <p className="font-semibold text-text-primary">
              {rescan ? "Re-scan your face" : "Set up Face unlock"}
            </p>
            <p>
              Once a day, this portal asks for a quick look at the camera before you can use it. Your password
              always works too.
            </p>
            <p className="text-text-tertiary">{FACE_PRIVACY_NOTE}</p>
          </div>
        </div>
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="h-9 rounded-md px-3 text-sm font-medium text-text-secondary hover:bg-bg-elevated transition-colors"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            onClick={() => setStage("password")}
            className="h-9 rounded-md bg-text-accent px-4 text-sm font-semibold text-bg-base hover:opacity-90 transition-opacity"
          >
            I agree
          </button>
        </div>
      </div>
    );
  }

  if (stage === "password") {
    return (
      <form
        className="space-y-4"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!password) {
            setPasswordErr("Enter your password.");
            return;
          }
          setPasswordErr(null);
          setChecking(true);
          try {
            await confirmFacePassword(password);
          } catch (err) {
            setPasswordErr(faceErrorText(err));
            return;
          } finally {
            setChecking(false);
          }
          setPassword("");
          setFallback(null);
          setStage("capture");
        }}
      >
        <div className="space-y-1.5">
          <label htmlFor="face-enroll-password" className="block text-sm font-medium text-text-primary">
            Confirm your password
          </label>
          <input
            id="face-enroll-password"
            type="password"
            autoComplete="current-password"
            autoFocus
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="h-10 w-full rounded-md border border-border-subtle bg-bg-base px-3 text-sm text-text-primary outline-none focus:shadow-focus"
          />
          {passwordErr && <p className="text-xs text-status-offline">{passwordErr}</p>}
        </div>
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="h-9 rounded-md px-3 text-sm font-medium text-text-secondary hover:bg-bg-elevated transition-colors"
          >
            {cancelLabel}
          </button>
          <button
            type="submit"
            disabled={checking}
            className="h-9 rounded-md bg-text-accent px-4 text-sm font-semibold text-bg-base hover:opacity-90 transition-opacity disabled:opacity-60"
          >
            {checking ? "Checking…" : "Continue"}
          </button>
        </div>
      </form>
    );
  }

  if (stage === "capture") {
    if (fallback) {
      return (
        <div className="space-y-4 text-center">
          <p className="text-sm text-text-secondary">{fallback}</p>
          <div className="flex items-center justify-center gap-2">
            <button
              type="button"
              onClick={onCancel}
              className="h-9 rounded-md px-3 text-sm font-medium text-text-secondary hover:bg-bg-elevated transition-colors"
            >
              {cancelLabel}
            </button>
            <button
              type="button"
              onClick={() => setFallback(null)}
              className="h-9 rounded-md border border-border-subtle px-3 text-sm font-medium text-text-primary hover:bg-bg-elevated transition-colors"
            >
              Try again
            </button>
          </div>
        </div>
      );
    }
    return (
      <div className="space-y-4">
        <FaceCapture
          purpose="enroll"
          submit={async (challengeId) => {
            await enrollFace(challengeId);
          }}
          onSuccess={() => {
            setStage("done");
          }}
          onFallback={setFallback}
          onOtherError={(e) => {
            const code = faceErrorCode(e);
            // The 10-minute password confirmation ran out (or the server restarted).
            if (code === "password_required") {
              setPasswordErr(faceErrorText(e));
              setStage("password");
              return true;
            }
            return false;
          }}
        />
        <div className="flex justify-center">
          <button
            type="button"
            onClick={onCancel}
            className="h-9 rounded-md px-3 text-sm font-medium text-text-secondary hover:bg-bg-elevated transition-colors"
          >
            {cancelLabel}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4 text-center">
      <CheckCircle2 size={36} className="mx-auto text-status-online" />
      <div className="space-y-1">
        <p className="text-base font-semibold text-text-primary">Face unlock is set up</p>
        <p className="text-sm text-text-tertiary">Next time the portal asks, just look at the camera.</p>
      </div>
      <button
        type="button"
        onClick={onDone}
        className="h-9 rounded-md bg-text-accent px-4 text-sm font-semibold text-bg-base hover:opacity-90 transition-opacity"
      >
        Done
      </button>
    </div>
  );
}
