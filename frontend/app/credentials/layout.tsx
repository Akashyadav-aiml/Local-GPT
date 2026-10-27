"use client";

/**
 * The Credentials section has its own menu: Credentials (pick a project,
 * manage its logins), Projects, and for admins Activity and Access. A rail on
 * wide screens, a segmented switch above the content on narrow ones.
 *
 * Everything except Access sits behind the vault sign-in (VaultGate): an
 * authenticator code (QR setup the first time), valid for an hour.
 * Access stays reachable for portal admins, so they can reset a lost
 * authenticator (their own included) without unlocking.
 */

import Link from "next/link";
import { usePathname } from "next/navigation";
import clsx from "clsx";
import { Activity, FolderKanban, Lock, UserCog } from "lucide-react";
import { useAuth } from "@/components/AuthGate";
import { VaultGate } from "@/components/credentials/VaultGate";
import { VaultProvider, useVault } from "@/components/credentials/VaultProvider";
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
  // Portal admins reach Access without unlocking; a Credentials admin who
  // isn't a portal admin unlocks first.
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
        </div>
        {gated && !unlocked ? <VaultGate /> : children}
      </div>
    </div>
  );
}
