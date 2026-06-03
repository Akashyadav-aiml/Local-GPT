"use client";
import { useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { useAuth } from "@/components/AuthGate";
import { API, getJSON, patchJSON, postJSON } from "@/lib/api";
import type { Department, Employee } from "@/lib/types";
import { Skeleton } from "@/components/ui/Skeleton";

export default function EmployeeDetailPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const { user } = useAuth();
  const [emp, setEmp] = useState<Employee | null>(null);
  const [depts, setDepts] = useState<Department[]>([]);
  const [edit, setEdit] = useState(false);
  const [draft, setDraft] = useState<Partial<Employee>>({});
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    setErr(null);
    try {
      const r = await getJSON<Employee>(`/api/employees/${id}`);
      setEmp(r);
      setDraft({
        name: r.name,
        email: r.email,
        phone: r.phone,
        job_title: r.job_title,
        department_id: r.department_id,
        manager_id: r.manager_id,
        employment_status: r.employment_status === "terminated" ? "active" : r.employment_status,
        bio: r.bio,
      });
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "load failed");
    }
  }

  useEffect(() => {
    load();
    getJSON<Department[]>("/api/departments").then(setDepts).catch(() => {});
  }, [id]);

  if (err && !emp) return <Wrap><div className="text-text-accent">{err}</div></Wrap>;
  if (!emp)
    return (
      <Wrap>
        {/* Skeleton mirrors the loaded layout: avatar + identity header, then
            the two-column field grid. */}
        <div className="flex items-center gap-4 mb-6">
          <Skeleton className="w-16 h-16 rounded-full shrink-0" />
          <div className="space-y-2">
            <Skeleton className="h-6 w-40" />
            <Skeleton className="h-4 w-56" />
            <Skeleton className="h-3 w-44" />
          </div>
        </div>
        <div className="bg-bg-surface rounded-lg border border-border-subtle p-6 grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-5">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="space-y-1.5">
              <Skeleton className="h-3 w-20" />
              <Skeleton className="h-4 w-32" />
            </div>
          ))}
          <div className="md:col-span-2 space-y-1.5">
            <Skeleton className="h-3 w-16" />
            <Skeleton className="h-16 w-full" />
          </div>
        </div>
      </Wrap>
    );

  const isAdmin = user?.role === "admin";

  async function save() {
    if (!emp) return;
    setBusy(true);
    setErr(null);
    try {
      const payload: any = {};
      const editable: (keyof Employee)[] = ["name", "email", "phone", "job_title", "department_id", "manager_id", "employment_status", "bio"];
      for (const k of editable) {
        const v = (draft as any)[k];
        if (v === undefined) continue;
        if (v === "" && (k === "department_id" || k === "manager_id")) (payload as any)[k] = null;
        else (payload as any)[k] = v;
      }
      const updated = await patchJSON<Employee>(`/api/employees/${emp.id}`, payload);
      setEmp(updated);
      setEdit(false);
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "save failed");
    } finally {
      setBusy(false);
    }
  }

  async function archive() {
    if (!emp) return;
    if (!confirm(`Archive ${emp.name}? Their portal access is revoked immediately.`)) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await postJSON<Employee>(`/api/employees/${emp.id}/archive`, {});
      setEmp(r);
      setEdit(false);
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "archive failed");
    } finally {
      setBusy(false);
    }
  }

  const archived = emp.employment_status === "terminated";

  return (
    <Wrap>
      <div className="flex items-start justify-between gap-4 mb-6">
        <div className="flex items-center gap-4">
          <Avatar userId={emp.user_id} photoUrl={emp.photo_url} name={emp.name} />
          <div>
            <h1 className="text-2xl font-semibold text-text-primary tracking-tight">{emp.name}</h1>
            <div className="text-sm text-text-secondary mt-1">{emp.job_title || "—"} · {emp.department_name || "no department"}</div>
            <div className="text-xs text-text-tertiary mt-1">@{emp.username} · {emp.role} · {emp.employment_status}</div>
          </div>
        </div>
        {isAdmin && !archived && (
          <div className="flex gap-2">
            {!edit ? (
              <>
                <button onClick={() => setEdit(true)} className="px-3 py-1.5 border border-border-subtle text-text-secondary rounded-md text-sm hover:bg-bg-elevated hover:text-text-primary transition-colors">Edit</button>
                <button onClick={archive} disabled={busy} className="px-3 py-1.5 border border-border-subtle text-text-accent rounded-md text-sm hover:bg-[var(--gold-hover)] disabled:opacity-60 transition-colors">Archive</button>
              </>
            ) : (
              <>
                <button onClick={() => { setEdit(false); load(); }} className="px-3 py-1.5 border border-border-subtle text-text-secondary rounded-md text-sm hover:bg-bg-elevated hover:text-text-primary transition-colors">Cancel</button>
                <button onClick={save} disabled={busy} className="px-3 py-1.5 bg-text-accent hover:opacity-90 text-bg-base font-medium rounded-md text-sm disabled:opacity-60">{busy ? "Saving…" : "Save"}</button>
              </>
            )}
          </div>
        )}
      </div>

      {archived && (
        <div className="mb-4 p-3 rounded-md bg-[var(--gold-hover)] border border-border-subtle text-text-accent text-sm">
          Terminated on {emp.terminated_at ? new Date(emp.terminated_at).toLocaleDateString() : "—"}.
        </div>
      )}
      {err && <div className="mb-4 p-3 rounded-md bg-[var(--gold-hover)] border border-border-subtle text-text-accent text-sm">{err}</div>}

      <div className="bg-bg-surface rounded-lg border border-border-subtle p-6 grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-5">
        <ReadOrEdit
          label="Full name"
          editing={edit}
          value={emp.name}
          input={
            <input value={draft.name || ""} onChange={(e) => setDraft({ ...draft, name: e.target.value })} className="input" />
          }
        />
        <ReadOrEdit
          label="Email"
          editing={edit}
          value={emp.email}
          input={
            <input type="email" value={draft.email || ""} onChange={(e) => setDraft({ ...draft, email: e.target.value })} className="input" />
          }
        />
        <ReadOrEdit
          label="Phone"
          editing={edit}
          value={emp.phone || "Not Assigned"}
          input={
            <input value={draft.phone || ""} onChange={(e) => setDraft({ ...draft, phone: e.target.value })} className="input" />
          }
        />
        <ReadOrEdit
          label="Job title"
          editing={edit}
          value={emp.job_title || "Not Assigned"}
          input={
            <input value={draft.job_title || ""} onChange={(e) => setDraft({ ...draft, job_title: e.target.value })} className="input" />
          }
        />
        <ReadOrEdit
          label="Department"
          editing={edit}
          value={emp.department_name || "Not Assigned"}
          input={
            <select
              value={draft.department_id == null ? "" : draft.department_id}
              onChange={(e) => setDraft({ ...draft, department_id: e.target.value === "" ? null : Number(e.target.value) })}
              className="input"
            >
              <option value="">—</option>
              {depts.filter((d) => !d.archived).map((d) => (
                <option key={d.id} value={d.id}>{d.name}</option>
              ))}
            </select>
          }
        />
        <ReadOrEdit
          label="Status"
          editing={edit}
          value={emp.employment_status}
          input={
            <select
              value={draft.employment_status || "active"}
              onChange={(e) => setDraft({ ...draft, employment_status: e.target.value as any })}
              className="input"
            >
              <option value="active">active</option>
              <option value="on_leave">on_leave</option>
            </select>
          }
        />
        <ReadOrEdit
          label="Joining date"
          editing={false}
          value={emp.joining_date ? new Date(emp.joining_date).toLocaleDateString() : "Not Assigned"}
          input={null}
        />
        <ReadOrEdit
          label="Manager"
          editing={false}
          value={emp.manager_name || "Not Assigned"}
          input={null}
        />
        <div className="md:col-span-2">
          <div className="text-xs font-semibold uppercase tracking-wider text-text-secondary mb-1.5">Bio</div>
          {!edit ? (
            <div className="text-sm text-text-secondary whitespace-pre-wrap">{emp.bio || <span className="text-text-disabled">Not Assigned</span>}</div>
          ) : (
            <textarea
              value={draft.bio || ""}
              onChange={(e) => setDraft({ ...draft, bio: e.target.value })}
              rows={4}
              className="input"
            />
          )}
        </div>
      </div>

      <style jsx>{`
        :global(.input) {
          width: 100%;
          padding: 0.5rem 0.75rem;
          border-radius: 6px;
          border: 1px solid var(--border-subtle);
          background: var(--bg-base);
          color: var(--text-primary);
          outline: none;
        }
        :global(.input::placeholder) {
          color: var(--text-disabled);
        }
        :global(.input:focus) {
          border-color: var(--text-accent);
          box-shadow: var(--focus-ring);
        }
      `}</style>
    </Wrap>
  );
}

function ReadOrEdit({ label, editing, value, input }: { label: string; editing: boolean; value: string; input: React.ReactNode }) {
  return (
    <div>
      <div className="text-xs font-semibold uppercase tracking-wider text-text-secondary mb-1.5">{label}</div>
      {editing && input ? input : <div className="text-sm text-text-secondary font-medium">{value}</div>}
    </div>
  );
}

function Avatar({ userId, photoUrl, name }: { userId: number; photoUrl: string | null; name: string }) {
  const src = photoUrl ? `${API}/api/employees/${userId}/photo` : null;
  return src ? (
    <img src={src} alt={name} className="w-16 h-16 rounded-full object-cover border border-border-subtle" />
  ) : (
    <div className="w-16 h-16 rounded-full bg-bg-elevated text-text-secondary flex items-center justify-center font-semibold border border-border-subtle">
      {name.split(/\s+/).map((s) => s[0]).slice(0, 2).join("").toUpperCase()}
    </div>
  );
}

function Wrap({ children }: { children: React.ReactNode }) {
  return <div className="max-w-4xl mx-auto px-6 py-8">{children}</div>;
}
