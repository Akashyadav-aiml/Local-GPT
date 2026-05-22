"use client";
import { useEffect, useRef, useState } from "react";
import { MoreVertical } from "lucide-react";
import { useAuth } from "./AuthGate";
import { putJSON } from "@/lib/api";
import type { Chat } from "@/lib/types";

// Admin-only chat header menu. Renders nothing for non-admins or for group
// chats — keeping the JSX guarded here (instead of always rendering and
// hiding internally) means the trigger button disappears entirely, avoiding
// a dead ⋮ button for users who can't act on it.
export default function ChatHeaderMenu({ chat }: { chat: Chat }) {
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  const canRename = user?.role === "admin" && !chat.isGroup;

  useEffect(() => {
    if (!open) return;
    function onDocClick(e: MouseEvent) {
      if (!wrapRef.current) return;
      if (!wrapRef.current.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (!canRename) return null;

  return (
    <div ref={wrapRef} className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        className="min-w-11 min-h-11 inline-flex items-center justify-center rounded-full text-wa-text-muted hover:bg-wa-hover hover:text-wa-text transition-colors"
        title="more"
        aria-label="more chat actions"
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <MoreVertical size={18} />
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 top-full mt-1 min-w-[200px] rounded-md bg-wa-header border border-wa-divider shadow-lg py-1 z-30"
        >
          <button
            role="menuitem"
            onClick={() => {
              setOpen(false);
              setEditing(true);
            }}
            className="block w-full text-left px-4 py-2 text-sm text-wa-text hover:bg-wa-hover transition-colors"
          >
            Edit Contact Name
          </button>
        </div>
      )}
      {editing && (
        <EditContactNameModal
          chat={chat}
          onClose={() => setEditing(false)}
        />
      )}
    </div>
  );
}

function EditContactNameModal({
  chat,
  onClose,
}: {
  chat: Chat;
  onClose: () => void;
}) {
  const [value, setValue] = useState(chat.name || "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  async function submit(nextValue: string | null) {
    setSaving(true);
    setError(null);
    try {
      await putJSON(`/api/wa/company/contacts/${encodeURIComponent(chat.id)}/name`, {
        customName: nextValue,
      });
      onClose();
    } catch (e: any) {
      setError(e?.message || "save failed");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="bg-wa-header rounded-lg shadow-xl w-[420px] max-w-[90vw] p-5"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <h2 className="text-base font-semibold text-wa-text mb-1">
          Edit contact name
        </h2>
        <p className="text-xs text-wa-text-muted mb-4">
          Sets a CRM-only name override for this contact. Doesn't change anything on
          WhatsApp.
        </p>
        <label className="block text-xs text-wa-text-muted mb-1">
          Display name
        </label>
        <input
          ref={inputRef}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          maxLength={200}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !saving) submit(value.trim() || null);
          }}
          placeholder="e.g. Akash (Germany Lead)"
          className="w-full px-3 py-2 rounded-md bg-wa-chat text-wa-text text-sm border border-wa-divider focus:outline-none focus:border-wa-text-muted"
        />
        {error && (
          <div className="mt-2 text-xs text-red-400">{error}</div>
        )}
        <div className="flex items-center justify-between mt-5">
          <button
            type="button"
            onClick={() => submit(null)}
            disabled={saving}
            className="text-xs text-wa-text-muted hover:text-wa-text disabled:opacity-50"
            title="Remove the custom name and fall back to the WhatsApp name"
          >
            Clear custom name
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              className="px-3 py-1.5 text-sm rounded text-wa-text-muted hover:bg-wa-hover hover:text-wa-text disabled:opacity-50 transition-colors"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => submit(value.trim() || null)}
              disabled={saving || value.trim() === (chat.name || "").trim()}
              className="px-3 py-1.5 text-sm rounded bg-wa-out text-wa-text hover:bg-wa-hover disabled:opacity-50 transition-colors"
            >
              {saving ? "Saving…" : "Save"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
