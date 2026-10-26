"use client";

/**
 * The Credentials section has its own menu: Credentials (pick a project,
 * manage its logins), Projects, and for admins Activity and Access. A rail on
 * wide screens, a segmented switch above the content on narrow ones.
 *
 * Everything except Access sits behind the vault sign-in (VaultGate): a
 * separate username + password and an authenticator code, valid for an hour.
 * Access stays reachable so an admin can create the first vault logins.
 */

import Link from "next/link";
import { usePathname } from "next/navigation";
import clsx from "clsx";
import { Activity, FolderKanban, Lock, LockOpen, UserCog } from "lucide-react";
import { useAuth } from "@/components/AuthGate";
import { VaultGate } from "@/components/credentials/VaultGate";
import { VaultProvider, useTimeLeft, useVault } from "@/components/credentials/VaultProvider";
import { canAccessCredentials } from "@/lib/credentials";

// `who`: everyone, Credentials admins (vault role), or whoever may manage logins.
const SECTIONS = [
  { href: "/credentials", label: "Credentials", icon: Lock, who: "all" },
  { href: "/credentials/projects", label: "Projects", icon: FolderKanban, who: "all" },
  { href: "/credentials/activity", label: "Activity", icon: Activity, who: "vaultAdmin" },
  { href: "/credentials/access", label: "Access", icon: UserCog, who: "access" },
] as const;

const ACCESS = "/credentials/access";
const activeTint = "bg-[color-mix(in_srgb,var(--text-accent)_10%,transparent)] text-text-accent";

export default function CredentialsLayout({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  if (!canAccessCredentials(user?.role)) return <>{children}</>;
  return (
    <VaultProvider>
      <Section portalAdmin={user?.role === "admin"}>{children}</Section>
    </VaultProvider>
  );
}

function Section({ portalAdmin, children }: { portalAdmin: boolean; children: React.ReactNode }) {
  const path = usePathname() || "";
  const { status } = useVault();
  const vaultAdmin = status?.role === "admin";
  const canManageAccess = portalAdmin || !!status?.canManageAccess || vaultAdmin;
  const sections = SECTIONS.filter(
    (s) => s.who === "all" || (s.who === "vaultAdmin" ? vaultAdmin : canManageAccess),
  );
  // Longest matching prefix wins; a project's page (/credentials/12) counts as Credentials.
  const current =
    sections
      .filter((s) => s.href !== "/credentials" && path.startsWith(s.href))
      .sort((a, b) => b.href.length - a.href.length)[0]?.href ?? "/credentials";
  // Portal admins reach Access without unlocking, to create the first logins;
  // a Credentials admin who isn't a portal admin unlocks first.
  const gated = !(portalAdmin && path.startsWith(ACCESS));
  const unlocked = !!status?.unlocked;

  return (
    <div className="lg:flex min-h-full">
      <nav
        aria-label="Credentials sections"
        className="hidden lg:flex lg:flex-col w-56 shrink-0 border-r border-border-subtle bg-bg-surface px-3 py-6 sticky top-0 self-start h-[calc(100dvh-3.5rem)]"
      >
        <p className="px-3 mb-3 text-[11px] font-semibold uppercase tracking-eyebrow text-text-tertiary">
          Credentials
        </p>
        <ul className="space-y-1">
          {sections.map(({ href, label, icon: Icon }) => {
            const active = current === href;
            return (
              <li key={href}>
                <Link
                  href={href}
                  aria-current={active ? "page" : undefined}
                  className={clsx(
                    "flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-colors",
                    active ? activeTint : "text-text-secondary hover:bg-bg-elevated hover:text-text-primary",
                  )}
                >
                  <Icon size={18} strokeWidth={active ? 2.2 : 1.8} className="shrink-0" aria-hidden />
                  {label}
                </Link>
              </li>
            );
          })}
        </ul>
        <div className="mt-auto">
          <VaultBadge />
        </div>
      </nav>

      <div className="flex-1 min-w-0">
        <div className="lg:hidden px-4 md:px-6 pt-4 space-y-2">
          <nav aria-label="Credentials sections" className="overflow-x-auto">
            <div className="inline-flex min-w-full sm:min-w-0 p-1 rounded-xl border border-border-subtle bg-bg-surface">
              {sections.map(({ href, label, icon: Icon }) => {
                const active = current === href;
                return (
                  <Link
                    key={href}
                    href={href}
                    aria-current={active ? "page" : undefined}
                    className={clsx(
                      "flex-1 sm:flex-none inline-flex items-center justify-center gap-2 px-3 sm:px-4 h-9 rounded-lg text-sm font-medium whitespace-nowrap transition-colors",
                      active ? activeTint : "text-text-secondary hover:text-text-primary",
                    )}
                  >
                    <Icon size={16} aria-hidden />
                    {label}
                  </Link>
                );
              })}
            </div>
          </nav>
          <VaultBadge compact />
        </div>
        {gated && !unlocked ? <VaultGate canManageAccess={portalAdmin} /> : children}
      </div>
    </div>
  );
}

/** Unlocked state + time left + Lock now. Nothing while locked. */
function VaultBadge({ compact = false }: { compact?: boolean }) {
  const { status, lock } = useVault();
  const left = useTimeLeft(status?.unlocked ? status.expiresAt : null);
  if (!status?.unlocked) return null;
  return (
    <div
      className={clsx(
        "flex items-center gap-2 rounded-lg border border-border-subtle bg-bg-base",
        compact ? "px-3 py-1.5" : "flex-col items-stretch p-3",
      )}
    >
      <p className="flex items-center gap-2 text-[13px] text-text-secondary">
        <LockOpen size={15} className="text-status-online shrink-0" aria-hidden />
        <span>
          Unlocked{left ? <span className="text-text-tertiary"> · locks in {left}</span> : null}
        </span>
      </p>
      <button
        type="button"
        onClick={() => void lock()}
        className={clsx(
          "inline-flex items-center justify-center gap-1.5 rounded-md text-[13px] font-medium text-text-secondary hover:bg-bg-elevated hover:text-text-primary transition-colors",
          compact ? "ml-auto px-2 py-1" : "h-8 border border-border-subtle",
        )}
      >
        <Lock size={13} aria-hidden /> Lock now
      </button>
    </div>
  );
}
