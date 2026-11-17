"use client";
import { useEffect, useState } from "react";
import { KeyRound, Copy, X, Check, ScanFace } from "lucide-react";
import { useAuth } from "@/components/AuthGate";
import { useConfirm } from "@/components/ConfirmDialog";
import { Skeleton } from "@/components/ui/Skeleton";
import { getJSON, patchJSON, postJSON } from "@/lib/api";
import { faceErrorText, faceUnlockOn, listFaceAdminUsers, resetUserFace, setFaceRequiredForAll } from "@/lib/face";
import { notify } from "@/lib/notify";
import type { AuthUser, Role } from "@/lib/types";

type FaceAdmin = { requiredForAll: boolean; enrolled: Map<number, boolean> };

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
  // Face unlock columns/switch only exist while the backend has it on (not in password-only mode).
  const faceOn = faceUnlockOn(user?.faceLock);
  const [face, setFace] = useState<FaceAdmin | null>(null);
  const [faceBusy, setFaceBusy] = useState(false);

  async function load() {
    setErr(null);
    try {
      const r = await getJSON<AuthUser[]>("/api/users");
      setList(r);
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "load failed");
    }
  }

  async function loadFace() {
    try {
      const r = await listFaceAdminUsers();
      setFace({ requiredForAll: r.requiredForAll, enrolled: new Map(r.users.map((u) => [u.id, u.enrolled])) });
    } catch (e) {
      setErr(faceErrorText(e));
    }
  }

  useEffect(() => {
    load();
  }, []);

  useEffect(() => {
    if (faceOn && user?.role === "admin") void loadFace();
  }, [faceOn, user?.role]);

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

  async function resetFace(u: AuthUser) {
    const ok = await confirm({
      title: `Reset Face unlock for ${u.username}?`,
      body: "They'll need to set up Face unlock again; until then they unlock with their password.",
      confirmLabel: "Reset face",
    });
    if (!ok) return;
    setBusyId(u.id);
    setErr(null);
    try {
      await resetUserFace(u.id);
      notify.success("Face reset");
      await loadFace();
    } catch (e) {
      setErr(faceErrorText(e));
    } finally {
      setBusyId(null);
    }
  }

  async function toggleRequired(next: boolean) {
    if (next) {
      const ok = await confirm({
        title: "Require Face unlock for everyone?",
        body: "Everyone gets the daily face check. People who haven't set up Face unlock are asked to set it up; their password still works.",
        confirmLabel: "Require",
      });
      if (!ok) return;
    }
    setFaceBusy(true);
    setErr(null);
    try {
      const r = await setFaceRequiredForAll(next);
      setFace((f) => (f ? { ...f, requiredForAll: r.requiredForAll } : f));
      notify.success(r.requiredForAll ? "Face unlock required" : "Face unlock optional");
    } catch (e) {
      setErr(faceErrorText(e));
    } finally {
      setFaceBusy(false);
    }
  }

  return (
    <div className="max-w-4xl mx-auto px-6 py-8">
      <h1 className="text-2xl font-semibold text-text-primary tracking-tight mb-6">Portal users</h1>
      {err && <div className="text-sm text-text-accent bg-[var(--gold-hover)] border border-border-subtle rounded-md p-3 mb-4">{err}</div>}

      {faceOn && (
        <div className="bg-bg-surface rounded-lg border border-border-subtle px-5 py-4 mb-4 flex items-start gap-3">
          <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-bg-elevated text-text-accent">
            <ScanFace size={18} />
          </span>
          <div className="flex-1 min-w-0">
            <p className="text-sm font-semibold text-text-primary">Require Face unlock for everyone</p>
            <p className="mt-0.5 text-sm text-text-tertiary">
              Off: only people who set it up get the daily face check. On: everyone does, and anyone not set up is
              asked to set it up. The password always works.
            </p>
          </div>
          {face ? (
            <button
              type="button"
              role="switch"
              aria-checked={face.requiredForAll}
              aria-label="Require Face unlock for everyone"
              disabled={faceBusy}
              onClick={() => toggleRequired(!face.requiredForAll)}
              className={`relative mt-1 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                face.requiredForAll ? "bg-status-online" : "bg-bg-elevated border border-border-subtle"
              }`}
            >
              <span
                className={`inline-block h-4 w-4 transform rounded-full bg-bg-base shadow transition-transform ${
                  face.requiredForAll ? "translate-x-6" : "translate-x-1"
                }`}
              />
            </button>
          ) : (
            <Skeleton className="mt-1 h-6 w-11 rounded-full shrink-0" />
          )}
        </div>
      )}

      <div className="bg-bg-surface rounded-lg border border-border-subtle overflow-x-auto">
        <table className="w-full text-sm min-w-[640px]">
          <thead className="bg-bg-elevated">
            <tr>
              <th className="text-left px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-text-secondary">Username</th>
              <th className="text-left px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-text-secondary">Role</th>
              <th className="text-left px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-text-secondary">Status</th>
              {faceOn && (
                <th className="text-left px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-text-secondary">Face unlock</th>
              )}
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
                {faceOn && (
                  <td className="px-4 py-2.5 text-text-tertiary">
                    {!face ? (
                      <Skeleton className="h-4 w-20" />
                    ) : face.enrolled.get(u.id) ? (
                      <span className="text-text-secondary">Set up</span>
                    ) : (
                      "Not set up"
                    )}
                  </td>
                )}
                <td className="px-4 py-2.5 text-text-tertiary">{u.last_login_at ? new Date(u.last_login_at).toLocaleString() : <span className="text-text-disabled">—</span>}</td>
                <td className="px-4 py-2.5 text-right">
                  <div className="inline-flex gap-2">
                    {faceOn && face?.enrolled.get(u.id) && (
                      <button
                        onClick={() => resetFace(u)}
                        disabled={busyId === u.id}
                        className="text-xs px-2 py-1 border border-border-subtle text-text-secondary rounded-md hover:bg-bg-elevated hover:text-text-primary disabled:opacity-60 transition-colors inline-flex items-center gap-1"
                        title="Reset face"
                      >
                        <ScanFace size={12} /> Reset face
                      </button>
                    )}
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
              <tr><td colSpan={faceOn ? 6 : 5} className="text-center py-8 text-text-tertiary">No users.</td></tr>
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
