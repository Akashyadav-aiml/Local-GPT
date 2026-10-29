"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft, Eye, EyeOff, Pencil } from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/components/AuthGate";
import { useConfirm } from "@/components/ConfirmDialog";
import { RolePill } from "@/components/employees/RolePill";
import { API, getJSON, patchJSON, postJSON } from "@/lib/api";
import { apiFailure, createRole, listRoles, passwordPolicyError } from "@/lib/employees";
import { SelectWithCreate } from "@/components/employees/SelectWithCreate";
import type { Department, Employee, EmployeePage, EmployeeRole } from "@/lib/types";
import { Skeleton } from "@/components/ui/Skeleton";

// Fields the server can blame in a `{ error, field }` answer, shown inline.
type FormField =
  | "name"
  | "email"
  | "phone"
  | "job_title"
  | "department_id"
  | "manager_id"
  | "role_id"
  | "employment_status"
  | "bio"
  | "password"
  | "confirm";
const FORM_FIELDS: readonly string[] = [
  "name",
  "email",
  "phone",
  "job_title",
  "department_id",
  "manager_id",
  "role_id",
  "employment_status",
  "bio",
  "password",
  "confirm",
];
function isFormField(f: string | null): f is FormField {
  return f !== null && FORM_FIELDS.includes(f);
}

/**
 * Employee Details — a dedicated page (replaces the old right-side drawer).
 *
 * Default view: a centered, read-only details card matching the "New Employee"
 * design language (Full Name, Email, Password [masked], Phone, Role) with an
 * avatar / name / status header. Admins get an "Edit" button (also reachable
 * from the Employees list's Edit action as `?edit=1`) that reveals the full
 * editable form (name/email/phone/job/department/manager/role/status/bio), a
 * separate Reset password section, and Archive.
 *
 * Password: employee passwords are bcrypt-hashed and never returned by the API,
 * so there is nothing to reveal. The eye toggle swaps the masked dots for an
 * honest security note rather than any real value. Reset password sends a new
 * one with the same PATCH (blank = unchanged); the server applies the account
 * password policy, hashes it and signs that login out everywhere.
 */
export default function EmployeeDetailPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  // ?edit=1: opened from the Employees list's Edit action. Open straight in
  // the edit form, and go back to the list after saving.
  const fromListEdit = useSearchParams().get("edit") === "1";
  const { user } = useAuth();
  const [emp, setEmp] = useState<Employee | null>(null);
  const [depts, setDepts] = useState<Department[]>([]);
  const [roles, setRoles] = useState<EmployeeRole[]>([]);
  const [people, setPeople] = useState<Employee[]>([]);
  const [edit, setEdit] = useState(false);
  const [draft, setDraft] = useState<Partial<Employee>>({});
  const [pw, setPw] = useState({ next: "", confirm: "" });
  const [showNewPw, setShowNewPw] = useState(false);
  const [fieldErr, setFieldErr] = useState<Partial<Record<FormField, string>>>({});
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
        role_id: r.role_id,
        employment_status: r.employment_status === "terminated" ? "active" : r.employment_status,
        bio: r.bio,
      });
      setPw({ next: "", confirm: "" });
      setFieldErr({});
    } catch (e: unknown) {
      setErr(apiFailure(e, "load failed").message);
    }
  }

  useEffect(() => {
    load();
    getJSON<Department[]>("/api/departments").then(setDepts).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const isAdminUser = user?.role === "admin";
  // Role and manager pickers: admins only (they're the only ones who edit).
  useEffect(() => {
    if (!isAdminUser) return;
    listRoles().then(setRoles).catch(() => {});
    getJSON<EmployeePage>("/api/employees?page_size=100")
      .then((r) => setPeople(r.items))
      .catch(() => {});
  }, [isAdminUser]);

  useEffect(() => {
    if (fromListEdit && isAdminUser && emp && emp.employment_status !== "terminated") setEdit(true);
  }, [fromListEdit, isAdminUser, emp?.id, emp?.employment_status]);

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
    setErr(null);

    // Client checks first; the server enforces the same rules again.
    const errs: Partial<Record<FormField, string>> = {};
    if (!(draft.name || "").trim()) errs.name = "Enter a name.";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test((draft.email || "").trim())) errs.email = "Enter a valid email.";
    const resetting = pw.next !== "" || pw.confirm !== "";
    if (resetting) {
      const policy = passwordPolicyError(pw.next);
      if (policy) errs.password = policy;
      else if (pw.next !== pw.confirm) errs.confirm = "Passwords don't match.";
    }
    setFieldErr(errs);
    if (Object.keys(errs).length) return;

    setBusy(true);
    try {
      const payload: Record<string, string | number | null> = {
        name: (draft.name || "").trim(),
        email: (draft.email || "").trim(),
        phone: draft.phone ?? null,
        job_title: draft.job_title ?? null,
        department_id: draft.department_id ?? null,
        manager_id: draft.manager_id ?? null,
        role_id: draft.role_id ?? null,
        employment_status: draft.employment_status || "active",
        bio: draft.bio ?? null,
      };
      // Blank = unchanged: the password key is only sent when one was typed.
      if (resetting) payload.password = pw.next;
      const updated = await patchJSON<Employee>(`/api/employees/${emp.id}`, payload);
      setPw({ next: "", confirm: "" });
      toast.success(
        resetting ? `${updated.name} saved · password reset, signed out on every device` : `${updated.name} saved`
      );
      if (fromListEdit) {
        // The list refetches on mount, so the row shows the saved values.
        router.push("/employees");
        return;
      }
      setEmp(updated);
      setEdit(false);
    } catch (e: unknown) {
      const { message, field } = apiFailure(e, "save failed");
      if (isFormField(field)) setFieldErr({ [field]: message });
      else setErr(message);
    } finally {
      setBusy(false);
    }
  }

  function cancelEdit() {
    if (fromListEdit) {
      router.push("/employees");
      return;
    }
    setEdit(false);
    load();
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
            <Field label="Role">
              <div className="w-full rounded-md border border-border-subtle bg-bg-base text-sm py-2 px-3 min-h-[38px] flex items-center">
                <RolePill name={emp.role_name} color={emp.role_color} />
              </div>
            </Field>
          </div>
        </div>
      ) : (
        /* ---- Edit form (admin) ---- */
        <div className="mt-5 bg-bg-surface rounded-lg border border-border-subtle p-6 grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-5">
          <Field label="Full name" error={fieldErr.name}>
            <input
              value={draft.name || ""}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              aria-invalid={!!fieldErr.name}
              className="input"
            />
          </Field>
          <Field label="Email" error={fieldErr.email}>
            <input
              type="email"
              value={draft.email || ""}
              onChange={(e) => setDraft({ ...draft, email: e.target.value })}
              aria-invalid={!!fieldErr.email}
              className="input"
            />
          </Field>
          <Field label="Phone" error={fieldErr.phone}>
            <input value={draft.phone || ""} onChange={(e) => setDraft({ ...draft, phone: e.target.value })} className="input" />
          </Field>
          <Field label="Job title" error={fieldErr.job_title}>
            <input value={draft.job_title || ""} onChange={(e) => setDraft({ ...draft, job_title: e.target.value })} className="input" />
          </Field>
          <Field label="Department" error={fieldErr.department_id}>
            <SelectWithCreate
              value={draft.department_id ?? null}
              options={depts.filter((d) => !d.archived)}
              emptyLabel="—"
              newLabel="department"
              onChange={(department_id) => setDraft({ ...draft, department_id })}
              onCreate={async (name) => {
                const d = await postJSON<Department>("/api/departments", { name });
                setDepts((cur) => [...cur, d].sort((a, b) => a.name.localeCompare(b.name)));
                return d;
              }}
              invalid={!!fieldErr.department_id}
            />
          </Field>
          <Field label="Manager" error={fieldErr.manager_id}>
            <select
              value={draft.manager_id == null ? "" : draft.manager_id}
              onChange={(e) => setDraft({ ...draft, manager_id: e.target.value === "" ? null : Number(e.target.value) })}
              aria-invalid={!!fieldErr.manager_id}
              className="input"
            >
              <option value="">—</option>
              {/* The current manager stays listed even if not on the first page. */}
              {draft.manager_id != null && !people.some((p) => p.id === draft.manager_id) && (
                <option value={draft.manager_id}>{emp.manager_name || `#${draft.manager_id}`}</option>
              )}
              {people
                .filter((p) => p.id !== emp.id)
                .map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
            </select>
          </Field>
          <Field label="Role" error={fieldErr.role_id}>
            <SelectWithCreate
              value={draft.role_id ?? null}
              options={roles}
              emptyLabel="Unassigned"
              newLabel="role"
              onChange={(role_id) => setDraft({ ...draft, role_id })}
              onCreate={async (name) => {
                const r = await createRole({ name });
                setRoles((cur) => [...cur, r].sort((a, b) => a.name.localeCompare(b.name)));
                return r;
              }}
              invalid={!!fieldErr.role_id}
            />
          </Field>
          <Field label="Status" error={fieldErr.employment_status}>
            <select
              value={draft.employment_status || "active"}
              onChange={(e) =>
                setDraft({ ...draft, employment_status: e.target.value === "on_leave" ? "on_leave" : "active" })
              }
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
            {fieldErr.bio && <div className="mt-1 text-xs text-status-offline">{fieldErr.bio}</div>}
          </div>

          {/* ---- Reset password: separate from the profile fields ---- */}
          <div className="md:col-span-2 border-t border-border-subtle pt-5">
            <div className="text-base font-semibold text-text-primary">Reset password</div>
            <p className="text-xs text-text-tertiary mt-1 leading-relaxed">
              Leave blank to keep the current password. A new one needs 12–24 characters with at least 3 of:
              lowercase, uppercase, a number, a symbol. Saving it signs {user?.id === emp.user_id ? "you" : emp.name} out
              on every device.
            </p>
          </div>
          <Field label="New password" error={fieldErr.password}>
            <PasswordInput
              value={pw.next}
              onChange={(v) => {
                setPw({ ...pw, next: v });
                setFieldErr((f) => ({ ...f, password: undefined }));
              }}
              shown={showNewPw}
              onToggle={() => setShowNewPw((v) => !v)}
              invalid={!!fieldErr.password}
            />
          </Field>
          <Field label="Confirm password" error={fieldErr.confirm}>
            <PasswordInput
              value={pw.confirm}
              onChange={(v) => {
                setPw({ ...pw, confirm: v });
                setFieldErr((f) => ({ ...f, confirm: undefined }));
              }}
              shown={showNewPw}
              onToggle={() => setShowNewPw((v) => !v)}
              invalid={!!fieldErr.confirm}
            />
          </Field>

          <div className="md:col-span-2 flex justify-end gap-3 pt-1">
            <button
              onClick={cancelEdit}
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
        :global(.input[aria-invalid="true"]) {
          border-color: var(--status-offline);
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

function PasswordInput({
  value,
  onChange,
  shown,
  onToggle,
  invalid,
}: {
  value: string;
  onChange: (v: string) => void;
  shown: boolean;
  onToggle: () => void;
  invalid: boolean;
}) {
  return (
    <div className="relative">
      <input
        type={shown ? "text" : "password"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        maxLength={24}
        autoComplete="new-password"
        aria-invalid={invalid}
        className="input pr-10"
      />
      <button
        type="button"
        onClick={onToggle}
        className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-text-tertiary hover:text-text-primary transition-colors"
        aria-label={shown ? "hide password" : "show password"}
        tabIndex={-1}
      >
        {shown ? <EyeOff size={16} /> : <Eye size={16} />}
      </button>
    </div>
  );
}

function Field({ label, error, children }: { label: string; error?: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <div className="text-xs font-semibold uppercase tracking-wider text-text-secondary mb-1.5">
        {label}
      </div>
      {children}
      {error && (
        <div role="alert" className="mt-1 text-xs text-status-offline">
          {error}
        </div>
      )}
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
