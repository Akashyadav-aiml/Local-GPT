"use client";
import { useEffect, useState } from "react";
import { useAuth } from "@/components/AuthGate";
import { getJSON, patchJSON, postJSON } from "@/lib/api";
import type { Department } from "@/lib/types";
import { Plus, Archive } from "lucide-react";

export default function DepartmentsAdminPage() {
  const { user } = useAuth();
  const [list, setList] = useState<Department[]>([]);
  const [name, setName] = useState("");
  const [renameId, setRenameId] = useState<number | null>(null);
  const [renameVal, setRenameVal] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    setErr(null);
    try {
      const r = await getJSON<Department[]>("/api/departments?include_archived=1");
      setList(r);
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "load failed");
    }
  }

  useEffect(() => {
    load();
  }, []);

  if (user && user.role !== "admin") return <div className="max-w-2xl mx-auto px-6 py-8 text-text-accent">Admin only.</div>;

  async function create(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    setErr(null);
    try {
      await postJSON<Department>("/api/departments", { name: name.trim() });
      setName("");
      await load();
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "create failed");
    } finally {
      setBusy(false);
    }
  }

  async function rename(id: number) {
    if (!renameVal.trim()) return;
    setBusy(true);
    setErr(null);
    try {
      await patchJSON<Department>(`/api/departments/${id}`, { name: renameVal.trim() });
      setRenameId(null);
      setRenameVal("");
      await load();
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "rename failed");
    } finally {
      setBusy(false);
    }
  }

  async function archive(id: number) {
    if (!confirm("Archive this department?")) return;
    setBusy(true);
    setErr(null);
    try {
      await postJSON<Department>(`/api/departments/${id}/archive`, {});
      await load();
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "archive failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="max-w-3xl mx-auto px-6 py-8">
      <h1 className="text-2xl font-semibold text-text-primary tracking-tight mb-6">Departments</h1>

      <form onSubmit={create} className="bg-bg-surface rounded-lg border border-border-subtle p-4 flex gap-2 mb-6">
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="New department name"
          className="flex-1 px-3 py-2 bg-bg-base text-text-primary placeholder:text-text-disabled border border-border-subtle rounded-md focus:outline-none focus:border-text-accent"
        />
        <button
          type="submit"
          disabled={busy || !name.trim()}
          className="inline-flex items-center gap-1 px-4 py-2 bg-text-accent hover:opacity-90 text-bg-base font-medium rounded-md disabled:opacity-60"
        >
          <Plus size={14} /> Add
        </button>
      </form>

      {err && <div className="text-sm text-text-accent bg-[var(--gold-hover)] border border-border-subtle rounded-md p-3 mb-4">{err}</div>}

      <div className="bg-bg-surface rounded-lg border border-border-subtle overflow-x-auto">
        <table className="w-full text-sm min-w-[480px]">
          <thead className="bg-bg-elevated">
            <tr>
              <th className="text-left px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-text-secondary">Name</th>
              <th className="text-left px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-text-secondary">Active employees</th>
              <th className="text-left px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-text-secondary">Status</th>
              <th className="text-right px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-text-secondary">Actions</th>
            </tr>
          </thead>
          <tbody>
            {list.map((d) => (
              <tr key={d.id} className="border-t border-border-subtle">
                <td className="px-4 py-2.5 font-medium text-text-primary">
                  {renameId === d.id ? (
                    <input
                      value={renameVal}
                      onChange={(e) => setRenameVal(e.target.value)}
                      className="px-2 py-1 bg-bg-base text-text-primary border border-border-subtle rounded-md focus:outline-none focus:border-text-accent"
                    />
                  ) : (
                    d.name
                  )}
                </td>
                <td className="px-4 py-2.5 text-text-secondary font-medium tabular-nums">{d.active_employee_count}</td>
                <td className="px-4 py-2.5 text-text-tertiary">{d.archived ? "Archived" : "Active"}</td>
                <td className="px-4 py-2.5 text-right">
                  {renameId === d.id ? (
                    <div className="flex justify-end gap-2">
                      <button onClick={() => setRenameId(null)} className="text-xs px-2 py-1 border border-border-subtle text-text-secondary rounded-md hover:bg-bg-elevated hover:text-text-primary transition-colors">Cancel</button>
                      <button onClick={() => rename(d.id)} disabled={busy} className="text-xs px-2 py-1 bg-text-accent text-bg-base font-medium rounded-md disabled:opacity-60">Save</button>
                    </div>
                  ) : !d.archived ? (
                    <div className="flex justify-end gap-2">
                      <button
                        onClick={() => {
                          setRenameId(d.id);
                          setRenameVal(d.name);
                        }}
                        className="text-xs px-2 py-1 border border-border-subtle text-text-secondary rounded-md hover:bg-bg-elevated hover:text-text-primary transition-colors"
                      >
                        Rename
                      </button>
                      <button
                        onClick={() => archive(d.id)}
                        disabled={busy}
                        className="text-xs px-2 py-1 border border-border-subtle text-text-accent rounded-md hover:bg-[var(--gold-hover)] transition-colors"
                      >
                        <Archive size={12} className="inline mr-1" /> Archive
                      </button>
                    </div>
                  ) : (
                    <span className="text-xs text-text-disabled">—</span>
                  )}
                </td>
              </tr>
            ))}
            {list.length === 0 && (
              <tr>
                <td colSpan={4} className="text-center py-8 text-text-tertiary">No departments yet.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
