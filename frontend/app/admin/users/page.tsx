"use client";
import { useEffect, useState } from "react";
import { KeyRound, Copy, X, Check } from "lucide-react";
import { useAuth } from "@/components/AuthGate";
import { useConfirm } from "@/components/ConfirmDialog";
import { getJSON, patchJSON, postJSON } from "@/lib/api";
import type { AuthUser, Role } from "@/lib/types";

type ResetResult = {
  ok: true;
  tempPassword: string;
  mustChange: boolean;
  username: string;
};

export default function UsersAdminPage() {
  const { user } = useAuth();
  const [list, setList] = useState<AuthUser[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [reset, setReset] = useState<ResetResult | null>(null);
  const [confirm, confirmDialog] = useConfirm();

  async function load() {
    setErr(null);
    try {
      const r = await getJSON<AuthUser[]>("/api/users");
      setList(r);
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "load failed");
    }
  }

  useEffect(() => {
    load();
  }, []);

  if (user && user.role !== "admin") return <div className="max-w-2xl mx-auto px-6 py-8 text-text-accent">Admin only.</div>;

  async function changeRole(u: AuthUser, role: Role) {
    const ok = await confirm({
      title: `Make ${u.username} ${/^[aeiou]/.test(role) ? "an" : "a"} ${role}?`,
      body: "Changing the role signs them out on every device right away; they sign in again to get the new access.",
      confirmLabel: "Change role",
    });
    if (!ok) return;
    const id = u.id;
    setBusyId(id);
    setErr(null);
    try {
      await patchJSON(`/api/users/${id}`, { role });
      await load();
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "update failed");
    } finally {
      setBusyId(null);
    }
  }

  async function disable(u: AuthUser) {
    const ok = await confirm({
      title: `Disable ${u.username}?`,
      body: "They are signed out on every device right away and can't sign in while disabled.",
      confirmLabel: "Disable",
    });
    if (!ok) return;
    const id = u.id;
    setBusyId(id);
    setErr(null);
    try {
      await postJSON(`/api/users/${id}/disable`, {});
      await load();
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "disable failed");
    } finally {
      setBusyId(null);
    }
  }

  async function resetPassword(u: AuthUser) {
    const ok = await confirm({
      title: `Reset password for ${u.username}?`,
      body: "They are signed out on every device right away and must sign in with the new temporary password.",
      confirmLabel: "Reset password",
    });
    if (!ok) return;
    setBusyId(u.id);
    setErr(null);
    try {
      const r = await postJSON<ResetResult>(`/api/users/${u.id}/reset-password`, {});
      setReset(r);
      await load();
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "reset failed");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="max-w-4xl mx-auto px-6 py-8">
      <h1 className="text-2xl font-semibold text-text-primary tracking-tight mb-6">Portal users</h1>
      {err && <div className="text-sm text-text-accent bg-[var(--gold-hover)] border border-border-subtle rounded-md p-3 mb-4">{err}</div>}

      <div className="bg-bg-surface rounded-lg border border-border-subtle overflow-x-auto">
        <table className="w-full text-sm min-w-[640px]">
          <thead className="bg-bg-elevated">
            <tr>
              <th className="text-left px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-text-secondary">Username</th>
              <th className="text-left px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-text-secondary">Role</th>
              <th className="text-left px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-text-secondary">Status</th>
              <th className="text-left px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-text-secondary">Last login</th>
              <th className="text-right px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-text-secondary">Actions</th>
            </tr>
          </thead>
          <tbody>
            {list.map((u) => (
              <tr key={u.id} className="border-t border-border-subtle">
                <td className="px-4 py-2.5 font-medium text-text-primary">{u.username}</td>
                <td className="px-4 py-2.5">
                  <select
                    value={u.role}
                    onChange={(e) => changeRole(u, e.target.value as Role)}
                    disabled={busyId === u.id || !u.enabled}
                    className="px-2 py-1 border border-border-subtle text-text-secondary rounded-md bg-bg-base disabled:text-text-disabled"
                  >
                    <option value="admin">admin</option>
                    <option value="operator">operator</option>
                    <option value="viewer">viewer</option>
                  </select>
                </td>
                <td className="px-4 py-2.5 text-text-tertiary">{u.enabled ? "Enabled" : "Disabled"}</td>
                <td className="px-4 py-2.5 text-text-tertiary">{u.last_login_at ? new Date(u.last_login_at).toLocaleString() : <span className="text-text-disabled">—</span>}</td>
                <td className="px-4 py-2.5 text-right">
                  <div className="inline-flex gap-2">
                    {u.enabled && (
                      <button
                        onClick={() => resetPassword(u)}
                        disabled={busyId === u.id}
                        className="text-xs px-2 py-1 border border-border-subtle text-text-secondary rounded-md hover:bg-bg-elevated hover:text-text-primary disabled:opacity-60 transition-colors inline-flex items-center gap-1"
                        title="Reset password"
                      >
                        <KeyRound size={12} /> Reset pw
                      </button>
                    )}
                    {u.enabled && (
                      <button
                        onClick={() => disable(u)}
                        disabled={busyId === u.id}
                        className="text-xs px-2 py-1 border border-border-subtle text-text-accent rounded-md hover:bg-[var(--gold-hover)] disabled:opacity-60 transition-colors"
                      >
                        Disable
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
            {list.length === 0 && (
              <tr><td colSpan={5} className="text-center py-8 text-text-tertiary">No users.</td></tr>
            )}
          </tbody>
        </table>
      </div>

      {reset && <ResetModal result={reset} onClose={() => setReset(null)} />}
      {confirmDialog}
    </div>
  );
}

function ResetModal({ result, onClose }: { result: ResetResult; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(result.tempPassword);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {}
  }
  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center px-4">
      <button
        aria-label="close"
        className="absolute inset-0 bg-[var(--scrim)]"
        onClick={onClose}
      />
      <div className="relative max-w-md w-full bg-bg-surface border border-border-subtle rounded-lg p-6">
        <button
          onClick={onClose}
          className="absolute top-3 right-3 p-1 rounded text-text-secondary hover:bg-bg-elevated hover:text-text-primary transition-colors"
          aria-label="close"
        >
          <X size={18} />
        </button>
        <h2 className="text-lg font-semibold text-text-primary mb-1">Password reset</h2>
        <p className="text-sm text-text-tertiary mb-4">
          Temporary password for <span className="text-text-primary font-medium">{result.username}</span>. Copy it now — it will not be shown again. The user must change it on next login.
        </p>
        <div className="flex items-center gap-2 bg-bg-base border border-border-subtle rounded-md px-3 py-2">
          <code className="flex-1 text-text-primary font-mono text-sm break-all select-all">
            {result.tempPassword}
          </code>
          <button
            onClick={copy}
            className="shrink-0 p-1.5 rounded text-text-secondary hover:bg-bg-elevated hover:text-text-primary transition-colors"
            aria-label="copy password"
            title="Copy"
          >
            {copied ? <Check size={16} className="text-status-online" /> : <Copy size={16} />}
          </button>
        </div>
        <div className="mt-4 text-xs text-text-tertiary">
          Sessions revoked. Failed-login counters cleared. Hand this off via a secure channel.
        </div>
        <div className="mt-5 flex justify-end">
          <button
            onClick={onClose}
            className="px-4 py-2 bg-text-accent hover:opacity-90 text-bg-base font-medium rounded-md"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
