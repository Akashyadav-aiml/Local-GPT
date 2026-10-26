"use client";
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { notify } from "@/lib/notify";
import { VAULT_LOCKED_EVENT, getVaultStatus, vaultLock, type VaultStatus } from "@/lib/credentials";

type Ctx = {
  status: VaultStatus | null;
  error: string | null;
  refresh: () => Promise<void>;
  lock: () => Promise<void>;
};

const VaultCtx = createContext<Ctx>({
  status: null,
  error: null,
  refresh: async () => {},
  lock: async () => {},
});

export const useVault = () => useContext(VaultCtx);

// setTimeout fires immediately for delays past 2^31-1 ms.
const MAX_TIMER_MS = 2_147_483_647;

/**
 * Vault session state for the Credentials section. Re-checks the server on
 * mount and whenever an API call reports `vault_locked`, and flips back to
 * the sign-in screen the moment the 1-hour session runs out.
 */
export function VaultProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<VaultStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setStatus(await getVaultStatus());
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t check the vault");
    }
  }, []);

  const lock = useCallback(async () => {
    await vaultLock().catch(() => {});
    setStatus((s) => (s ? { ...s, unlocked: false, expiresAt: null } : s));
    void refresh();
  }, [refresh]);

  useEffect(() => {
    void refresh();
    const onLocked = () => void refresh();
    window.addEventListener(VAULT_LOCKED_EVENT, onLocked);
    return () => window.removeEventListener(VAULT_LOCKED_EVENT, onLocked);
  }, [refresh]);

  const expiresAt = status?.unlocked ? status.expiresAt : null;
  useEffect(() => {
    if (!expiresAt) return;
    const t = window.setTimeout(() => {
      setStatus((s) => (s ? { ...s, unlocked: false, expiresAt: null } : s));
      notify.info("Credentials locked", { description: "Your session ended. Sign in again to continue." });
    }, Math.min(MAX_TIMER_MS, Math.max(0, expiresAt - Date.now())));
    return () => window.clearTimeout(t);
  }, [expiresAt]);

  return <VaultCtx.Provider value={{ status, error, refresh, lock }}>{children}</VaultCtx.Provider>;
}

/** "52 min" / "less than a minute", refreshed every 15 s. */
export function useTimeLeft(expiresAt: number | null): string | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!expiresAt) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(t);
  }, [expiresAt]);
  if (!expiresAt) return null;
  const ms = expiresAt - now;
  return ms >= 60_000 ? `${Math.ceil(ms / 60_000)} min` : "less than a minute";
}
