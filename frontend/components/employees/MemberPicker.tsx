"use client";

import { useMemo, useState } from "react";
import clsx from "clsx";
import { Search } from "lucide-react";

import { RolePill } from "@/components/employees/RolePill";
import type { Employee } from "@/lib/types";

/**
 * Tick existing employees to put them in a role. Someone who already has a
 * different role shows it, because ticking them moves them to this one (an
 * employee has a single role).
 */
export function MemberPicker({
  employees,
  roleId,
  selected,
  onChange,
}: {
  /** Current (not terminated) employees. */
  employees: Employee[];
  /** The role being edited; null while creating a new one. */
  roleId: number | null;
  selected: Set<number>;
  onChange: (next: Set<number>) => void;
}) {
  const [q, setQ] = useState("");
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return employees;
    return employees.filter(
      (e) => e.name.toLowerCase().includes(needle) || e.email.toLowerCase().includes(needle)
    );
  }, [employees, q]);

  function toggle(id: number) {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange(next);
  }

  return (
    <div className="rounded-md border border-border-subtle bg-bg-base">
      <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-border-subtle">
        <span className="text-xs font-semibold uppercase tracking-wider text-text-secondary">People</span>
        <span className="text-xs text-text-tertiary tabular-nums">{selected.size} selected</span>
      </div>
      {employees.length > 6 && (
        <div className="flex items-center gap-2 px-3 py-1.5 border-b border-border-subtle">
          <Search size={13} className="text-text-tertiary shrink-0" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search people"
            aria-label="Search people"
            className="flex-1 bg-transparent text-sm text-text-primary outline-none placeholder:text-text-disabled"
          />
        </div>
      )}
      <ul className="max-h-44 overflow-y-auto py-1" role="listbox" aria-multiselectable="true" aria-label="People">
        {employees.length === 0 ? (
          <li className="px-3 py-3 text-sm text-text-tertiary">No employees yet.</li>
        ) : shown.length === 0 ? (
          <li className="px-3 py-3 text-sm text-text-tertiary">Nobody matches.</li>
        ) : (
          shown.map((e) => {
            const checked = selected.has(e.id);
            const otherRole = e.role_id != null && e.role_id !== roleId ? e : null;
            return (
              <li key={e.id} role="option" aria-selected={checked}>
                <label
                  className={clsx(
                    "flex items-center gap-2.5 px-3 py-1.5 cursor-pointer hover:bg-bg-elevated transition-colors",
                    checked && "bg-bg-elevated"
                  )}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggle(e.id)}
                    className="accent-[var(--text-accent)] w-4 h-4 shrink-0 cursor-pointer"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm text-text-primary truncate">{e.name}</span>
                    <span className="block text-xs text-text-tertiary truncate">{e.email}</span>
                  </span>
                  {otherRole && (
                    <span className="shrink-0" title={checked ? `Moves from ${otherRole.role_name}` : `Has ${otherRole.role_name}`}>
                      <RolePill name={otherRole.role_name} color={otherRole.role_color} />
                    </span>
                  )}
                </label>
              </li>
            );
          })
        )}
      </ul>
    </div>
  );
}
