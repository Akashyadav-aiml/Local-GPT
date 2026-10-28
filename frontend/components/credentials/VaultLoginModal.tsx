"use client";
import { useEffect, useState } from "react";
import clsx from "clsx";
import { Loader2 } from "lucide-react";
import type { VaultRole } from "@/lib/credentials";
import { Modal, ghostButton, primaryButton } from "./Modal";

const label = "block text-sm font-medium text-text-primary mb-1.5";

/**
 * Admin: change a person's Credentials role. The login itself needs no
 * setting up here (every portal admin and operator has one), and the rest
 * (PDF permission, authenticator reset, disabling) is in the Access row menu.
 */
export function VaultLoginModal({
  open,
  person,
  initialRole,
  onClose,
  onSubmit,
}: {
  open: boolean;
  // Portal account the login belongs to.
  person: { username: string };
  initialRole: VaultRole;
  onClose: () => void;
  onSubmit: (role: VaultRole) => Promise<void>;
}) {
  const [role, setRole] = useState<VaultRole>(initialRole);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setRole(initialRole);
    setError(null);
    setSubmitting(false);
  }, [open, initialRole]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    try {
      await onSubmit(role);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed");
      setSubmitting(false);
    }
  }

  const close = () => {
    if (!submitting) onClose();
  };

  return (
    <Modal
      open={open}
      title={`Change role · ${person.username}`}
      onClose={close}
      footer={
        <>
          <button type="button" onClick={close} className={ghostButton} disabled={submitting}>
            Cancel
          </button>
          <button type="submit" form="vault-login-form" className={primaryButton} disabled={submitting}>
            {submitting && <Loader2 size={15} className="animate-spin" aria-hidden />}
            Save Changes
          </button>
        </>
      }
    >
      <form id="vault-login-form" onSubmit={submit} noValidate className="space-y-4">
        <fieldset>
          <legend className={label}>Role in Credentials</legend>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {(
              [
                ["admin", "Admin", "Everything a user can do, plus manages access, sees Activity, deletes projects (with an authenticator code) and restores deleted credentials and projects."],
                ["user", "User", "Creates and edits projects; views, copies, adds, edits and deletes credentials."],
              ] as const
            ).map(([value, title, hint]) => (
              <label
                key={value}
                className={clsx(
                  "flex items-start gap-2.5 rounded-lg border px-3 py-2.5 cursor-pointer transition-colors",
                  role === value
                    ? "border-[color-mix(in_srgb,var(--text-accent)_55%,transparent)] bg-[color-mix(in_srgb,var(--text-accent)_8%,transparent)]"
                    : "border-border-subtle hover:bg-bg-elevated",
                )}
              >
                <input
                  type="radio"
                  name="vault-role"
                  value={value}
                  checked={role === value}
                  onChange={() => setRole(value)}
                  className="mt-0.5 accent-[var(--text-accent)] w-4 h-4 cursor-pointer"
                />
                <span>
                  <span className="block text-sm font-medium text-text-primary">{title}</span>
                  <span className="block text-[12px] text-text-tertiary">{hint}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        {error && (
          <p role="alert" className="text-sm text-status-offline">
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}
