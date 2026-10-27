"use client";

/**
 * Access — who can open Credentials. Every portal admin and operator is here
 * automatically (portal admins as Credentials admins, operators as users), so
 * a new employee needs nothing created. The first time they open Credentials
 * they set up an authenticator app from a QR code, then unlock with its code
 * (every hour). Admins change roles and PDF permission, reset a lost
 * authenticator or disable someone.
 *
 * Portal admins reach this page without unlocking; Credentials admins who
 * aren't portal admins unlock first.
 *
 * Layout: title + actions, a toolbar (search, status and role filters), then
 * one row per person with a context-aware quick action and a
 * keyboard-navigable ⋮ menu.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  EllipsisVertical,
  FileLock2,
  Lock,
  LockKeyholeOpen,
  Pencil,
  Power,
  QrCode,
  RefreshCw,
  Search,
  SearchX,
  ShieldCheck,
  User,
  UserCog,
  UserPlus,
  X,
  type LucideIcon,
} from "lucide-react";
import { useAuth } from "@/components/AuthGate";
import { useConfirm } from "@/components/ConfirmDialog";
import { primaryButton, secondaryButton } from "@/components/credentials/Modal";
import { VaultLoginModal } from "@/components/credentials/VaultLoginModal";
import { useVault } from "@/components/credentials/VaultProvider";
import { EmptyState } from "@/components/ui/EmptyState";
import { notify } from "@/lib/notify";
import {
  listVaultAccess,
  updateVaultAccess,
  type VaultAccessPatch,
  type VaultAccessRow,
  type VaultRole,
} from "@/lib/credentials";

type Editing = { open: false } | { open: true; row: VaultAccessRow };

// ---------- state model ----------

type State = "active" | "pending" | "locked" | "disabled";
type Tone = "ok" | "warn" | "bad";
type StatusFilter = "all" | "active" | "pending" | "attention";
type RoleFilter = "all" | VaultRole;

// Most urgent wins: a disabled login that is also locked shows as disabled.
function stateOf(row: VaultAccessRow): State {
  const v = row.vault;
  if (v.disabled) return "disabled";
  if (v.lockedUntil) return "locked";
  if (!v.enrolled) return "pending";
  return "active";
}

const STATE: Record<State, { label: string; icon: LucideIcon; tone: Tone }> = {
  active: { label: "Active", icon: CheckCircle2, tone: "ok" },
  pending: { label: "Awaiting setup", icon: QrCode, tone: "warn" },
  locked: { label: "Locked", icon: Lock, tone: "bad" },
  disabled: { label: "Disabled", icon: Ban, tone: "bad" },
};

// Locked shows when it lifts; the other states say enough in their label.
function stateLabel(row: VaultAccessRow, state: State): string {
  if (state !== "locked") return STATE[state].label;
  const t = new Date(row.vault.lockedUntil!).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return `Locked until ${t}`;
}

const pillTone: Record<Tone, string> = {
  ok: "text-status-online bg-[color-mix(in_srgb,var(--status-online)_12%,transparent)] border-[color-mix(in_srgb,var(--status-online)_30%,transparent)]",
  warn: "text-text-accent bg-[color-mix(in_srgb,var(--text-accent)_12%,transparent)] border-[color-mix(in_srgb,var(--text-accent)_30%,transparent)]",
  bad: "text-status-offline bg-[color-mix(in_srgb,var(--status-offline)_12%,transparent)] border-[color-mix(in_srgb,var(--status-offline)_30%,transparent)]",
};

const focusRing =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--text-accent)_55%,transparent)]";

// ---------- helpers ----------

function initialsOf(name: string): string {
  const base = name.split("@")[0];
  const parts = base.split(/[\s._-]+/).filter(Boolean);
  const letters = parts.length >= 2 ? parts[0][0] + parts[1][0] : base.slice(0, 2);
  return (letters || "?").toUpperCase();
}

function timeAgo(ts: number, now: number): string {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 7) return `${d} d ago`;
  return new Date(ts).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" });
}

// ---------- page ----------

export default function AccessPage() {
  const { user } = useAuth();
  const { status, refresh: refreshVault } = useVault();
  const allowed = user?.role === "admin" || !!status?.canManageAccess;
  const [rows, setRows] = useState<VaultAccessRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const [editing, setEditing] = useState<Editing>({ open: false });
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [roleFilter, setRoleFilter] = useState<RoleFilter>("all");
  const [confirm, confirmDialog] = useConfirm();

  const load = useCallback(async () => {
    setReloading(true);
    try {
      setRows(await listVaultAccess());
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setReloading(false);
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

  async function resetAuthenticator(row: VaultAccessRow) {
    const ok = await confirm({
      title: `Reset ${row.portalUsername}'s authenticator?`,
      body: "They are signed out of Credentials and scan a new QR code next time they open it. Use this when a phone is lost or replaced.",
      confirmLabel: "Reset",
    });
    if (ok) await apply(row, { resetAuthenticator: true }, "Authenticator reset");
  }

  async function toggleDisabled(row: VaultAccessRow) {
    const disabling = !row.vault.disabled;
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
    const granting = !row.vault.canExport;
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

  async function saveRole(role: VaultRole) {
    if (!editing.open) return;
    const { row } = editing;
    if (role !== row.vault.role) await updateVaultAccess(row.userId, { role });
    notify.success("Role updated");
    setEditing({ open: false });
    await afterChange(row);
  }

  const counts = useMemo(() => {
    const c = { all: 0, active: 0, pending: 0, attention: 0, admin: 0, user: 0 };
    for (const r of rows ?? []) {
      const s = stateOf(r);
      c.all += 1;
      c[r.vault.role] += 1;
      if (s === "active") c.active += 1;
      else if (s === "pending") c.pending += 1;
      else c.attention += 1;
    }
    return c;
  }, [rows]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (rows ?? [])
      .filter((r) => {
        const s = stateOf(r);
        if (statusFilter === "active" && s !== "active") return false;
        if (statusFilter === "pending" && s !== "pending") return false;
        if (statusFilter === "attention" && s !== "locked" && s !== "disabled") return false;
        if (roleFilter !== "all" && r.vault.role !== roleFilter) return false;
        return !q || r.portalUsername.toLowerCase().includes(q);
      })
      // You first, then whoever needs attention, then by name.
      .sort((a, b) => {
        if (a.userId === user?.id) return -1;
        if (b.userId === user?.id) return 1;
        const rank = (r: VaultAccessRow) => ({ locked: 0, disabled: 1, pending: 2, active: 3 })[stateOf(r)];
        return rank(a) - rank(b) || a.portalUsername.localeCompare(b.portalUsername);
      });
  }, [rows, query, statusFilter, roleFilter, user?.id]);

  const filtered = statusFilter !== "all" || roleFilter !== "all" || query.trim() !== "";
  const clearFilters = () => {
    setQuery("");
    setStatusFilter("all");
    setRoleFilter("all");
  };

  if (!allowed) {
    return (
      <Page>
        <EmptyState
          icon={UserCog}
          title="Admins only"
          description="Only admins manage who can open Credentials."
        />
      </Page>
    );
  }

  return (
    <Page>
      <header className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold text-text-primary tracking-tight">Access</h1>
          <p className="mt-1 text-sm text-text-tertiary">
            Every portal admin and operator, their Credentials role and sign-in status.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void load()}
            disabled={reloading}
            aria-label="Refresh"
            title="Refresh"
            className={clsx(secondaryButton, "w-9 px-0", focusRing)}
          >
            <RefreshCw size={15} className={clsx(reloading && "animate-spin motion-reduce:animate-none")} aria-hidden />
          </button>
          {user?.role === "admin" && (
            <Link href="/employees/new" className={clsx(primaryButton, focusRing)}>
              <UserPlus size={15} aria-hidden /> Add employee
            </Link>
          )}
        </div>
      </header>

      {error ? (
        <div className="rounded-2xl border border-border-subtle bg-bg-surface p-8 flex flex-col items-center text-center gap-3">
          <span className="inline-flex h-12 w-12 items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--text-accent)_12%,transparent)]">
            <AlertTriangle size={22} className="text-text-accent" aria-hidden />
          </span>
          <p className="text-sm font-semibold text-text-primary">Couldn’t load who has access</p>
          <p className="text-sm text-text-tertiary break-words max-w-md">{error}</p>
          <button type="button" onClick={() => void load()} className={clsx(secondaryButton, focusRing)}>
            <RefreshCw size={14} aria-hidden /> Retry
          </button>
        </div>
      ) : !rows ? (
        <LoadingState />
      ) : (
        <>
          <div className="mb-3 flex flex-col lg:flex-row lg:items-center gap-3">
            <label className="relative flex-1 min-w-0">
              <span className="sr-only">Search people</span>
              <Search
                size={16}
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-text-tertiary"
                aria-hidden
              />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search people"
                className={clsx(
                  "w-full h-10 rounded-xl border border-border-subtle bg-bg-surface pl-9 pr-9 text-sm text-text-primary placeholder:text-text-disabled outline-none transition-colors",
                  "focus-visible:border-[color-mix(in_srgb,var(--text-accent)_55%,transparent)]",
                )}
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  aria-label="Clear search"
                  className={clsx(
                    "absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded-md text-text-tertiary hover:text-text-primary",
                    focusRing,
                  )}
                >
                  <X size={14} />
                </button>
              )}
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <Segmented<StatusFilter>
                label="Filter by status"
                value={statusFilter}
                onChange={setStatusFilter}
                options={[
                  ["all", "All", counts.all],
                  ["active", "Active", counts.active],
                  ["pending", "Awaiting setup", counts.pending],
                  ["attention", "Needs attention", counts.attention],
                ]}
              />
              <Segmented<RoleFilter>
                label="Filter by Credentials role"
                value={roleFilter}
                onChange={setRoleFilter}
                options={[
                  ["all", "All roles", counts.all],
                  ["admin", "Admins", counts.admin],
                  ["user", "Users", counts.user],
                ]}
              />
            </div>
          </div>

          {visible.length === 0 ? (
            <EmptyState
              icon={SearchX}
              title="Nobody matches"
              description="Try another name, or clear the filters to see everyone."
              action={
                <button type="button" onClick={clearFilters} className={clsx(secondaryButton, focusRing)}>
                  Clear filters
                </button>
              }
            />
          ) : (
            <ul className="space-y-3">
              {visible.map((row) => (
                <AccessCard
                  key={row.userId}
                  row={row}
                  isSelf={row.userId === user?.id}
                  onEdit={() => setEditing({ open: true, row })}
                  onResetAuthenticator={() => void resetAuthenticator(row)}
                  onUnlock={() => void apply(row, { unlock: true }, "Login unlocked")}
                  onToggleExport={() => void toggleExport(row)}
                  onToggleDisabled={() => void toggleDisabled(row)}
                />
              ))}
            </ul>
          )}

          {filtered && visible.length > 0 && (
            <p className="mt-3 text-[13px] text-text-tertiary">
              Showing {visible.length} of {counts.all}
            </p>
          )}
        </>
      )}

      {editing.open && (
        <VaultLoginModal
          open
          person={{ username: editing.row.portalUsername }}
          initialRole={editing.row.vault.role}
          onClose={() => setEditing({ open: false })}
          onSubmit={saveRole}
        />
      )}
      {confirmDialog}
    </Page>
  );
}

// ---------- toolbar ----------

function Segmented<T extends string>({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: T;
  onChange: (v: T) => void;
  options: [T, string, number][];
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="inline-flex max-w-full overflow-x-auto p-1 rounded-xl border border-border-subtle bg-bg-surface"
    >
      {options.map(([v, text, n]) => (
        <button
          key={v}
          type="button"
          aria-pressed={value === v}
          onClick={() => onChange(v)}
          className={clsx(
            "inline-flex items-center gap-1.5 h-8 px-3 rounded-lg text-[13px] font-medium whitespace-nowrap transition-colors",
            focusRing,
            value === v ? "bg-bg-elevated text-text-primary" : "text-text-tertiary hover:text-text-primary",
          )}
        >
          {text}
          <span className="tabular-nums text-[11px] text-text-tertiary">{n}</span>
        </button>
      ))}
    </div>
  );
}

// ---------- rows ----------

const badge = "inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[12px] font-medium whitespace-nowrap";

function AccessCard({
  row,
  isSelf,
  onEdit,
  onResetAuthenticator,
  onUnlock,
  onToggleExport,
  onToggleDisabled,
}: {
  row: VaultAccessRow;
  isSelf: boolean;
  onEdit: () => void;
  onResetAuthenticator: () => void;
  onUnlock: () => void;
  onToggleExport: () => void;
  onToggleDisabled: () => void;
}) {
  const v = row.vault;
  const state = stateOf(row);
  const StateIcon = STATE[state].icon;
  const [now, setNow] = useState(() => Date.now());

  // Keeps "5 min ago" honest while the page stays open.
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(t);
  }, []);

  // One obvious next step per state; everything else is in the menu.
  const quick =
    state === "locked"
      ? { label: "Unlock", icon: LockKeyholeOpen, run: onUnlock }
      : state === "disabled"
        ? { label: "Enable", icon: Power, run: onToggleDisabled }
        : state === "active"
          ? { label: "Reset", icon: QrCode, run: onResetAuthenticator, long: "Reset authenticator" }
          : null;

  return (
    <li className="flex flex-col gap-4 rounded-xl border border-border-subtle bg-bg-surface p-4 sm:flex-row sm:items-center sm:px-5">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <span
          aria-hidden
          className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-bg-elevated text-[13px] font-semibold text-text-secondary"
        >
          {initialsOf(row.portalUsername)}
        </span>
        <div className="min-w-0">
          <p className="flex items-baseline gap-2 min-w-0">
            <span className="truncate text-[15px] font-semibold text-text-primary">{row.portalUsername}</span>
            {isSelf && <span className="shrink-0 text-[12px] text-text-tertiary">(you)</span>}
          </p>
          <p className="mt-0.5 text-[13px] text-text-tertiary">
            Portal {row.role} · Last unlocked{" "}
            {v.lastUnlockAt ? (
              <time dateTime={new Date(v.lastUnlockAt).toISOString()} title={new Date(v.lastUnlockAt).toLocaleString()}>
                {timeAgo(v.lastUnlockAt, now)}
              </time>
            ) : (
              "never"
            )}
          </p>
        </div>
      </div>

      {/* Badges and actions share one line on phones; on wider screens they sit in the card row. */}
      <div className="flex items-center justify-between gap-3 sm:contents">
        <div className="flex flex-wrap items-center gap-2">
          <span className={clsx(badge, "border-border-subtle bg-bg-elevated text-text-secondary")}>
            {v.role === "admin" ? <ShieldCheck size={13} aria-hidden /> : <User size={13} aria-hidden />}
            {v.role === "admin" ? "Admin" : "User"}
          </span>
          <span className={clsx(badge, pillTone[STATE[state].tone])}>
            <StateIcon size={13} aria-hidden />
            {stateLabel(row, state)}
          </span>
          {v.canExport && (
            <span className={clsx(badge, "border-border-subtle bg-bg-elevated text-text-secondary")}>
              <FileLock2 size={13} aria-hidden /> PDF export
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-end gap-1.5 sm:w-[132px]">
          {quick && (
            <button
              type="button"
              onClick={quick.run}
              aria-label={`${quick.long ?? quick.label} for ${row.portalUsername}`}
              title={quick.long ?? quick.label}
              className={clsx(secondaryButton, "h-8 px-2.5 text-[13px]", focusRing)}
            >
              <quick.icon size={14} aria-hidden />
              {quick.label}
            </button>
          )}
          <RowMenu
            row={row}
            onEdit={onEdit}
            onResetAuthenticator={onResetAuthenticator}
            onUnlock={onUnlock}
            onToggleExport={onToggleExport}
            onToggleDisabled={onToggleDisabled}
          />
        </div>
      </div>
    </li>
  );
}

// ---------- ⋮ menu ----------

function RowMenu({
  row,
  onEdit,
  onResetAuthenticator,
  onUnlock,
  onToggleExport,
  onToggleDisabled,
}: {
  row: VaultAccessRow;
  onEdit: () => void;
  onResetAuthenticator: () => void;
  onUnlock: () => void;
  onToggleExport: () => void;
  onToggleDisabled: () => void;
}) {
  const v = row.vault;
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const items = (): HTMLButtonElement[] =>
    Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);

  useEffect(() => {
    if (!open) return;
    items()[0]?.focus();
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  };

  const onMenuKey = (e: React.KeyboardEvent) => {
    const list = items();
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = e.key === "ArrowDown" ? (at + 1) % list.length : (at - 1 + list.length) % list.length;
      list[next]?.focus();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      list[e.key === "Home" ? 0 : list.length - 1]?.focus();
    } else if (e.key === "Escape") {
      e.preventDefault();
      close(true);
    } else if (e.key === "Tab") {
      close(false);
    }
  };

  const pick = (fn: () => void) => () => {
    close(false);
    fn();
  };

  const item = (danger = false) =>
    clsx(
      "w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm text-left transition-colors outline-none",
      danger
        ? "text-status-offline hover:bg-[color-mix(in_srgb,var(--status-offline)_10%,transparent)] focus-visible:bg-[color-mix(in_srgb,var(--status-offline)_10%,transparent)]"
        : "text-text-secondary hover:bg-bg-elevated hover:text-text-primary focus-visible:bg-bg-elevated focus-visible:text-text-primary",
    );

  return (
    <div ref={wrapRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !open) {
            e.preventDefault();
            setOpen(true);
          }
        }}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`More actions for ${row.portalUsername}`}
        className={clsx(
          "h-8 w-8 inline-flex items-center justify-center rounded-lg text-text-tertiary hover:bg-bg-elevated hover:text-text-primary transition-colors",
          open && "bg-bg-elevated text-text-primary",
          focusRing,
        )}
      >
        <EllipsisVertical size={17} />
      </button>
      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label={`Actions for ${row.portalUsername}`}
          onKeyDown={onMenuKey}
          className="absolute right-0 z-30 mt-1.5 w-64 p-1.5 rounded-xl border border-border-subtle bg-bg-surface shadow-2xl"
        >
          <p className="px-3 pt-1.5 pb-1 text-[11px] font-semibold uppercase tracking-eyebrow text-text-tertiary">
            Access
          </p>
          <button role="menuitem" type="button" className={item()} onClick={pick(onEdit)}>
            <Pencil size={15} aria-hidden /> Change role
          </button>
          <button role="menuitem" type="button" className={item()} onClick={pick(onToggleExport)}>
            <FileLock2 size={15} aria-hidden /> {v.canExport ? "Remove PDF download" : "Allow PDF download"}
          </button>
          <div className="my-1.5 h-px bg-[var(--border-subtle)]" aria-hidden />
          <p className="px-3 pt-1 pb-1 text-[11px] font-semibold uppercase tracking-eyebrow text-text-tertiary">
            Security
          </p>
          <button role="menuitem" type="button" className={item()} onClick={pick(onResetAuthenticator)}>
            <QrCode size={15} aria-hidden /> Reset authenticator
          </button>
          {v.lockedUntil && (
            <button role="menuitem" type="button" className={item()} onClick={pick(onUnlock)}>
              <LockKeyholeOpen size={15} aria-hidden /> Unlock now
            </button>
          )}
          <button role="menuitem" type="button" className={item(!v.disabled)} onClick={pick(onToggleDisabled)}>
            <Power size={15} aria-hidden /> {v.disabled ? "Enable login" : "Disable login"}
          </button>
        </div>
      )}
    </div>
  );
}

// ---------- shells ----------

// Static placeholders in the shape of the cards (no shimmer).
function LoadingState() {
  return (
    <ul aria-label="Loading" aria-busy="true" className="space-y-3">
      {Array.from({ length: 3 }, (_, i) => (
        <li key={i} className="flex items-center gap-3 rounded-xl border border-border-subtle bg-bg-surface p-4 sm:px-5">
          <div className="h-10 w-10 rounded-full bg-bg-elevated" />
          <div className="flex-1 space-y-2">
            <div className="h-3.5 w-40 rounded bg-bg-elevated" />
            <div className="h-3 w-56 rounded bg-bg-elevated" />
          </div>
        </li>
      ))}
    </ul>
  );
}

function Page({ children }: { children: React.ReactNode }) {
  return <div className="max-w-6xl mx-auto px-4 md:px-6 lg:px-8 py-6 md:py-8">{children}</div>;
}
