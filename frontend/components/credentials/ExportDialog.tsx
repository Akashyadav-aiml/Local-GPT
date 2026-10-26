"use client";
import { useEffect, useState } from "react";
import clsx from "clsx";
import { Eye, EyeOff, FileLock2, Loader2 } from "lucide-react";
import { notify } from "@/lib/notify";
import { apiErrorCode, exportCredentialsPdf } from "@/lib/credentials";
import { Modal, ghostButton, primaryButton, textInput } from "./Modal";

const label = "block text-sm font-medium text-text-primary mb-1.5";

/**
 * Download credentials as an encrypted PDF: either everything (active
 * projects, optionally inactive too) or one project. Asks for a password to
 * lock the file and a fresh authenticator code.
 */
export function ExportDialog({
  open,
  project,
  onClose,
}: {
  open: boolean;
  // null = all projects.
  project: { id: number; name: string } | null;
  onClose: () => void;
}) {
  const [includeInactive, setIncludeInactive] = useState(false);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [show, setShow] = useState(false);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setIncludeInactive(false);
    setPassword("");
    setConfirm("");
    setShow(false);
    setCode("");
    setError(null);
    setBusy(false);
  }, [open]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (password.trim().length < 8 || password.length > 64) {
      setError("PDF password must be 8–64 characters");
      return;
    }
    if (password !== confirm) {
      setError("The two PDF passwords don't match");
      return;
    }
    if (!/^\d{6}$/.test(code)) {
      setError("Enter the 6-digit code from your authenticator app");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const name = await exportCredentialsPdf(
        project
          ? { scope: "project", projectId: project.id, code, pdfPassword: password }
          : { scope: "all", includeInactive, code, pdfPassword: password },
      );
      notify.success("PDF downloaded", { description: `${name}. Open it with the password you just chose.` });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Download failed");
      // A used or wrong code can't be retried; the password can.
      if (apiErrorCode(err) === "invalid_code") setCode("");
      setBusy(false);
    }
  }

  const close = () => {
    if (!busy) onClose();
  };

  return (
    <Modal
      open={open}
      title={project ? `Download ${project.name} as PDF` : "Download all credentials as PDF"}
      onClose={close}
      footer={
        <>
          <button type="button" onClick={close} className={ghostButton} disabled={busy}>
            Cancel
          </button>
          <button type="submit" form="export-form" className={primaryButton} disabled={busy}>
            {busy ? <Loader2 size={15} className="animate-spin" aria-hidden /> : <FileLock2 size={15} aria-hidden />}
            Download PDF
          </button>
        </>
      }
    >
      <form id="export-form" onSubmit={submit} noValidate className="space-y-4">
        <div className="rounded-lg border border-[color-mix(in_srgb,var(--status-offline)_35%,transparent)] bg-[color-mix(in_srgb,var(--status-offline)_8%,transparent)] px-3 py-2.5 text-[13px] text-text-secondary">
          The file holds every password in {project ? "this project" : "the selected projects"}. It is encrypted
          with the password below; keep the file somewhere safe and never send it over WhatsApp or email. This
          download is recorded in Activity.
        </div>

        {!project && (
          <label className="flex items-start gap-2.5 text-sm text-text-secondary cursor-pointer">
            <input
              type="checkbox"
              checked={includeInactive}
              onChange={(e) => setIncludeInactive(e.target.checked)}
              className="mt-0.5 accent-[var(--text-accent)] w-4 h-4 cursor-pointer"
            />
            <span>
              Include inactive projects
              <span className="block text-[12px] text-text-tertiary">Off: active projects only.</span>
            </span>
          </label>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label htmlFor="export-password" className={label}>
              PDF password
            </label>
            <div className="relative">
              <input
                id="export-password"
                autoFocus
                type={show ? "text" : "password"}
                value={password}
                maxLength={64}
                autoComplete="new-password"
                onChange={(e) => setPassword(e.target.value)}
                className={clsx(textInput, "pr-10")}
              />
              <button
                type="button"
                onClick={() => setShow((s) => !s)}
                aria-label={show ? "Hide PDF password" : "Show PDF password"}
                className="absolute right-1 top-1/2 -translate-y-1/2 p-1.5 rounded-md text-text-tertiary hover:text-text-primary"
              >
                {show ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </div>
          </div>
          <div>
            <label htmlFor="export-confirm" className={label}>
              Repeat password
            </label>
            <input
              id="export-confirm"
              type={show ? "text" : "password"}
              value={confirm}
              maxLength={64}
              autoComplete="new-password"
              onChange={(e) => setConfirm(e.target.value)}
              className={textInput}
            />
          </div>
        </div>
        <p className="-mt-2 text-[12px] text-text-tertiary">
          8–64 characters. You need it every time you open the file; nobody can recover it.
        </p>

        <div>
          <label htmlFor="export-code" className={label}>
            Authenticator code
          </label>
          <input
            id="export-code"
            value={code}
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            placeholder="000000"
            onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
            className={clsx(textInput, "font-mono text-lg tracking-[0.4em] text-center")}
          />
          <p className="mt-1.5 text-[12px] text-text-tertiary">A new code from your app, even though you are signed in.</p>
        </div>

        {error && (
          <p role="alert" className="text-sm text-status-offline">
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}
