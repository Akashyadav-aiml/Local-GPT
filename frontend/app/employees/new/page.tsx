"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Eye, EyeOff } from "lucide-react";
import { useAuth } from "@/components/AuthGate";
import { postJSON } from "@/lib/api";
import { createRole, listRoles, updateRole } from "@/lib/employees";
import { SelectWithCreate } from "@/components/employees/SelectWithCreate";
import type { Employee, EmployeeRole } from "@/lib/types";

/**
 * Simplified employee creation. Admins enter the four required fields —
 * Full Name, Email, Password, Phone — plus an optional custom Role (from
 * Manage roles; Unassigned by default). Everything else uses system/back-end
 * defaults and is editable later from the employee's profile:
 *
 *   role            → "operator"        (portal access role; sent here; spec default)
 *   employment_status → "active"        (back-end default in createEmployeeWithUser)
 *   department / manager / bio / job_title → empty (back-end defaults to NULL)
 *   joining_date    → current date      (sent here)
 *   created_by      → current admin     (recorded in the audit log by the API)
 *   username (login) → the email        (no separate username to type)
 *
 * The back-end createEmployeeWithUser accepts this payload.
 */
export default function NewEmployeePage() {
  const { user } = useAuth();
  const router = useRouter();
  const [form, setForm] = useState({ name: "", email: "", password: "", phone: "" });
  const [showPw, setShowPw] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Custom Employees-page role; "" = Unassigned.
  const [roleId, setRoleId] = useState<number | "">("");
  const [roles, setRoles] = useState<EmployeeRole[]>([]);

  useEffect(() => {
    listRoles().then(setRoles).catch(() => {});
  }, []);

  if (user && user.role !== "admin") {
    return <div className="max-w-2xl mx-auto px-6 py-8 text-text-accent">Admin only.</div>;
  }

  function set<K extends keyof typeof form>(key: K, value: (typeof form)[K]) {
    setForm((f) => ({ ...f, [key]: value }));
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      const email = form.email.trim();
      const payload = {
        name: form.name.trim(),
        email,
        username: email, // email doubles as the login identifier
        password: form.password,
        phone: form.phone.trim(),
        role: "operator", // default role
        role_id: roleId === "" ? null : roleId,
        joining_date: Date.now(), // current date
      };
      const created = await postJSON<Employee>("/api/employees", payload);
      router.push(`/employees/${created.id}`);
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "create failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="max-w-md mx-auto px-6 py-8">
      <h1 className="text-2xl font-semibold text-text-primary tracking-tight mb-1">
        New Employee
      </h1>
      <p className="text-sm text-text-tertiary mb-6">
        Enter the essentials — you can add department, manager, job title and more
        from their profile afterwards.
      </p>
      <form
        onSubmit={submit}
        className="bg-bg-surface rounded-lg border border-border-subtle p-6 space-y-4"
      >
        <Field label="Full Name *">
          <input
            value={form.name}
            onChange={(e) => set("name", e.target.value)}
            required
            autoComplete="off"
            className="input"
          />
        </Field>

        <Field label="Email *">
          <input
            type="email"
            value={form.email}
            onChange={(e) => set("email", e.target.value)}
            required
            autoComplete="off"
            className="input"
          />
        </Field>

        <Field label="Password *">
          <div className="relative">
            <input
              type={showPw ? "text" : "password"}
              value={form.password}
              onChange={(e) => set("password", e.target.value)}
              minLength={12}
              maxLength={24}
              required
              autoComplete="new-password"
              className="input pr-10"
            />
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

        <Field label="Phone Number *">
          <input
            type="tel"
            value={form.phone}
            onChange={(e) => set("phone", e.target.value)}
            required
            autoComplete="off"
            className="input"
          />
        </Field>

        <Field label="Role">
          <SelectWithCreate
            value={roleId === "" ? null : roleId}
            options={roles}
            emptyLabel="Unassigned"
            newLabel="role"
            onChange={(id) => setRoleId(id ?? "")}
            onCreate={async (name) => {
              const r = await createRole({ name });
              setRoles((cur) => [...cur, r].sort((a, b) => a.name.localeCompare(b.name)));
              return r;
            }}
            onRename={async (id, name) => {
              const r = await updateRole(id, { name });
              setRoles((cur) => cur.map((x) => (x.id === id ? r : x)).sort((a, b) => a.name.localeCompare(b.name)));
              return r;
            }}
          />
        </Field>

        {err && (
          <div className="text-sm text-text-accent bg-[var(--gold-hover)] border border-border-subtle rounded-md px-3 py-2">
            {err}
          </div>
        )}

        <div className="flex justify-end gap-3 pt-2">
          <button
            type="button"
            onClick={() => router.back()}
            className="px-4 py-2 border border-border-subtle rounded-md text-text-secondary hover:bg-bg-elevated hover:text-text-primary transition-colors"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy}
            className="px-4 py-2 bg-text-accent hover:opacity-90 text-bg-base font-medium rounded-md disabled:opacity-60"
          >
            {busy ? "Creating…" : "Create Employee"}
          </button>
        </div>
      </form>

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
