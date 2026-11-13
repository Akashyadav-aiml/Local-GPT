"use client";

/**
 * The Credentials section has its own menu: Credentials (pick a project,
 * manage its logins), Projects, Authenticator (shared 2FA codes), and for
 * admins Activity and Access. A rail on wide screens, a segmented switch
 * above the content on narrow ones.
 *
 * Everything except Access and Authenticator sits behind the vault sign-in
 * (VaultGate): an authenticator code (QR setup the first time), valid for
 * an hour. Access stays reachable for portal admins, so they can reset a
 * lost authenticator (their own included) without unlocking; Authenticator
 * needs only the portal login.
 */

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import clsx from "clsx";
import { Activity, FolderKanban, KeyRound, Lock, PanelLeftClose, PanelLeftOpen, UserCog } from "lucide-react";
import { useAuth } from "@/components/AuthGate";
import { VaultGate } from "@/components/credentials/VaultGate";
import { VaultProvider, useVault } from "@/components/credentials/VaultProvider";
import { canAccessCredentials } from "@/lib/credentials";

// `who`: everyone, Credentials admins (vault role), or whoever may manage logins.
const SECTIONS = [
  { href: "/credentials", label: "Credentials", icon: Lock, who: "all" },
  { href: "/credentials/projects", label: "Projects", icon: FolderKanban, who: "all" },
  { href: "/credentials/authenticator", label: "Authenticator", icon: KeyRound, who: "all" },
  { href: "/credentials/activity", label: "Activity", icon: Activity, who: "vaultAdmin" },
  { href: "/credentials/access", label: "Access", icon: UserCog, who: "access" },
] as const;

const ACCESS = "/credentials/access";
const AUTHENTICATOR = "/credentials/authenticator";
const RAIL_KEY = "credentials-rail-collapsed";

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
  // isn't a portal admin unlocks first. Authenticator never needs the vault.
  const gated = !(portalAdmin && path.startsWith(ACCESS)) && !path.startsWith(AUTHENTICATOR);
  const unlocked = !!status?.unlocked;
  const [collapsed, setCollapsed] = useState(false);

  // Read after mount: the server render has no localStorage.
  useEffect(() => {
    setCollapsed(window.localStorage.getItem(RAIL_KEY) === "1");
  }, []);

  function toggleRail() {
    const next = !collapsed;
    setCollapsed(next);
    window.localStorage.setItem(RAIL_KEY, next ? "1" : "0");
  }

  return (
    <div className="lg:flex min-h-full">
      <nav
        aria-label="Credentials sections"
        className={clsx(
          "hidden lg:flex lg:flex-col shrink-0 border-r border-border-subtle bg-bg-surface py-6 sticky top-0 self-start h-[calc(100dvh-3.5rem)] transition-[width] duration-200",
          collapsed ? "w-[72px] px-2" : "w-60 px-3",
        )}
      >
        <div className={clsx("mb-5 flex items-center gap-3", collapsed ? "justify-center" : "px-3")}>
          {!collapsed && (
            <>
              <span
                aria-hidden
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-text-accent text-bg-base"
              >
                <Lock size={17} strokeWidth={2.2} />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold tracking-tight text-text-primary">Vault</p>
                <p className="text-xs text-text-tertiary">{unlocked ? "Unlocked" : "Locked"}</p>
              </div>
            </>
          )}
          <button
            type="button"
            onClick={toggleRail}
            aria-label={collapsed ? "Expand Credentials menu" : "Collapse Credentials menu"}
            title={collapsed ? "Expand menu" : "Collapse menu"}
            className="shrink-0 rounded-md p-1.5 text-text-tertiary transition-colors hover:bg-bg-elevated hover:text-text-primary"
          >
            {collapsed ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}
          </button>
        </div>
        <ul className="space-y-1">
          {sections.map(({ href, label, icon: Icon }) => {
            const active = current === href;
            return (
              <li key={href}>
                <Link
                  href={href}
                  aria-current={active ? "page" : undefined}
                  aria-label={collapsed ? label : undefined}
                  title={collapsed ? label : undefined}
                  className={clsx(
                    "relative flex items-center gap-3 h-11 rounded-lg text-[15px] font-semibold transition-colors duration-200",
                    collapsed ? "justify-center" : "px-3",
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
                  {!collapsed && label}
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
                      // Phones: icon over label so all the tabs fit without scrolling.
                      "flex-1 sm:flex-none inline-flex flex-col sm:flex-row items-center justify-center gap-1 sm:gap-2 px-1.5 sm:px-4 py-1.5 sm:py-0 sm:h-10 rounded-lg text-[11px] sm:text-sm font-semibold whitespace-nowrap transition-colors duration-200",
                      active ? "bg-bg-elevated text-text-primary" : "text-text-tertiary hover:text-text-primary",
                    )}
                  >
                    <Icon size={16} className={clsx("shrink-0", active && "text-text-accent")} aria-hidden />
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
