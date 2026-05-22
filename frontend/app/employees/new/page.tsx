"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Eye, EyeOff } from "lucide-react";
import { useAuth } from "@/components/AuthGate";
import { getJSON, postJSON } from "@/lib/api";
import type { Department, Employee } from "@/lib/types";

export default function NewEmployeePage() {
  const { user } = useAuth();
  const router = useRouter();
  const [form, setForm] = useState({
    username: "",
    password: "",
    role: "operator" as "admin" | "operator" | "viewer",
    name: "",
    email: "",
    phone: "",
    job_title: "",
    department_id: "" as number | "",
    manager_id: "" as number | "",
    joining_date: "",
  });
  const [depts, setDepts] = useState<Department[]>([]);
  const [mgrs, setMgrs] = useState<Employee[]>([]);
  const [showPw, setShowPw] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    getJSON<Department[]>("/api/departments").then(setDepts).catch(() => {});
    getJSON<{ items: Employee[] }>("/api/employees?page_size=100").then((r) => setMgrs(r.items)).catch(() => {});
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
      const payload: any = {
        username: form.username.trim(),
        password: form.password,
        role: form.role,
        name: form.name.trim(),
        email: form.email.trim(),
      };
      if (form.phone) payload.phone = form.phone.trim();
      if (form.job_title) payload.job_title = form.job_title.trim();
      if (form.department_id !== "") payload.department_id = Number(form.department_id);
      if (form.manager_id !== "") payload.manager_id = Number(form.manager_id);
      if (form.joining_date) {
        // Strict YYYY-MM-DD with a 4-digit year cap. `type="date"` plus
        // `min`/`max` already bound browser input, but a paste or a
        // browser that didn't enforce `max` could still slip a malformed
        // value through. Belt-and-braces.
        const ymd = String(form.joining_date);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) {
          throw new Error("Joining date must be DD-MM-YYYY (year exactly 4 digits)");
        }
        const ts = new Date(ymd).getTime();
        if (!Number.isFinite(ts)) {
          throw new Error("Joining date is not a valid date");
        }
        const year = Number(ymd.slice(0, 4));
        if (year < 1900 || year > 2099) {
          throw new Error("Joining date year must be between 1900 and 2099");
        }
        payload.joining_date = ts;
      }

      const created = await postJSON<Employee>("/api/employees", payload);
      router.push(`/employees/${created.id}`);
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "create failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="max-w-2xl mx-auto px-6 py-8">
      <h1 className="text-2xl font-semibold text-text-primary tracking-tight mb-6">New employee</h1>
      <form onSubmit={submit} className="bg-bg-surface rounded-lg border border-border-subtle p-6 space-y-4">
        <div className="grid grid-cols-2 gap-4">
          <Field label="Username (login)">
            <input
              value={form.username}
              onChange={(e) => set("username", e.target.value)}
              required
              autoComplete="off"
              className="input"
            />
          </Field>
          <Field label="Initial password">
            <div className="relative">
              <input
                type={showPw ? "text" : "password"}
                value={form.password}
                onChange={(e) => set("password", e.target.value)}
                minLength={12}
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
          <Field label="Role">
            <select value={form.role} onChange={(e) => set("role", e.target.value as any)} className="input">
              <option value="admin">admin</option>
              <option value="operator">operator</option>
              <option value="viewer">viewer</option>
            </select>
          </Field>
          <Field label="Full name">
            <input value={form.name} onChange={(e) => set("name", e.target.value)} required className="input" />
          </Field>
          <Field label="Email">
            <input
              type="email"
              value={form.email}
              onChange={(e) => set("email", e.target.value)}
              required
              className="input"
            />
          </Field>
          <Field label="Phone">
            <input value={form.phone} onChange={(e) => set("phone", e.target.value)} className="input" />
          </Field>
          <Field label="Job title">
            <input value={form.job_title} onChange={(e) => set("job_title", e.target.value)} className="input" />
          </Field>
          <Field label="Department">
            <select
              value={form.department_id}
              onChange={(e) => set("department_id", e.target.value === "" ? "" : Number(e.target.value))}
              className="input"
            >
              <option value="">—</option>
              {depts.filter((d) => !d.archived).map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Manager">
            <select
              value={form.manager_id}
              onChange={(e) => set("manager_id", e.target.value === "" ? "" : Number(e.target.value))}
              className="input"
            >
              <option value="">—</option>
              {mgrs.filter((m) => m.employment_status !== "terminated").map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Joining date">
            <input
              type="date"
              value={form.joining_date}
              onChange={(e) => set("joining_date", e.target.value)}
              // `type="date"` honors `min` / `max` in modern browsers and
              // ALSO bounds keyboard typing (years past 9999 / before 1000
              // can't be entered). Pair with the submit-time regex check
              // below — Firefox and some mobile browsers still let an
              // invalid string through if the user pastes it.
              min="1900-01-01"
              max="2099-12-31"
              pattern="\d{4}-\d{2}-\d{2}"
              className="input"
            />
          </Field>
        </div>

        {err && <div className="text-sm text-text-accent bg-[var(--gold-hover)] border border-border-subtle rounded-md px-3 py-2">{err}</div>}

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
            {busy ? "Creating…" : "Create employee"}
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
      <div className="text-xs font-semibold uppercase tracking-wider text-text-secondary mb-1.5">{label}</div>
      {children}
    </label>
  );
}
