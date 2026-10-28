"use client";
import { useEffect, useState } from "react";
import { Loader2, Trash2 } from "lucide-react";
import { notify } from "@/lib/notify";
import { apiErrorCode, credentialCountLabel, deleteCredentialProject } from "@/lib/credentials";
import { CodeInput } from "./CodeInput";
import { Modal, ghostButton } from "./Modal";

const dangerButton =
  "inline-flex items-center justify-center gap-2 h-9 px-4 rounded-md text-sm font-semibold bg-status-offline text-white hover:opacity-90 transition-opacity disabled:opacity-40 disabled:cursor-not-allowed";

/**
 * Delete a project (Credentials admins). The popup states what disappears,
 * then asks for a fresh authenticator code; the server checks both the
 * admin role and the code before anything is deleted.
 */
export function DeleteProjectDialog({
  project,
  onClose,
  onDeleted,
}: {
  // null = closed.
  project: { id: number; name: string; credentialCount: number } | null;
  onClose: () => void;
  onDeleted: (p: { id: number; name: string }) => void;
}) {
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setCode("");
    setError(null);
    setBusy(false);
  }, [project?.id]);

  async function submit(value = code) {
    if (!project || busy) return;
    if (!/^\d{6}$/.test(value)) {
      setError("Enter the 6-digit code from your authenticator app");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await deleteCredentialProject(project.id, value);
      notify.success(`Deleted ${project.name}`, { description: "An admin can restore it from Recently deleted." });
      onDeleted(project);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn’t delete project");
      // A wrong or used code can't be tried again.
      if (apiErrorCode(err) === "invalid_code") setCode("");
      setBusy(false);
    }
  }

  const close = () => {
    if (!busy) onClose();
  };

  return (
    <Modal
      open={!!project}
      title={project ? `Delete ‘${project.name}’?` : ""}
      onClose={close}
      footer={
        <>
          <button type="button" onClick={close} className={ghostButton} disabled={busy}>
            Cancel
          </button>
          <button
            type="submit"
            form="delete-project-form"
            className={dangerButton}
            disabled={busy || code.length !== 6}
          >
            {busy ? <Loader2 size={15} className="animate-spin" aria-hidden /> : <Trash2 size={15} aria-hidden />}
            Delete project
          </button>
        </>
      }
    >
      {project && (
        <form
          id="delete-project-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
          noValidate
          className="space-y-4"
        >
          <div className="rounded-lg border border-[color-mix(in_srgb,var(--status-offline)_35%,transparent)] bg-[color-mix(in_srgb,var(--status-offline)_8%,transparent)] px-3 py-2.5 text-[13px] text-text-secondary">
            {project.credentialCount > 0
              ? `The project and its ${credentialCountLabel(project.credentialCount)} disappear for everyone.`
              : "The project disappears for everyone."}{" "}
            An admin can restore it from Recently deleted on the Projects page.
          </div>

          <div>
            <label htmlFor="delete-project-code" className="block text-sm font-medium text-text-primary mb-1.5">
              Authenticator code
            </label>
            <CodeInput
              id="delete-project-code"
              label="Authenticator code"
              size="md"
              value={code}
              onChange={(v) => {
                setCode(v);
                if (error) setError(null);
              }}
              invalid={!!error}
              disabled={busy}
            />
            <p className="mt-1.5 text-[12px] text-text-tertiary">Enter the current code from your authenticator app to confirm.</p>
          </div>

          {error && (
            <p role="alert" className="text-sm text-status-offline">
              {error}
            </p>
          )}
        </form>
      )}
    </Modal>
  );
}
