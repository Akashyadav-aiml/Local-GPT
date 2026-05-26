"use client";

/**
 * Manage personal + (admin) shared canned replies. The composer picks
 * these up via the /shortcut popover so an agent types `/shipping` and
 * the body auto-fills.
 */

import { useEffect, useState } from "react";
import { Trash2, Plus, Globe, User as UserIcon } from "lucide-react";
import clsx from "clsx";

import { useAuth } from "@/components/AuthGate";
import { getJSON, postJSON } from "@/lib/api";

type CannedReply = {
  id: number;
  shortcut: string;
  body: string;
  shared: boolean;
  userId: number | null;
  usageCount: number;
  createdAt: number;
  updatedAt: number;
};

export default function CannedRepliesPage() {
  const { user } = useAuth();
  const [list, setList] = useState<CannedReply[]>([]);
  const [shortcut, setShortcut] = useState("");
  const [body, setBody] = useState("");
  const [shared, setShared] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function load() {
    try {
      const r = await getJSON<CannedReply[]>("/api/wa/company/canned");
      setList(r);
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "load failed");
    }
  }

  useEffect(() => {
    if (user) load();
  }, [user?.id]);

  if (!user) return null;

  async function create() {
    if (!shortcut.trim() || !body.trim() || busy) return;
    setBusy(true);
    setErr(null);
    try {
      await postJSON("/api/wa/company/canned", {
        shortcut: shortcut.trim(),
        body: body.trim(),
        shared,
      });
      setShortcut("");
      setBody("");
      setShared(false);
      await load();
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "create failed");
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: number) {
    if (!confirm("Delete this canned reply?")) return;
    try {
      await fetch(`/api/wa/company/canned/${id}`, {
        method: "DELETE",
        credentials: "include",
        headers: {
          "X-CSRF-Token":
            (typeof document !== "undefined" &&
              document.cookie
                .split("; ")
                .find((c) => c.startsWith("portal_csrf="))
                ?.slice(12)) ||
            "",
        },
      });
      await load();
    } catch {}
  }

  return (
    <div className="max-w-2xl mx-auto px-6 py-8">
      <div className="mb-6">
        <h1 className="text-2xl font-semibold text-text-primary tracking-tight">
          Canned replies
        </h1>
        <p className="text-sm text-text-tertiary mt-1">
          Type a forward-slash followed by your shortcut in any chat
          composer to insert the body. Shared replies (admin-created) are
          visible to every agent; personal replies are yours alone.
        </p>
      </div>

      <div className="bg-bg-surface border border-border-subtle rounded-lg p-4 mb-5">
        <div className="text-sm font-semibold text-text-primary mb-3">
          Create a canned reply
        </div>
        <div className="grid grid-cols-1 gap-3">
          <div className="flex items-center gap-2">
            <span className="text-text-tertiary text-sm font-mono">/</span>
            <input
              value={shortcut}
              onChange={(e) =>
                setShortcut(e.target.value.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 60))
              }
              placeholder="shortcut (e.g. shipping)"
              className="flex-1 text-[13.5px] rounded-md bg-bg-base border border-border-subtle text-text-primary px-3 py-2 outline-none focus:border-text-accent"
            />
          </div>
          <textarea
            value={body}
            onChange={(e) => setBody(e.target.value.slice(0, 4000))}
            rows={4}
            placeholder="Reply body — what the composer will insert."
            className="text-[13.5px] rounded-md bg-bg-base border border-border-subtle text-text-primary px-3 py-2 outline-none focus:border-text-accent resize-y"
          />
          <div className="flex items-center justify-between gap-2 flex-wrap">
            {user.role === "admin" && (
              <label className="text-[12.5px] text-text-tertiary inline-flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={shared}
                  onChange={(e) => setShared(e.target.checked)}
                  className="accent-text-accent"
                />
                Share with every agent (org template)
              </label>
            )}
            <button
              type="button"
              disabled={busy || !shortcut.trim() || !body.trim()}
              onClick={create}
              className="ml-auto text-sm px-3 py-1.5 rounded-md bg-status-online text-text-primary font-medium hover:opacity-90 disabled:opacity-50 inline-flex items-center gap-1"
            >
              <Plus size={14} /> Add
            </button>
          </div>
          {err && <div className="text-xs text-status-error">{err}</div>}
        </div>
      </div>

      <div className="bg-bg-surface border border-border-subtle rounded-lg divide-y divide-border-subtle">
        {list.length === 0 ? (
          <div className="px-4 py-6 text-center text-text-tertiary text-sm">
            No canned replies yet.
          </div>
        ) : (
          list.map((c) => {
            const mine = c.userId === user.id;
            const canDelete = mine || user.role === "admin";
            return (
              <div key={c.id} className="px-4 py-3">
                <div className="flex items-center gap-2 mb-1">
                  <code className="text-[12px] font-mono bg-bg-elevated px-1.5 py-0.5 rounded text-text-accent">
                    /{c.shortcut}
                  </code>
                  <span
                    className={clsx(
                      "text-[10.5px] inline-flex items-center gap-1 px-1.5 py-0.5 rounded border",
                      c.shared
                        ? "border-text-accent/40 bg-text-accent/10 text-text-accent"
                        : "border-border-subtle bg-bg-elevated text-text-tertiary"
                    )}
                  >
                    {c.shared ? <Globe size={10} /> : <UserIcon size={10} />}
                    {c.shared ? "Shared" : "Personal"}
                  </span>
                  <span className="text-[11px] text-text-tertiary ml-auto">
                    Used {c.usageCount}×
                  </span>
                  {canDelete && (
                    <button
                      type="button"
                      onClick={() => remove(c.id)}
                      className="text-text-tertiary hover:text-status-error"
                      title="Delete"
                    >
                      <Trash2 size={13} />
                    </button>
                  )}
                </div>
                <div className="text-[13px] text-text-primary whitespace-pre-wrap break-words">
                  {c.body}
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
