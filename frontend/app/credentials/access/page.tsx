"use client";

/**
 * Access — who can open Credentials. Each admin/operator gets a Credentials
 * login: an email + password used once to set up their authenticator app,
 * after which they unlock with the app's code (every hour).
 *
 * Portal admins reach this page without unlocking (to create the first
 * logins); Credentials admins who aren't portal admins unlock first.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import {
  AlertTriangle,
  EllipsisVertical,
  FileLock2,
  KeyRound,
  LockKeyholeOpen,
  Pencil,
  Power,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Trash2,
  UserCog,
  UserPlus,
} from "lucide-react";
import { useAuth } from "@/components/AuthGate";
import { useConfirm } from "@/components/ConfirmDialog";
import { secondaryButton, primaryButton } from "@/components/credentials/Modal";
import { VaultLoginModal, type VaultLoginMode, type VaultLoginValue } from "@/components/credentials/VaultLoginModal";
import { useVault } from "@/components/credentials/VaultProvider";
import { notify } from "@/lib/notify";
import {
  createVaultAccess,
  deleteVaultAccess,
  listVaultAccess,
  updateVaultAccess,
  type VaultAccessPatch,
  type VaultAccessRow,
  type VaultRole,
} from "@/lib/credentials";

type Editing =
  | { open: false }
  | { open: true; mode: VaultLoginMode; row: VaultAccessRow; initial: { username: string; role: VaultRole } | null };

const menuItem =
  "w-full flex items-center gap-2.5 px-3 py-2 text-sm text-left text-text-secondary hover:bg-bg-elevated hover:text-text-primary";

type Tone = "muted" | "ok" | "warn" | "bad";

function statusOf(row: VaultAccessRow): { label: string; tone: Tone } {
  const v = row.vault;
  if (!v) return { label: "Not set up", tone: "muted" };
  if (v.disabled) return { label: "Disabled", tone: "bad" };
  if (v.lockedUntil) {
    const t = new Date(v.lockedUntil).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    return { label: `Locked until ${t}`, tone: "bad" };
  }
  if (!v.enrolled) return { label: "Waiting for first sign-in", tone: "warn" };
  if (v.needsPassword) return { label: "Signs in with password next", tone: "warn" };
  return { label: "Active", tone: "ok" };
}

const toneClass: Record<Tone, string> = {
  muted: "text-text-tertiary border-border-subtle",
  ok: "text-status-online border-[color-mix(in_srgb,var(--status-online)_40%,transparent)]",
  warn: "text-text-accent border-[color-mix(in_srgb,var(--text-accent)_40%,transparent)]",
  bad: "text-status-offline border-[color-mix(in_srgb,var(--status-offline)_40%,transparent)]",
};

export default function AccessPage() {
  const { user } = useAuth();
  const { status, refresh: refreshVault } = useVault();
  const allowed = user?.role === "admin" || !!status?.canManageAccess;
  const [rows, setRows] = useState<VaultAccessRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing>({ open: false });
  const [confirm, confirmDialog] = useConfirm();

  const load = useCallback(async () => {
    try {
      setRows(await listVaultAccess());
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    }
  }, []);

  useEffect(() => {
    if (allowed) void load();
  }, [allowed, load]);

  // Changing your own login can end your own session or role.
  const afterChange = async (row: VaultAccessRow) => {
    await load();
    if (row.userId === user?.id) await refreshVault();
  };

  async function apply(row: VaultAccessRow, patch: VaultAccessPatch, done: string) {
    try {
      await updateVaultAccess(row.userId, patch);
      notify.success(done);
      await afterChange(row);
    } catch (e) {
      notify.error("Couldn’t update", { description: e instanceof Error ? e.message : undefined });
    }
  }

  const open = (row: VaultAccessRow, mode: VaultLoginMode) =>
    setEditing({
      open: true,
      mode,
      row,
      initial: row.vault ? { username: row.vault.username, role: row.vault.role } : null,
    });

  async function resetAuthenticator(row: VaultAccessRow) {
    const ok = await confirm({
      title: `Reset ${row.portalUsername}'s authenticator?`,
      body: "They are signed out of Credentials. Next time they sign in with email and password and scan a new QR code. Use this when a phone is lost or replaced.",
      confirmLabel: "Reset",
    });
    if (ok) await apply(row, { resetAuthenticator: true }, "Authenticator reset");
  }

  async function toggleDisabled(row: VaultAccessRow) {
    const disabling = !row.vault?.disabled;
    if (disabling) {
      const ok = await confirm({
        title: `Disable ${row.portalUsername}'s login?`,
        body: "They lose access to Credentials straight away, until you enable it again.",
        confirmLabel: "Disable",
      });
      if (!ok) return;
    }
    await apply(row, { disabled: disabling }, disabling ? "Login disabled" : "Login enabled");
  }

  async function toggleExport(row: VaultAccessRow) {
    const granting = !row.vault?.canExport;
    if (granting) {
      const ok = await confirm({
        title: `Let ${row.portalUsername} download credentials as PDF?`,
        body: "They can export every credential into one password-protected file. Each download needs a fresh authenticator code and is recorded in Activity.",
        confirmLabel: "Allow",
      });
      if (!ok) return;
    }
    await apply(row, { canExport: granting }, granting ? "PDF download allowed" : "PDF download removed");
  }

  async function remove(row: VaultAccessRow) {
    const ok = await confirm({
      title: `Remove ${row.portalUsername}'s login?`,
      body: "Their email, password and authenticator are deleted. You can create a new login later.",
      confirmLabel: "Remove",
    });
    if (!ok) return;
    try {
      await deleteVaultAccess(row.userId);
      notify.success("Login removed");
      await afterChange(row);
    } catch (e) {
      notify.error("Couldn’t remove", { description: e instanceof Error ? e.message : undefined });
    }
  }

  async function save(value: VaultLoginValue) {
    if (!editing.open) return;
    const { row, mode } = editing;
    if (mode === "create") {
      await createVaultAccess(row.userId, {
        username: value.username ?? "",
        password: value.password ?? "",
        role: value.role ?? "user",
        canExport: !!value.canExport,
      });
      notify.success("Login created", {
        description: `Give ${row.portalUsername} the email and password. They scan the QR code at first sign-in.`,
      });
    } else {
      const patch: VaultAccessPatch = {};
      if (value.username && value.username !== row.vault?.username) patch.username = value.username;
      if (value.role && value.role !== row.vault?.role) patch.role = value.role;
      if (value.password) patch.password = value.password;
      if (Object.keys(patch).length) await updateVaultAccess(row.userId, patch);
      notify.success(mode === "reset" ? "Password reset" : "Login updated", {
        description: mode === "reset" ? `Give ${row.portalUsername} the new password.` : undefined,
      });
    }
    setEditing({ open: false });
    await afterChange(row);
  }

  if (!allowed) {
    return (
      <Page>
        <Notice title="Admins only" body="Only admins manage who can open Credentials." />
      </Page>
    );
  }

  const admins = rows?.filter((r) => r.vault?.role === "admin").length ?? 0;
  const usersCount = rows?.filter((r) => r.vault?.role === "user").length ?? 0;
  const missing = rows?.filter((r) => !r.vault).length ?? 0;

  return (
    <Page>
      <div className="mb-6">
        <h1 className="text-2xl font-semibold text-text-primary tracking-tight">Access</h1>
        <p className="text-sm text-text-tertiary mt-1 max-w-3xl">
          Who can open Credentials. Each person signs in once with their login email and password and scans a QR
          code with an authenticator app; after that they unlock with the app’s 6-digit code, which lasts 1 hour.
        </p>
      </div>

      {error ? (
        <div className="rounded-xl border border-border-subtle bg-bg-surface p-6 flex flex-col items-center text-center gap-3">
          <AlertTriangle size={22} className="text-text-accent" aria-hidden />
          <p className="text-sm text-text-tertiary break-words">{error}</p>
          <button type="button" onClick={() => void load()} className={secondaryButton}>
            <RefreshCw size={14} aria-hidden /> Retry
          </button>
        </div>
      ) : !rows ? (
        <ul className="space-y-2" aria-label="Loading">
          {Array.from({ length: 4 }, (_, i) => (
            <li key={i} className="h-[84px] rounded-xl border border-border-subtle bg-bg-surface animate-pulse" />
          ))}
        </ul>
      ) : (
        <>
          <div className="mb-3 flex flex-wrap gap-2 text-[13px]">
            <Chip>{admins} {admins === 1 ? "admin" : "admins"}</Chip>
            <Chip>{usersCount} {usersCount === 1 ? "user" : "users"}</Chip>
            {missing > 0 && <Chip>{missing} without a login</Chip>}
          </div>
          <ul className="space-y-2">
            {rows.map((row) => (
              <AccessRow
                key={row.userId}
                row={row}
                isSelf={row.userId === user?.id}
                onCreate={() => open(row, "create")}
                onEdit={() => open(row, "edit")}
                onResetPassword={() => open(row, "reset")}
                onResetAuthenticator={() => void resetAuthenticator(row)}
                onUnlock={() => void apply(row, { unlock: true }, "Login unlocked")}
                onToggleExport={() => void toggleExport(row)}
                onToggleDisabled={() => void toggleDisabled(row)}
                onRemove={() => void remove(row)}
              />
            ))}
          </ul>
          <p className="mt-4 text-[13px] text-text-tertiary">
            Someone missing? Everyone here needs a portal account first.{" "}
            {user?.role === "admin" ? (
              <Link href="/employees/new" className="text-text-accent hover:underline">
                Add an employee
              </Link>
            ) : (
              "A portal admin adds them under Employees."
            )}
          </p>
        </>
      )}

      {editing.open && (
        <VaultLoginModal
          open
          mode={editing.mode}
          person={{ username: editing.row.portalUsername, portalRole: editing.row.role }}
          initial={editing.initial}
          onClose={() => setEditing({ open: false })}
          onSubmit={save}
        />
      )}
      {confirmDialog}
    </Page>
  );
}

function AccessRow({
  row,
  isSelf,
  onCreate,
  onEdit,
  onResetPassword,
  onResetAuthenticator,
  onUnlock,
  onToggleExport,
  onToggleDisabled,
  onRemove,
}: {
  row: VaultAccessRow;
  isSelf: boolean;
  onCreate: () => void;
  onEdit: () => void;
  onResetPassword: () => void;
  onResetAuthenticator: () => void;
  onUnlock: () => void;
  onToggleExport: () => void;
  onToggleDisabled: () => void;
  onRemove: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const status = statusOf(row);
  const v = row.vault;

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const pick = (fn: () => void) => () => {
    setMenuOpen(false);
    fn();
  };

  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-xl border border-border-subtle bg-bg-surface px-5 py-4">
      <div className="min-w-0 flex-1 basis-64">
        <p className="flex flex-wrap items-center gap-2 text-base font-semibold text-text-primary">
          <span className="truncate">{row.portalUsername}</span>
          {isSelf && <span className="text-[12px] font-normal text-text-tertiary">(you)</span>}
          {v && (
            <span
              className={clsx(
                "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-semibold uppercase tracking-eyebrow",
                v.role === "admin"
                  ? "text-text-accent bg-[color-mix(in_srgb,var(--text-accent)_12%,transparent)]"
                  : "text-text-secondary bg-bg-elevated",
              )}
            >
              {v.role === "admin" && <ShieldCheck size={11} aria-hidden />}
              {v.role === "admin" ? "Admin" : "User"}
            </span>
          )}
          {v?.canExport && (
            <span className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-text-accent bg-[color-mix(in_srgb,var(--text-accent)_12%,transparent)]">
              <FileLock2 size={11} aria-hidden /> PDF
            </span>
          )}
        </p>
        <p className="mt-1 text-sm text-text-tertiary truncate">
          {v ? (
            <>
              <span className="font-mono text-text-secondary">{v.username}</span>
              {v.lastUnlockAt ? ` · last unlocked ${new Date(v.lastUnlockAt).toLocaleString()}` : " · never unlocked"}
            </>
          ) : (
            `Portal ${row.role} · no Credentials login`
          )}
        </p>
      </div>
      <span className={clsx("shrink-0 rounded-full border px-2.5 py-0.5 text-[12px] font-medium", toneClass[status.tone])}>
        {status.label}
      </span>
      {!v ? (
        <button type="button" onClick={onCreate} className={primaryButton}>
          <UserPlus size={15} aria-hidden /> Create login
        </button>
      ) : (
        <div className="flex items-center gap-2">
          <button type="button" onClick={onResetPassword} className={secondaryButton}>
            <KeyRound size={14} aria-hidden /> Reset password
          </button>
          {v.enrolled && (
            <button type="button" onClick={onResetAuthenticator} className={secondaryButton}>
              <QrCode size={14} aria-hidden /> Reset authenticator
            </button>
          )}
          <div ref={menuRef} className="relative">
            <button
              type="button"
              onClick={() => setMenuOpen((o) => !o)}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-label={`More actions for ${row.portalUsername}`}
              className="p-2 rounded-md text-text-tertiary hover:bg-bg-elevated hover:text-text-primary transition-colors"
            >
              <EllipsisVertical size={18} />
            </button>
            {menuOpen && (
              <div
                role="menu"
                className="absolute right-0 z-20 mt-1 w-60 py-1 rounded-lg border border-border-subtle bg-bg-surface shadow-xl"
              >
                <button role="menuitem" type="button" className={menuItem} onClick={pick(onEdit)}>
                  <Pencil size={15} aria-hidden /> Change email or role
                </button>
                {v.lockedUntil && (
                  <button role="menuitem" type="button" className={menuItem} onClick={pick(onUnlock)}>
                    <LockKeyholeOpen size={15} aria-hidden /> Unlock now
                  </button>
                )}
                <button role="menuitem" type="button" className={menuItem} onClick={pick(onToggleExport)}>
                  <FileLock2 size={15} aria-hidden /> {v.canExport ? "Remove PDF download" : "Allow PDF download"}
                </button>
                <button role="menuitem" type="button" className={menuItem} onClick={pick(onToggleDisabled)}>
                  <Power size={15} aria-hidden /> {v.disabled ? "Enable login" : "Disable login"}
                </button>
                <button
                  role="menuitem"
                  type="button"
                  className={clsx(menuItem, "text-status-offline hover:text-status-offline")}
                  onClick={pick(onRemove)}
                >
                  <Trash2 size={15} aria-hidden /> Remove login
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </li>
  );
}

function Chip({ children }: { children: React.ReactNode }) {
  return <span className="rounded-full border border-border-subtle px-2.5 py-0.5 text-text-secondary">{children}</span>;
}

function Page({ children }: { children: React.ReactNode }) {
  return <div className="max-w-5xl mx-auto px-4 md:px-6 lg:px-8 py-6 md:py-8">{children}</div>;
}

function Notice({ title, body }: { title: string; body: string }) {
  return (
    <div className="rounded-xl border border-border-subtle bg-bg-surface p-8 flex flex-col items-center text-center gap-2">
      <UserCog size={24} className="text-text-tertiary" aria-hidden />
      <p className="text-sm font-semibold text-text-primary">{title}</p>
      <p className="text-[13px] text-text-tertiary">{body}</p>
    </div>
  );
}
