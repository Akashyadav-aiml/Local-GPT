"use client";
import { useEffect, useState } from "react";
import clsx from "clsx";
import { Check, Copy, Eye, EyeOff, Loader2, Wand2 } from "lucide-react";
import type { VaultRole } from "@/lib/credentials";
import { Modal, ghostButton, primaryButton, secondaryButton, textInput } from "./Modal";

const label = "block text-sm font-medium text-text-primary mb-1.5";
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/;

// Mirrors the portal password policy (backend/src/auth/password.js).
function passwordProblem(p: string): string | null {
  if (p.length < 12) return "At least 12 characters";
  if (p.length > 24) return "At most 24 characters";
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) => re.test(p)).length;
  return classes < 3 ? "Use at least 3 of: lowercase, uppercase, digit, symbol" : null;
}

/** 16 characters with every class, no look-alikes (0/O, 1/l/I). */
function generatePassword(): string {
  const sets = ["abcdefghjkmnpqrstuvwxyz", "ABCDEFGHJKMNPQRSTUVWXYZ", "23456789", "!@#$%^&*-_"];
  const all = sets.join("");
  const rand = (n: number) => crypto.getRandomValues(new Uint32Array(1))[0] % n;
  const chars = sets.map((s) => s[rand(s.length)]);
  while (chars.length < 16) chars.push(all[rand(all.length)]);
  for (let i = chars.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

export type VaultLoginMode = "create" | "edit" | "reset";

export type VaultLoginValue = { username?: string; password?: string; role?: VaultRole; canExport?: boolean };

const TITLES: Record<VaultLoginMode, string> = {
  create: "Create Credentials login",
  edit: "Edit login",
  reset: "Reset password",
};

/**
 * Admin: create a person's Credentials login (email, password, role, PDF
 * permission), change its email/role, or set a new password. A new password
 * is generated and shown once so the admin can hand it over.
 */
export function VaultLoginModal({
  open,
  mode,
  person,
  initial,
  onClose,
  onSubmit,
}: {
  open: boolean;
  mode: VaultLoginMode;
  // Portal account the login belongs to.
  person: { username: string; portalRole: string };
  initial: { username: string; role: VaultRole } | null;
  onClose: () => void;
  onSubmit: (value: VaultLoginValue) => Promise<void>;
}) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<VaultRole>("user");
  const [password, setPassword] = useState("");
  const [canExport, setCanExport] = useState(false);
  const [show, setShow] = useState(true);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setEmail(initial?.username ?? (EMAIL_RE.test(person.username) ? person.username.toLowerCase() : ""));
    setRole(initial?.role ?? (person.portalRole === "admin" ? "admin" : "user"));
    setPassword(mode === "edit" ? "" : generatePassword());
    setCanExport(false);
    setShow(true);
    setCopied(false);
    setError(null);
    setSubmitting(false);
  }, [open, mode, initial, person.username, person.portalRole]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return;
    const value: VaultLoginValue = {};
    if (mode !== "reset") {
      const name = email.trim().toLowerCase();
      if (!EMAIL_RE.test(name)) {
        setError("Enter a valid login email");
        return;
      }
      value.username = name;
      value.role = role;
    }
    if (mode !== "edit") {
      const problem = passwordProblem(password);
      if (problem) {
        setError(`Password: ${problem.toLowerCase()}`);
        return;
      }
      value.password = password;
    }
    if (mode === "create") value.canExport = canExport;
    setSubmitting(true);
    try {
      await onSubmit(value);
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
      title={`${TITLES[mode]} · ${person.username}`}
      onClose={close}
      footer={
        <>
          <button type="button" onClick={close} className={ghostButton} disabled={submitting}>
            Cancel
          </button>
          <button type="submit" form="vault-login-form" className={primaryButton} disabled={submitting}>
            {submitting && <Loader2 size={15} className="animate-spin" aria-hidden />}
            {mode === "create" ? "Create login" : mode === "reset" ? "Set new password" : "Save Changes"}
          </button>
        </>
      }
    >
      <form id="vault-login-form" onSubmit={submit} noValidate className="space-y-4">
        <p className="text-sm text-text-tertiary">
          {mode === "create" &&
            "They sign in to Credentials with this email and password once, scan a QR code with an authenticator app, and after that only type the app’s code."}
          {mode === "edit" && "A new email means they sign in with email and password again (their authenticator stays)."}
          {mode === "reset" &&
            "They are signed out of Credentials and sign in with their email and this new password next time. Their authenticator stays."}
        </p>

        {mode !== "reset" && (
          <>
            <div>
              <label htmlFor="vault-login-email" className={label}>
                Login email
              </label>
              <input
                id="vault-login-email"
                type="email"
                inputMode="email"
                autoFocus
                value={email}
                maxLength={120}
                autoComplete="off"
                placeholder="name@4xbo.com"
                onChange={(e) => setEmail(e.target.value)}
                className={textInput}
              />
            </div>
            <fieldset>
              <legend className={label}>Role in Credentials</legend>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {(
                  [
                    ["admin", "Admin", "Manages logins, sees Activity, deletes and edits projects."],
                    ["user", "User", "Views, copies, adds and edits credentials."],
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
          </>
        )}

        {mode !== "edit" && (
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label htmlFor="vault-login-password" className="text-sm font-medium text-text-primary">
                {mode === "reset" ? "New password" : "Password"}
              </label>
              <button
                type="button"
                onClick={() => {
                  setPassword(generatePassword());
                  setShow(true);
                }}
                className="inline-flex items-center gap-1 text-[13px] text-text-accent hover:underline"
              >
                <Wand2 size={13} aria-hidden /> Generate
              </button>
            </div>
            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <input
                  id="vault-login-password"
                  type={show ? "text" : "password"}
                  value={password}
                  maxLength={24}
                  autoComplete="new-password"
                  spellCheck={false}
                  onChange={(e) => setPassword(e.target.value)}
                  className={clsx(textInput, "font-mono pr-10")}
                />
                <button
                  type="button"
                  onClick={() => setShow((s) => !s)}
                  aria-label={show ? "Hide password" : "Show password"}
                  className="absolute right-1 top-1/2 -translate-y-1/2 p-1.5 rounded-md text-text-tertiary hover:text-text-primary"
                >
                  {show ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
              <button
                type="button"
                disabled={!password}
                onClick={() => {
                  void navigator.clipboard.writeText(password).then(() => {
                    setCopied(true);
                    window.setTimeout(() => setCopied(false), 1500);
                  });
                }}
                aria-label="Copy password"
                className={clsx(secondaryButton, "h-10 w-10 px-0")}
              >
                {copied ? <Check size={16} /> : <Copy size={16} />}
              </button>
            </div>
            <p className="mt-1.5 text-[12px] text-text-tertiary">
              12–24 characters with 3 of: lowercase, uppercase, digit, symbol. Copy it now; it can’t be shown again.
            </p>
          </div>
        )}

        {mode === "create" && (
          <label className="flex items-start gap-2.5 text-sm text-text-secondary cursor-pointer">
            <input
              type="checkbox"
              checked={canExport}
              onChange={(e) => setCanExport(e.target.checked)}
              className="mt-0.5 accent-[var(--text-accent)] w-4 h-4 cursor-pointer"
            />
            <span>
              Can download credentials as PDF
              <span className="block text-[12px] text-text-tertiary">
                Lets them export every credential into one encrypted file. Give this to as few people as possible.
              </span>
            </span>
          </label>
        )}

        {error && (
          <p role="alert" className="text-sm text-status-offline">
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}
