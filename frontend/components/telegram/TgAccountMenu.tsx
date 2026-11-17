"use client";
// Admin ⋮ menu of the Telegram inbox: Disconnect (keeps the chats) and
// Delete Telegram data (typed confirm, only while not connected).

import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Loader2, MoreVertical, PowerOff, QrCode, Trash2 } from "lucide-react";
import { useConfirm } from "@/components/ConfirmDialog";
import { notify } from "@/lib/notify";
import { deleteTelegramData, disconnectTelegram, tgErrorText, type TgAccount, type TgStatus } from "@/lib/telegram";

export function TgAccountMenu({
  account,
  status,
  onChanged,
  onConnect,
}: {
  account: TgAccount | null;
  status: TgStatus;
  /** Config changed on the server (disconnected, data deleted): reload it. */
  onChanged: () => void;
  /** Open the pairing screen. */
  onConnect: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirm, confirmDialog] = useConfirm();
  const wrapRef = useRef<HTMLDivElement>(null);
  const connected = status === "connected" || status === "connecting";

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  async function disconnect() {
    setOpen(false);
    const ok = await confirm({
      title: "Disconnect Telegram?",
      body: "The portal logs out of the company account. Chats stay saved here; connect again with a new QR scan.",
      confirmLabel: "Disconnect",
    });
    if (!ok) return;
    setBusy(true);
    try {
      await disconnectTelegram();
      notify.success("Telegram disconnected");
      onChanged();
    } catch (e) {
      notify.error(tgErrorText(e, "Couldn't disconnect Telegram."));
    } finally {
      setBusy(false);
    }
  }

  const item =
    "w-full flex items-center gap-3 px-3.5 py-2 text-[13.5px] text-left transition-colors disabled:opacity-40 disabled:cursor-not-allowed";

  return (
    <div ref={wrapRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-label="Telegram account menu"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={busy}
        className="p-2 rounded-full text-wa-text-muted hover:bg-wa-hover hover:text-wa-text disabled:opacity-50"
      >
        {busy ? <Loader2 size={18} className="animate-spin" /> : <MoreVertical size={18} />}
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 top-full mt-1 z-30 w-60 py-1 rounded-lg bg-bg-surface border border-border-subtle shadow-xl"
        >
          {!connected && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onConnect();
              }}
              className={`${item} text-text-primary hover:bg-bg-elevated`}
            >
              <QrCode size={16} />
              Connect again
            </button>
          )}
          {connected && (
            <button
              type="button"
              role="menuitem"
              onClick={disconnect}
              className={`${item} text-red-500 hover:bg-bg-elevated`}
            >
              <PowerOff size={16} />
              Disconnect
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            disabled={connected || !account}
            title={connected ? "Disconnect Telegram first" : undefined}
            onClick={() => {
              setOpen(false);
              setDeleting(true);
            }}
            className={`${item} text-red-500 hover:bg-bg-elevated`}
          >
            <Trash2 size={16} />
            Delete Telegram data
          </button>
        </div>
      )}
      {deleting && account && (
        <DeleteDataDialog
          account={account}
          onClose={() => setDeleting(false)}
          onDeleted={() => {
            setDeleting(false);
            onChanged();
          }}
        />
      )}
      {confirmDialog}
    </div>
  );
}

function DeleteDataDialog({
  account,
  onClose,
  onDeleted,
}: {
  account: TgAccount;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleId = useId();
  const matches = name.trim() === account.name.trim();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      if (!busy) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!matches || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await deleteTelegramData(name.trim());
      const { chats, messages } = r.deleted ?? { chats: 0, messages: 0 };
      notify.success("Telegram data deleted", {
        description: `${chats} chat${chats === 1 ? "" : "s"} and ${messages} message${messages === 1 ? "" : "s"} removed.`,
      });
      onDeleted();
    } catch (err) {
      setError(tgErrorText(err, "Couldn't delete the Telegram data."));
      setBusy(false);
    }
  }

  return createPortal(
    <div
      className="fixed inset-0 z-[60] bg-[var(--scrim)] flex items-center justify-center px-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <form
        onSubmit={submit}
        className="w-full max-w-sm bg-bg-surface border border-border-subtle rounded-lg shadow-xl p-5"
      >
        <h2 id={titleId} className="text-base font-semibold text-text-primary">
          Delete Telegram data?
        </h2>
        <p className="mt-2 text-sm text-text-secondary leading-relaxed">
          Every saved Telegram chat and message of <strong className="text-text-primary">{account.name}</strong> is
          deleted from the portal. This can&apos;t be undone. Type the account name to confirm.
        </p>
        <input
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={account.name}
          aria-label="Account name"
          className="mt-4 w-full h-10 px-3 rounded-md bg-bg-base border border-border-subtle text-sm text-text-primary placeholder:text-text-disabled outline-none focus:border-text-accent"
        />
        {error && <p className="mt-2 text-xs text-status-offline">{error}</p>}
        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="h-9 px-3 rounded-md text-sm font-medium text-text-secondary hover:bg-bg-elevated transition-colors"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!matches || busy}
            className="h-9 px-4 rounded-md text-sm font-semibold bg-status-offline text-white hover:opacity-90 transition-opacity disabled:opacity-40 inline-flex items-center gap-1.5"
          >
            {busy && <Loader2 size={14} className="animate-spin" />}
            Delete data
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
