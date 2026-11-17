"use client";
// /telegram: pairing screen (admin) or "ask an admin" (operator) until the
// company account is linked, then the inbox. Follows `tg:status` live.

import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Send } from "lucide-react";
import { useAuth } from "@/components/AuthGate";
import { useSocketEvent } from "@/lib/realtime";
import {
  canUseTelegram,
  getTelegramConfig,
  tgErrorText,
  type TgConfig,
  type TgStatusEvent,
} from "@/lib/telegram";
import { TgAppSetup } from "./TgAppSetup";
import { TgConnect } from "./TgConnect";
import { TgInbox } from "./TgInbox";
import { TelegramSkeleton } from "./TgSkeleton";

export function TelegramPage() {
  const { user } = useAuth();
  const params = useSearchParams();
  const chatParam = params?.get("chat") || null;
  const [config, setConfig] = useState<TgConfig | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Admin opened the pairing screen while saved chats exist (Connect again).
  const [pairing, setPairing] = useState(false);
  // Admin chose to change the portal's app after Telegram refused it.
  const [editingApp, setEditingApp] = useState(false);
  const allowed = canUseTelegram(user?.role);

  const loadConfig = useCallback(() => {
    getTelegramConfig()
      .then((c) => {
        setConfig(c);
        setError(null);
      })
      .catch((e) => setError(tgErrorText(e, "Couldn't load Telegram.")));
  }, []);

  useEffect(() => {
    if (allowed) loadConfig();
  }, [allowed, loadConfig]);

  useSocketEvent<TgStatusEvent>(
    "tg:status",
    (p) => {
      if (!p?.status) return;
      setConfig((c) => (c ? { ...c, status: p.status, account: p.account ?? c.account } : c));
      if (p.status === "connected") setPairing(false);
      // The stored account may have changed too (new login, data deleted).
      loadConfig();
    },
    [loadConfig],
  );

  const me = useMemo(
    () => (user ? { id: user.id, name: user.displayName || user.username } : null),
    [user],
  );

  if (!user) return null;
  if (!allowed) {
    return <Notice title="No access">The Telegram inbox is for admins and operators.</Notice>;
  }
  if (!config) {
    if (error) {
      return (
        <Notice title="Telegram">
          <span>{error}</span>
          <button
            type="button"
            onClick={loadConfig}
            className="mt-3 h-8 px-3 rounded-md text-[13px] font-medium text-text-accent hover:bg-bg-elevated"
          >
            Try again
          </button>
        </Notice>
      );
    }
    return <TelegramSkeleton />;
  }
  if (!config.enabled) {
    return <Notice title="Telegram">Telegram isn&apos;t turned on for this portal.</Notice>;
  }

  const linked = config.status === "connected" || config.account !== null;
  const pairingScreen = config.canAdmin && (pairing || !linked);
  // No QR without the portal's app: admins set it up here once (unless backend/.env holds it).
  if (pairingScreen && (!config.appConfigured || editingApp)) {
    return (
      <TgAppSetup
        currentApiId={config.apiId}
        onSaved={() => {
          setEditingApp(false);
          loadConfig();
        }}
        onCancel={config.appConfigured ? () => setEditingApp(false) : undefined}
      />
    );
  }
  if (pairingScreen) {
    return (
      <TgConnect
        onConnected={() => {
          setPairing(false);
          loadConfig();
        }}
        onBack={config.account ? () => setPairing(false) : undefined}
        onChangeApp={config.appSource === "portal" ? () => setEditingApp(true) : undefined}
      />
    );
  }
  if (!linked) {
    return <Notice title="Telegram">Telegram isn&apos;t connected yet. Ask an admin to connect it.</Notice>;
  }

  return (
    <TgInbox
      account={config.account}
      status={config.status}
      isAdmin={config.canAdmin}
      me={me}
      initialPeerId={chatParam}
      onConfigChanged={loadConfig}
      onConnect={() => setPairing(true)}
    />
  );
}

function Notice({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="h-full w-full flex items-center justify-center bg-wa-panel px-6">
      <div className="max-w-sm flex flex-col items-center text-center">
        <span className="w-12 h-12 rounded-full bg-text-accent/10 text-text-accent inline-flex items-center justify-center mb-4">
          <Send size={22} />
        </span>
        <h2 className="text-[17px] font-medium text-wa-text">{title}</h2>
        <div className="mt-2 text-[13.5px] text-wa-text-muted leading-relaxed flex flex-col items-center">
          {children}
        </div>
      </div>
    </div>
  );
}
