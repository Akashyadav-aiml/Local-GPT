"use client";
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { notify } from "@/lib/notify";
import { VAULT_LOCKED_EVENT, getVaultStatus, type VaultStatus } from "@/lib/credentials";

type Ctx = {
  status: VaultStatus | null;
  error: string | null;
  refresh: () => Promise<void>;
};

const VaultCtx = createContext<Ctx>({
  status: null,
  error: null,
  refresh: async () => {},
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

  return <VaultCtx.Provider value={{ status, error, refresh }}>{children}</VaultCtx.Provider>;
}
