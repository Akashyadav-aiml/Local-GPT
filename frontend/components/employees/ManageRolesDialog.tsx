"use client";

import { useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { Pencil, Plus, Trash2, Users, X } from "lucide-react";
import { toast } from "sonner";

import { useConfirm } from "@/components/ConfirmDialog";
import { MemberPicker } from "@/components/employees/MemberPicker";
import { RolePill, ROLE_SWATCH } from "@/components/employees/RolePill";
import { getJSON } from "@/lib/api";
import { apiFailure, createRole, deleteRole, ROLE_COLORS, setRoleMembers, updateRole } from "@/lib/employees";
import type { Employee, EmployeePage, EmployeeRole, EmployeeRoleColor } from "@/lib/types";

type Draft = { name: string; description: string; color: EmployeeRoleColor | null };
type FieldErrors = Partial<Record<keyof Draft, string>>;

const EMPTY: Draft = { name: "", description: "", color: null };

function isDraftField(f: string | null): f is keyof Draft {
  return f === "name" || f === "description" || f === "color";
}

function errorsOf(e: unknown, fallback: string): { field?: FieldErrors; general?: string } {
  const { message, field } = apiFailure(e, fallback);
  return isDraftField(field) ? { field: { [field]: message } } : { general: message };
}

/**
 * Add, rename and delete the custom employee roles, and choose who is in
 * each one. Opened only from the Employees page header (admins). Deleting a
 * role that people have asks first and then unassigns them; no employee is
 * deleted.
 */
export function ManageRolesDialog({
  roles,
  onClose,
  onChanged,
}: {
  roles: EmployeeRole[];
  onClose: () => void;
  /** Reload roles and the employee list after any change. */
  onChanged: () => Promise<void> | void;
}) {
  const [confirm, confirmDialog] = useConfirm();
  const [add, setAdd] = useState<Draft>(EMPTY);
  const [addErr, setAddErr] = useState<FieldErrors>({});
  const [editId, setEditId] = useState<number | null>(null);
  const [edit, setEdit] = useState<Draft>(EMPTY);
  const [editErr, setEditErr] = useState<FieldErrors>({});
  const [general, setGeneral] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Current employees (active + on leave) for the people pickers. The API
  // caps a page at 100.
  const [people, setPeople] = useState<Employee[]>([]);
  const [addMembers, setAddMembers] = useState<Set<number>>(new Set());
  const [editMembers, setEditMembers] = useState<Set<number>>(new Set());
  // While the delete confirmation is up, Escape belongs to it alone.
  const confirmOpen = useRef(false);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape" && !e.defaultPrevented && !confirmOpen.current) onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function loadPeople() {
    try {
      setPeople((await getJSON<EmployeePage>("/api/employees?page_size=100")).items);
    } catch {
      // The pickers just show what they had.
    }
  }

  useEffect(() => {
    loadPeople();
  }, []);

  async function changed() {
    await Promise.all([onChanged(), loadPeople()]);
  }

  async function submitAdd(e: React.FormEvent) {
    e.preventDefault();
    if (!add.name.trim()) return setAddErr({ name: "Enter a role name." });
    setBusy(true);
    setAddErr({});
    setGeneral(null);
    try {
      const r = await createRole({
        name: add.name.trim(),
        description: add.description.trim() || null,
        color: add.color,
        employee_ids: [...addMembers],
      });
      setAdd(EMPTY);
      setAddMembers(new Set());
      toast.success(
        r.employee_count > 0
          ? `Role "${r.name}" added with ${r.employee_count} ${r.employee_count === 1 ? "person" : "people"}`
          : `Role "${r.name}" added`
      );
      await changed();
    } catch (err) {
      const { field, general: g } = errorsOf(err, "Couldn't add the role.");
      if (field) setAddErr(field);
      else setGeneral(g || null);
    } finally {
      setBusy(false);
    }
  }

  function membersOf(roleId: number) {
    return new Set(people.filter((p) => p.role_id === roleId).map((p) => p.id));
  }

  function startEdit(r: EmployeeRole) {
    setEditId(r.id);
    setEdit({ name: r.name, description: r.description || "", color: r.color });
    setEditMembers(membersOf(r.id));
    setEditErr({});
    setGeneral(null);
  }

  async function saveEdit() {
    if (editId == null) return;
    if (!edit.name.trim()) return setEditErr({ name: "Enter a role name." });
    setBusy(true);
    setEditErr({});
    setGeneral(null);
    try {
      await updateRole(editId, { name: edit.name.trim(), description: edit.description.trim() || null, color: edit.color });
      const before = membersOf(editId);
      const membersChanged =
        before.size !== editMembers.size || [...editMembers].some((id) => !before.has(id));
      if (membersChanged) await setRoleMembers(editId, [...editMembers]);
      setEditId(null);
      toast.success("Role saved");
      await changed();
    } catch (err) {
      const { field, general: g } = errorsOf(err, "Couldn't save the role.");
      if (field) setEditErr(field);
      else setGeneral(g || null);
    } finally {
      setBusy(false);
    }
  }

  async function remove(r: EmployeeRole) {
    const n = r.employee_count;
    confirmOpen.current = true;
    let ok = false;
    try {
      ok = await confirm({
        title: `Delete "${r.name}"?`,
        body:
          n > 0
            ? `${n} ${n === 1 ? "employee has" : "employees have"} this role. They will be set to Unassigned. No employee is deleted.`
            : "No employee has this role.",
        confirmLabel: "Delete role",
      });
    } finally {
      // After this keydown has finished reaching the window listener.
      setTimeout(() => {
        confirmOpen.current = false;
      }, 0);
    }
    if (!ok) return;
    setBusy(true);
    setGeneral(null);
    try {
      const res = await deleteRole(r.id);
      if (editId === r.id) setEditId(null);
      toast.success(
        res.unassigned > 0
          ? `Role deleted · ${res.unassigned} ${res.unassigned === 1 ? "employee" : "employees"} unassigned`
          : "Role deleted"
      );
      await changed();
    } catch (err) {
      setGeneral(apiFailure(err, "Couldn't delete the role.").message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[var(--scrim)]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="manage-roles-title"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg max-h-[85vh] flex flex-col bg-bg-surface border border-border-subtle rounded-xl shadow-2xl"
        onClick={(ev) => ev.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 px-5 pt-5">
          <div>
            <h2 id="manage-roles-title" className="text-lg font-semibold text-text-primary">
              Manage roles
            </h2>
            <p className="text-sm text-text-tertiary mt-1">
              Labels for the Employees list. A role doesn&apos;t change what someone can access.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 -mr-1.5 rounded-md text-text-tertiary hover:text-text-primary hover:bg-bg-elevated transition-colors"
            aria-label="Close"
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto">
        <form onSubmit={submitAdd} className="px-5 pt-4 pb-4 border-b border-border-subtle space-y-2">
          <div className="flex items-start gap-2">
            <div className="flex-1 min-w-0">
              <input
                value={add.name}
                onChange={(e) => {
                  setAdd({ ...add, name: e.target.value.slice(0, 60) });
                  setAddErr({});
                }}
                placeholder="New role, e.g. Team Lead"
                aria-label="Role name"
                aria-invalid={!!addErr.name}
                className={clsx(
                  "w-full text-sm rounded-md bg-bg-base border text-text-primary px-3 py-2 outline-none focus:border-text-accent placeholder:text-text-disabled",
                  addErr.name ? "border-status-offline" : "border-border-subtle"
                )}
              />
              {addErr.name && <div className="mt-1 text-xs text-status-offline">{addErr.name}</div>}
            </div>
            <button
              type="submit"
              disabled={busy || !add.name.trim()}
              className="shrink-0 inline-flex items-center gap-1.5 bg-text-accent hover:opacity-90 text-bg-base font-semibold px-3 py-2 rounded-lg text-sm transition-opacity disabled:opacity-50"
            >
              <Plus size={14} /> Add
            </button>
          </div>
          <input
            value={add.description}
            onChange={(e) => setAdd({ ...add, description: e.target.value.slice(0, 200) })}
            placeholder="Description (optional)"
            aria-label="Role description"
            className="w-full text-sm rounded-md bg-bg-base border border-border-subtle text-text-primary px-3 py-2 outline-none focus:border-text-accent placeholder:text-text-disabled"
          />
          <ColorPicker value={add.color} onChange={(color) => setAdd({ ...add, color })} />
          {addErr.color && <div className="text-xs text-status-offline">{addErr.color}</div>}
          <MemberPicker employees={people} roleId={null} selected={addMembers} onChange={setAddMembers} />
        </form>

        {general && (
          <div className="mx-5 mt-3 text-sm text-text-accent bg-[var(--gold-hover)] border border-border-subtle rounded-md px-3 py-2">
            {general}
          </div>
        )}

        <div className="px-2 py-2">
          {roles.length === 0 ? (
            <div className="px-3 py-6 text-center text-sm text-text-tertiary">No roles yet.</div>
          ) : (
            <ul className="divide-y divide-border-subtle">
              {roles.map((r) =>
                editId === r.id ? (
                  <li key={r.id} className="px-3 py-3 space-y-2">
                    <input
                      autoFocus
                      value={edit.name}
                      onChange={(e) => {
                        setEdit({ ...edit, name: e.target.value.slice(0, 60) });
                        setEditErr({});
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          saveEdit();
                        }
                        if (e.key === "Escape") {
                          e.preventDefault();
                          setEditId(null);
                        }
                      }}
                      aria-label="Role name"
                      aria-invalid={!!editErr.name}
                      className={clsx(
                        "w-full text-sm rounded-md bg-bg-base border text-text-primary px-3 py-2 outline-none focus:border-text-accent",
                        editErr.name ? "border-status-offline" : "border-border-subtle"
                      )}
                    />
                    {editErr.name && <div className="text-xs text-status-offline">{editErr.name}</div>}
                    <input
                      value={edit.description}
                      onChange={(e) => setEdit({ ...edit, description: e.target.value.slice(0, 200) })}
                      placeholder="Description (optional)"
                      aria-label="Role description"
                      className="w-full text-sm rounded-md bg-bg-base border border-border-subtle text-text-primary px-3 py-2 outline-none focus:border-text-accent placeholder:text-text-disabled"
                    />
                    <MemberPicker employees={people} roleId={r.id} selected={editMembers} onChange={setEditMembers} />
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <ColorPicker value={edit.color} onChange={(color) => setEdit({ ...edit, color })} />
                      <div className="flex gap-2">
                        <button
                          type="button"
                          onClick={() => setEditId(null)}
                          className="px-3 py-1.5 rounded-md text-sm border border-border-subtle text-text-secondary hover:bg-bg-elevated hover:text-text-primary transition-colors"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          onClick={saveEdit}
                          disabled={busy}
                          className="px-3 py-1.5 rounded-md text-sm bg-text-accent hover:opacity-90 text-bg-base font-medium disabled:opacity-60"
                        >
                          Save
                        </button>
                      </div>
                    </div>
                  </li>
                ) : (
                  <li key={r.id} className="px-3 py-2.5 flex items-center gap-3">
                    <div className="flex-1 min-w-0">
                      <RolePill name={r.name} color={r.color} />
                      {r.description && (
                        <div className="text-xs text-text-tertiary mt-1 truncate" title={r.description}>
                          {r.description}
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => startEdit(r)}
                      disabled={busy}
                      title="Choose who has this role"
                      aria-label={`People in ${r.name}`}
                      className="shrink-0 inline-flex items-center gap-1 px-1.5 py-1 rounded-md text-xs text-text-tertiary hover:text-text-accent hover:bg-bg-base tabular-nums transition-colors disabled:opacity-40"
                    >
                      <Users size={13} />
                      {r.employee_count} {r.employee_count === 1 ? "person" : "people"}
                    </button>
                    <button
                      type="button"
                      onClick={() => startEdit(r)}
                      disabled={busy}
                      title="Edit name, colour and people"
                      aria-label={`Edit ${r.name}`}
                      className="shrink-0 p-1.5 rounded-md text-text-tertiary hover:text-text-accent hover:bg-bg-base transition-colors disabled:opacity-40"
                    >
                      <Pencil size={14} />
                    </button>
                    <button
                      type="button"
                      onClick={() => remove(r)}
                      disabled={busy}
                      title="Delete"
                      aria-label={`Delete ${r.name}`}
                      className="shrink-0 p-1.5 rounded-md text-text-tertiary hover:text-status-offline hover:bg-bg-base transition-colors disabled:opacity-40"
                    >
                      <Trash2 size={14} />
                    </button>
                  </li>
                )
              )}
            </ul>
          )}
        </div>
        </div>
        {/* Inside the card, whose onClick stops propagation: the confirm
            portals to <body>, but React still bubbles its clicks through
            here, and the scrim's onClick would close this dialog. */}
        {confirmDialog}
      </div>
    </div>
  );
}

function ColorPicker({
  value,
  onChange,
}: {
  value: EmployeeRoleColor | null;
  onChange: (c: EmployeeRoleColor | null) => void;
}) {
  return (
    <div className="flex items-center gap-1.5 flex-wrap" role="radiogroup" aria-label="Badge colour">
      <button
        type="button"
        role="radio"
        aria-checked={value === null}
        onClick={() => onChange(null)}
        className={clsx(
          "h-6 px-2 rounded-full border-2 text-[11px] text-text-tertiary transition",
          value === null ? "border-text-accent" : "border-border-subtle"
        )}
        title="No colour"
      >
        None
      </button>
      {ROLE_COLORS.map((c) => (
        <button
          key={c}
          type="button"
          role="radio"
          aria-checked={value === c}
          onClick={() => onChange(c)}
          className={clsx(
            "w-6 h-6 rounded-full border-2 transition",
            ROLE_SWATCH[c],
            value === c ? "border-text-accent scale-110" : "border-border-subtle"
          )}
          title={c}
          aria-label={c}
        />
      ))}
    </div>
  );
}
