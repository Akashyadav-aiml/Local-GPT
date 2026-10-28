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
        className="hidden lg:flex lg:flex-col w-60 shrink-0 border-r border-border-subtle bg-bg-surface px-3 py-6 sticky top-0 self-start h-[calc(100dvh-3.5rem)]"
      >
        <div className="mb-5 flex items-center gap-3 px-3">
          <span
            aria-hidden
            className="inline-flex h-9 w-9 items-center justify-center rounded-lg bg-text-accent text-bg-base"
          >
            <Lock size={17} strokeWidth={2.2} />
          </span>
          <div className="min-w-0">
            <p className="text-sm font-semibold tracking-tight text-text-primary">Vault</p>
            <p className="text-xs text-text-tertiary">{unlocked ? "Unlocked" : "Locked"}</p>
          </div>
        </div>
        <ul className="space-y-1">
          {sections.map(({ href, label, icon: Icon }) => {
            const active = current === href;
            return (
              <li key={href}>
                <Link
                  href={href}
                  aria-current={active ? "page" : undefined}
                  className={clsx(
                    "relative flex items-center gap-3 h-11 px-3 rounded-lg text-[15px] font-semibold transition-colors duration-200",
                    active
                      ? "bg-bg-elevated text-text-primary"
                      : "text-text-tertiary hover:bg-bg-elevated hover:text-text-primary",
                  )}
                >
                  {active && (
                    <span aria-hidden className="absolute left-0 top-2.5 bottom-2.5 w-[3px] rounded-r-full bg-text-accent" />
                  )}
                  <Icon
                    size={18}
                    strokeWidth={active ? 2.2 : 1.8}
                    className={clsx("shrink-0", active && "text-text-accent")}
                    aria-hidden
                  />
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
                      "flex-1 sm:flex-none inline-flex items-center justify-center gap-2 px-3 sm:px-4 h-10 rounded-lg text-sm font-semibold whitespace-nowrap transition-colors duration-200",
                      active ? "bg-bg-elevated text-text-primary" : "text-text-tertiary hover:text-text-primary",
                    )}
                  >
                    <Icon size={16} className={clsx(active && "text-text-accent")} aria-hidden />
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
