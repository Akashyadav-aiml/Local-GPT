"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { ArrowLeft, Eye, EyeOff, Pencil } from "lucide-react";
import { useAuth } from "@/components/AuthGate";
import { useConfirm } from "@/components/ConfirmDialog";
import { API, getJSON, patchJSON, postJSON } from "@/lib/api";
import type { Department, Employee } from "@/lib/types";
import { Skeleton } from "@/components/ui/Skeleton";

/**
 * Employee Details — a dedicated page (replaces the old right-side drawer).
 *
 * Default view: a centered, read-only details card matching the "New Employee"
 * design language (Full Name, Email, Password [masked], Phone) with an optional
 * avatar / name / status header. Admins get an "Edit" button that reveals the
 * full editable form (name/email/phone/job/department/status/bio) + Archive —
 * the existing edit/archive logic is preserved exactly, just gated behind the
 * toggle so viewing is the calm default. No API, schema, auth, or business-rule
 * changes — presentation + navigation only.
 *
 * Password: employee passwords are bcrypt-hashed and never returned by the API,
 * so there is nothing to reveal. The eye toggle swaps the masked dots for an
 * honest security note rather than any real value.
 */
export default function EmployeeDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { user } = useAuth();
  const [emp, setEmp] = useState<Employee | null>(null);
  const [depts, setDepts] = useState<Department[]>([]);
  const [edit, setEdit] = useState(false);
  const [draft, setDraft] = useState<Partial<Employee>>({});
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showPw, setShowPw] = useState(false);
  const [confirm, confirmDialog] = useConfirm();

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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  if (err && !emp)
    return (
      <Wrap>
        <BackLink />
        <div className="mt-4 text-text-accent">{err}</div>
      </Wrap>
    );

  if (!emp)
    return (
      <Wrap>
        <BackLink />
        <div className="mt-6 flex items-center gap-4">
          <Skeleton className="w-16 h-16 rounded-full shrink-0" />
          <div className="space-y-2">
            <Skeleton className="h-6 w-40" />
            <Skeleton className="h-4 w-24" />
          </div>
        </div>
        <div className="mt-6 bg-bg-surface rounded-lg border border-border-subtle p-6 space-y-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="space-y-1.5">
              <Skeleton className="h-3 w-24" />
              <Skeleton className="h-9 w-full" />
            </div>
          ))}
        </div>
      </Wrap>
    );

  const isAdmin = user?.role === "admin";
  const archived = emp.employment_status === "terminated";

  async function save() {
    if (!emp) return;
    setBusy(true);
    setErr(null);
    try {
      const payload: any = {};
      const editable: (keyof Employee)[] = [
        "name",
        "email",
        "phone",
        "job_title",
        "department_id",
        "manager_id",
        "employment_status",
        "bio",
      ];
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
    const ok = await confirm({
      title: `Archive ${emp.name}?`,
      body: "Their portal access is revoked immediately and they are signed out on every device.",
      confirmLabel: "Archive",
    });
    if (!ok) return;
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

  return (
    <Wrap wide={edit}>
      <div className="flex items-center justify-between gap-3">
        <BackLink />
        {isAdmin && !archived && !edit && (
          <div className="flex gap-2">
            <button
              onClick={() => setEdit(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-border-subtle text-text-secondary rounded-md text-sm hover:bg-bg-elevated hover:text-text-primary transition-colors"
            >
              <Pencil size={14} /> Edit
            </button>
            <button
              onClick={archive}
              disabled={busy}
              className="px-3 py-1.5 border border-border-subtle text-text-accent rounded-md text-sm hover:bg-[var(--gold-hover)] disabled:opacity-60 transition-colors"
            >
              Archive
            </button>
          </div>
        )}
      </div>

      {/* Optional top section: avatar + name + status badge */}
      <div className="mt-5 flex items-center gap-4">
        <Avatar userId={emp.user_id} photoUrl={emp.photo_url} name={emp.name} />
        <div className="min-w-0">
          <h1 className="text-xl md:text-2xl font-semibold text-text-primary tracking-tight break-words">
            {emp.name}
          </h1>
          <div className="mt-1.5">
            <StatusBadge status={emp.employment_status} />
          </div>
        </div>
      </div>

      {archived && (
        <div className="mt-4 p-3 rounded-md bg-[var(--gold-hover)] border border-border-subtle text-text-accent text-sm">
          Terminated on {emp.terminated_at ? new Date(emp.terminated_at).toLocaleDateString() : "—"}.
        </div>
      )}
      {err && (
        <div className="mt-4 p-3 rounded-md bg-[var(--gold-hover)] border border-border-subtle text-text-accent text-sm">
          {err}
        </div>
      )}

      {!edit ? (
        /* ---- Read-only details card (New Employee design language) ---- */
        <div className="mt-5 bg-bg-surface rounded-lg border border-border-subtle p-6">
          <div className="text-base font-semibold text-text-primary mb-4">Employee Details</div>
          <div className="space-y-4">
            <Field label="Full Name">
              <ReadOnlyBox value={emp.name} />
            </Field>
            <Field label="Email">
              <ReadOnlyBox value={emp.email} />
            </Field>
            <Field label="Password">
              <div className="relative">
                <div className="w-full rounded-md border border-border-subtle bg-bg-base text-text-primary text-sm py-2 pl-3 pr-10 min-h-[38px] flex items-center">
                  {showPw ? (
                    <span className="text-xs leading-snug text-text-tertiary">
                      {"Hidden — passwords are encrypted and can't be displayed."}
                    </span>
                  ) : (
                    <span className="tracking-widest select-none">••••••••••••</span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => setShowPw((v) => !v)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-text-tertiary hover:text-text-primary transition-colors"
                  aria-label={showPw ? "hide password" : "show password"}
                  tabIndex={-1}
                >
                  {showPw ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
            </Field>
            <Field label="Phone Number">
              <ReadOnlyBox value={emp.phone || "Not assigned"} />
            </Field>
          </div>
        </div>
      ) : (
        /* ---- Edit form (admin) — existing logic preserved ---- */
        <div className="mt-5 bg-bg-surface rounded-lg border border-border-subtle p-6 grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-5">
          <Field label="Full name">
            <input value={draft.name || ""} onChange={(e) => setDraft({ ...draft, name: e.target.value })} className="input" />
          </Field>
          <Field label="Email">
            <input type="email" value={draft.email || ""} onChange={(e) => setDraft({ ...draft, email: e.target.value })} className="input" />
          </Field>
          <Field label="Phone">
            <input value={draft.phone || ""} onChange={(e) => setDraft({ ...draft, phone: e.target.value })} className="input" />
          </Field>
          <Field label="Job title">
            <input value={draft.job_title || ""} onChange={(e) => setDraft({ ...draft, job_title: e.target.value })} className="input" />
          </Field>
          <Field label="Department">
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
          </Field>
          <Field label="Status">
            <select
              value={draft.employment_status || "active"}
              onChange={(e) => setDraft({ ...draft, employment_status: e.target.value as any })}
              className="input"
            >
              <option value="active">active</option>
              <option value="on_leave">on_leave</option>
            </select>
          </Field>
          <div className="md:col-span-2">
            <div className="text-xs font-semibold uppercase tracking-wider text-text-secondary mb-1.5">Bio</div>
            <textarea
              value={draft.bio || ""}
              onChange={(e) => setDraft({ ...draft, bio: e.target.value })}
              rows={4}
              className="input"
            />
          </div>
          <div className="md:col-span-2 flex justify-end gap-3 pt-1">
            <button
              onClick={() => { setEdit(false); load(); }}
              className="px-4 py-2 border border-border-subtle rounded-md text-sm text-text-secondary hover:bg-bg-elevated hover:text-text-primary transition-colors"
            >
              Cancel
            </button>
            <button
              onClick={save}
              disabled={busy}
              className="px-4 py-2 bg-text-accent hover:opacity-90 text-bg-base font-medium rounded-md text-sm disabled:opacity-60"
            >
              {busy ? "Saving…" : "Save"}
            </button>
          </div>
        </div>
      )}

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
      {confirmDialog}
    </Wrap>
  );
}

function BackLink() {
  return (
    <Link
      href="/employees"
      className="inline-flex items-center gap-1.5 text-sm text-text-secondary hover:text-text-primary transition-colors"
    >
      <ArrowLeft size={16} /> Back to Employees
    </Link>
  );
}

function ReadOnlyBox({ value }: { value: string }) {
  return (
    <div className="w-full rounded-md border border-border-subtle bg-bg-base text-text-primary text-sm py-2 px-3 min-h-[38px] flex items-center break-words">
      {value}
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <div className="text-xs font-semibold uppercase tracking-wider text-text-secondary mb-1.5">
        {label}
      </div>
      {children}
    </label>
  );
}

const STATUS_LABEL: Record<string, string> = {
  active: "Active",
  on_leave: "On leave",
  terminated: "Terminated",
};

function StatusBadge({ status }: { status: "active" | "on_leave" | "terminated" }) {
  const cls =
    status === "active"
      ? "bg-[var(--gold-hover)] text-text-accent border-border-subtle"
      : status === "on_leave"
      ? "bg-bg-elevated text-text-secondary border-border-subtle"
      : "bg-bg-surface text-text-disabled border-border-subtle";
  return (
    <span className={`inline-block text-xs font-medium px-2 py-0.5 rounded-full border ${cls}`}>
      {STATUS_LABEL[status] || status}
    </span>
  );
}

function Avatar({ userId, photoUrl, name }: { userId: number; photoUrl: string | null; name: string }) {
  const src = photoUrl ? `${API}/api/employees/${userId}/photo` : null;
  return src ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt={name} className="w-16 h-16 rounded-full object-cover border border-border-subtle shrink-0" />
  ) : (
    <div className="w-16 h-16 rounded-full bg-bg-elevated text-text-secondary flex items-center justify-center font-semibold border border-border-subtle shrink-0">
      {name.split(/\s+/).map((s) => s[0]).slice(0, 2).join("").toUpperCase()}
    </div>
  );
}

function Wrap({ children, wide = false }: { children: React.ReactNode; wide?: boolean }) {
  // Read-only card: centered, 600–700px. Edit form: a touch wider for the
  // two-column grid. Full-width with comfortable padding on mobile.
  return (
    <div className={`${wide ? "max-w-3xl" : "max-w-[680px]"} mx-auto px-4 sm:px-6 py-6 md:py-8`}>
      {children}
    </div>
  );
}
