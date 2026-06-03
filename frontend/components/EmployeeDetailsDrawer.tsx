"use client";

/**
 * Read-only Employee Details panel shown when an admin taps an employee in the
 * directory. Presentation only — it renders data already loaded in the list
 * (no fetch, no mutation). Mirrors the "New Employee" card styling (Field
 * labels + input-look boxes, dark theme tokens).
 *
 * Layout: full-screen drawer on mobile (<md), right-side slide-over panel on
 * desktop (md+). No edit / archive / management controls by design.
 *
 * Password: employee passwords are bcrypt-hashed and never returned by the API,
 * so there is no plaintext to reveal. The eye toggle therefore swaps the masked
 * dots for an honest note rather than a real value — keeping the four-field
 * layout without implying the password is retrievable.
 */

import { useEffect, useState } from "react";
import { X, Eye, EyeOff } from "lucide-react";
import type { Employee } from "@/lib/types";

export default function EmployeeDetailsDrawer({
  employee,
  onClose,
}: {
  employee: Employee | null;
  onClose: () => void;
}) {
  const [showPw, setShowPw] = useState(false);

  // Reset the reveal whenever a different employee opens.
  useEffect(() => {
    setShowPw(false);
  }, [employee?.id]);

  // Esc closes the panel while it's open.
  useEffect(() => {
    if (!employee) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [employee, onClose]);

  if (!employee) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end"
      role="dialog"
      aria-modal="true"
      aria-labelledby="emp-details-title"
    >
      {/* Scrim — tap to dismiss. */}
      <div className="absolute inset-0 bg-[var(--scrim)]" onClick={onClose} />

      {/* Panel: full width on mobile (full-screen drawer), fixed right-side
          panel from md up. */}
      <div className="emp-panel relative ml-auto flex h-full w-full md:max-w-md flex-col bg-bg-surface border-l border-border-subtle shadow-2xl">
        <div className="flex items-center justify-between px-5 py-4 border-b border-border-subtle">
          <h2 id="emp-details-title" className="text-lg font-semibold text-text-primary">
            Employee Details
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="p-1.5 rounded-md text-text-tertiary hover:text-text-primary hover:bg-bg-elevated transition-colors"
          >
            <X size={18} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-5">
          <div className="bg-bg-base rounded-lg border border-border-subtle p-5 space-y-4">
            <Field label="Full Name">
              <ReadOnlyBox value={employee.name} />
            </Field>

            <Field label="Email">
              <ReadOnlyBox value={employee.email} />
            </Field>

            <Field label="Password">
              <div className="relative">
                <div className="w-full rounded-md border border-border-subtle bg-bg-surface text-text-primary text-sm py-2 pl-3 pr-10 min-h-[38px] flex items-center">
                  {showPw ? (
                    <span className="text-xs leading-snug text-text-tertiary">
                      {"Hidden — passwords are encrypted and can't be displayed."}
                    </span>
                  ) : (
                    <span className="tracking-widest select-none">••••••••••••</span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => setShowPw((v) => !v)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-text-tertiary hover:text-text-primary transition-colors"
                  aria-label={showPw ? "hide password" : "show password"}
                  tabIndex={-1}
                >
                  {showPw ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
            </Field>

            <Field label="Phone Number">
              <ReadOnlyBox value={employee.phone || "Not assigned"} />
            </Field>
          </div>
        </div>
      </div>

      <style jsx>{`
        .emp-panel {
          animation: emp-slide-in 180ms ease-out;
        }
        @keyframes emp-slide-in {
          from {
            transform: translateX(16px);
            opacity: 0.6;
          }
          to {
            transform: translateX(0);
            opacity: 1;
          }
        }
        :global(.readonly-box) {
          width: 100%;
          padding: 0.5rem 0.75rem;
          border-radius: 6px;
          border: 1px solid var(--border-subtle);
          background: var(--bg-surface);
          color: var(--text-primary);
          font-size: 0.875rem;
          word-break: break-word;
        }
      `}</style>
    </div>
  );
}

function ReadOnlyBox({ value }: { value: string }) {
  return <div className="readonly-box">{value}</div>;
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <div className="text-xs font-semibold uppercase tracking-wider text-text-secondary mb-1.5">
        {label}
      </div>
      {children}
    </label>
  );
}
