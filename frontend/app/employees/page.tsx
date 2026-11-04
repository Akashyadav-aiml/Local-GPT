"use client";
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { useRouter } from "next/navigation";
import { useAuth } from "@/components/AuthGate";
import { deleteJSON, getJSON, postJSON } from "@/lib/api";
import type { Employee, EmployeePage, EmployeeRole } from "@/lib/types";
import { Search, Plus, MessageSquare, UserX, Trash2, Pencil, Tags, Ticket } from "lucide-react";
import { listRoles } from "@/lib/employees";
import { RolePill } from "@/components/employees/RolePill";
import { ManageRolesDialog } from "@/components/employees/ManageRolesDialog";
import {
  listPresence,
  PresenceRow,
  PresenceStatus,
  PresenceBroadcast,
} from "@/lib/presence";
import { getSocket } from "@/lib/socket";
import {
  employeeTicketsHref,
  getEmployeeTicketCounts,
  getTicketingConfig,
  type EmployeeTicketCounts,
} from "@/lib/ticketing";
import { TONE, dayStartOf } from "@/components/tickets/TicketBits";
import { TicketDateRange, dayKey, rangeFor, type CustomDays, type RangePreset } from "@/components/tickets/TicketDateRange";
import { SkeletonRow } from "@/components/ui/Skeleton";
import { EmptyState } from "@/components/ui/EmptyState";

const STATUS_LABEL: Record<string, string> = {
  active: "Active",
  on_leave: "On leave",
  terminated: "Terminated",
};

// "away" is written by the idle tracker (backend/src/presence/idle.js): the
// toggle is on but nobody touched the portal for PRESENCE_IDLE_MS (60 min).
// Toggle off or no open tab is "offline".
const PRESENCE_LABEL: Record<PresenceStatus, string> = {
  online: "Online",
  away: "Inactive",
  offline: "Offline",
};

const PRESENCE_DOT: Record<PresenceStatus, string> = {
  online: "bg-status-online",
  away: "bg-status-away",
  offline: "bg-status-offline",
};

// Pill tint per presence, the same tokens as the ticket pills.
const PRESENCE_TONE: Record<PresenceStatus, string> = {
  online: TONE.success,
  away: TONE.away,
  offline: TONE.danger,
};

function relativeTime(ms: number | null) {
  if (!ms) return "—";
  const diff = Date.now() - ms;
  const s = Math.floor(diff / 1000);
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d ago`;
  return new Date(ms).toLocaleDateString();
}

// userId → that person's tickets ("Opened by"); null while Ticketing is off,
// which hides the column.
type TicketCountMap = Map<number, EmployeeTicketCounts> | null;

/** One person's Tickets cell: the counts plus the closed range the Done button opens on. */
type TicketCell = { done: number; pending: number; doneLink: { preset: RangePreset; from: string; to: string } };

export default function EmployeesPage() {
  const { user } = useAuth();
  const [data, setData] = useState<EmployeePage | null>(null);
  const [presence, setPresence] = useState<Map<number, PresenceRow>>(new Map());
  const [filter, setFilter] = useState("");
  // A role id, "none" (Unassigned) or "" (all roles).
  const [roleFilter, setRoleFilter] = useState<number | "none" | "">("");
  const [roles, setRoles] = useState<EmployeeRole[]>([]);
  const [manageRolesOpen, setManageRolesOpen] = useState(false);
  const [showTerminated, setShowTerminated] = useState(false);
  const [page, setPage] = useState(1);
  const [err, setErr] = useState<string | null>(null);
  const [ticketCounts, setTicketCounts] = useState<TicketCountMap>(null);
  const [ticketingOn, setTicketingOn] = useState(false);
  // Closed-date range for the "done" counts: Today by default, the same
  // presets (and Custom days) as the Tickets page's Done tab.
  const [ticketPreset, setTicketPreset] = useState<RangePreset>("today");
  const [ticketCustom, setTicketCustom] = useState<CustomDays>(() => {
    const to = new Date();
    const from = new Date(to);
    from.setDate(from.getDate() - 6);
    return { from: dayKey(from), to: dayKey(to) };
  });
  const [now, setNow] = useState(() => Date.now());
  // Rolls over at local midnight (the minute tick updates `now`).
  const dayStart = dayStartOf(now);
  const ticketRange = useMemo(() => rangeFor(ticketPreset, dayStart, ticketCustom), [ticketPreset, dayStart, ticketCustom]);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  // Employee pending removal — drives the "Remove Employee" confirmation modal.
  const [confirmEmp, setConfirmEmp] = useState<Employee | null>(null);
  const router = useRouter();
  // Tapping an employee opens the dedicated details page (replaces the old
  // right-side drawer).
  const openEmployee = (e: Employee) => router.push(`/employees/${e.id}`);
  // Edit opens the same page straight in its edit form; saving returns here.
  const editEmployee = (e: Employee) => router.push(`/employees/${e.id}?edit=1`);

  async function reloadRoles() {
    try {
      setRoles(await listRoles());
    } catch {
      // The filter and badges just stay as they were.
    }
  }

  async function reload() {
    setErr(null);
    try {
      const qs = new URLSearchParams();
      if (filter) qs.set("q", filter);
      if (roleFilter !== "") qs.set("role_id", String(roleFilter));
      qs.set("page", String(page));
      qs.set("page_size", "25");
      if (showTerminated && user?.role === "admin") qs.set("status", "active,on_leave,terminated");
      const r = await getJSON<EmployeePage>("/api/employees?" + qs.toString());
      setData(r);
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "load failed");
    }
  }

  useEffect(() => {
    reloadRoles();
  }, []);

  useEffect(() => {
    if (!user) return;
    let alive = true;
    listPresence()
      .then((rows) => {
        if (!alive) return;
        setPresence(new Map(rows.map((r) => [r.user_id, r])));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [user?.id]);

  useEffect(() => {
    if (!user) return;
    const s = getSocket();
    const onUpdate = (p: PresenceBroadcast) => {
      setPresence((cur) => {
        const next = new Map(cur);
        const existing = next.get(p.user_id);
        if (existing) {
          next.set(p.user_id, {
            ...existing,
            status: p.status,
            since: p.since,
            last_seen: p.last_seen,
          });
        } else {
          // Unknown user (e.g. new login since list was fetched). Seed minimal row.
          next.set(p.user_id, {
            user_id: p.user_id,
            username: "",
            role: "viewer",
            enabled: true,
            employee_name: null,
            job_title: null,
            department_id: null,
            department_name: null,
            photo_url: null,
            status: p.status,
            since: p.since,
            last_seen: p.last_seen,
            updated_at: Date.now(),
            online_minutes_today: 0,
            online_minutes_week: 0,
            last_toggle_status: null,
            last_toggle_at: null,
          });
        }
        return next;
      });
    };
    s.on("presence:update", onUpdate);
    return () => {
      s.off("presence:update", onUpdate);
    };
  }, [user?.id]);

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  // The Tickets column exists only while Ticketing is on.
  useEffect(() => {
    if (!user) return;
    let alive = true;
    getTicketingConfig()
      .then((c) => {
        if (alive) setTicketingOn(c.enabled);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [user?.id]);

  // Tickets done (in the chosen closed range) / pending per employee;
  // refreshed whenever any ticket changes (the event the Tickets page uses).
  useEffect(() => {
    if (!ticketingOn) return;
    let alive = true;
    let timer: number | undefined;
    const loadCounts = () =>
      getEmployeeTicketCounts(ticketRange)
        .then((rows) => {
          if (alive) setTicketCounts(new Map(rows.map((r) => [r.userId, r])));
        })
        .catch(() => {});
    void loadCounts();
    const s = getSocket();
    const onChanged = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(loadCounts, 300);
    };
    s.on("ticketing:changed", onChanged);
    return () => {
      alive = false;
      window.clearTimeout(timer);
      s.off("ticketing:changed", onChanged);
    };
  }, [ticketingOn, ticketRange]);

  useEffect(() => {
    const id = setTimeout(reload, 200);
    return () => clearTimeout(id);
  }, [filter, roleFilter, showTerminated, page]);

  const totalPages = useMemo(
    () => (data ? Math.max(1, Math.ceil(data.total / data.page_size)) : 1),
    [data]
  );

  // Open the confirmation modal. The actual removal runs in confirmRemove().
  function handleDelete(emp: Employee) {
    setConfirmEmp(emp);
  }

  // Confirmed removal. An active employee is terminated via /archive (marks
  // terminated + disables login, history kept). A terminated one is deleted
  // permanently: the server frees their username/email for a new employee and
  // hides them everywhere; their history still stays.
  async function confirmRemove() {
    const emp = confirmEmp;
    if (!emp) return;
    setConfirmEmp(null);
    setErr(null);
    setDeletingId(emp.id);
    try {
      if (emp.employment_status === "terminated") await deleteJSON(`/api/employees/${emp.id}`);
      else await postJSON(`/api/employees/${emp.id}/archive`, {});
      await reload();
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "delete failed");
    } finally {
      setDeletingId(null);
    }
  }

  const isAdmin = user?.role === "admin";
  const tableCols = 3 + (ticketCounts ? 1 : 0) + (isAdmin ? 1 : 0);
  const doneLink = { preset: ticketPreset, from: ticketCustom.from, to: ticketCustom.to };

  return (
    <div className="max-w-7xl mx-auto px-4 md:px-6 lg:px-8 py-6 md:py-8">
      <div className="flex items-center justify-between mb-6 gap-3 flex-wrap">
        <div>
          <h1 className="text-2xl font-semibold text-text-primary tracking-tight">Employees</h1>
          <p className="text-sm text-text-tertiary mt-1">
            {data ? `${data.total} ${data.total === 1 ? "person" : "people"}` : "Loading directory"}
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <Link
            href="/whatsapp"
            className="inline-flex items-center gap-1.5 bg-bg-surface border border-border-subtle hover:bg-bg-elevated text-text-secondary hover:text-text-primary font-medium px-3 py-2 rounded-lg text-sm transition-colors"
          >
            <MessageSquare size={14} /> Open WhatsApp
          </Link>
          <Link
            href="/tickets"
            className="inline-flex items-center gap-1.5 bg-bg-surface border border-border-subtle hover:bg-bg-elevated text-text-secondary hover:text-text-primary font-medium px-3 py-2 rounded-lg text-sm transition-colors"
          >
            <Ticket size={14} /> Tickets
          </Link>
          {user?.role === "admin" && (
            <button
              type="button"
              onClick={() => setManageRolesOpen(true)}
              className="inline-flex items-center gap-1.5 bg-bg-surface border border-border-subtle hover:bg-bg-elevated text-text-secondary hover:text-text-primary font-medium px-3 py-2 rounded-lg text-sm transition-colors"
            >
              <Tags size={14} /> Manage roles
            </button>
          )}
          {user?.role === "admin" && (
            <Link
              href="/employees/new"
              className="inline-flex items-center gap-1.5 bg-text-accent hover:opacity-90 text-bg-base font-semibold px-3 py-2 rounded-lg text-sm transition-opacity"
            >
              <Plus size={14} /> New employee
            </Link>
          )}
        </div>
      </div>

      <div className="bg-bg-surface rounded-lg border border-border-subtle p-4 mb-4 flex flex-wrap gap-3 items-center">
        <div className="flex items-center bg-bg-base border border-border-subtle rounded-md px-3 flex-1 min-w-[220px]">
          <Search size={14} className="text-text-tertiary" />
          <input
            value={filter}
            onChange={(e) => {
              setPage(1);
              setFilter(e.target.value);
            }}
            placeholder="Search name, email, role"
            className="bg-transparent flex-1 px-2 py-1.5 text-sm text-text-primary outline-none placeholder:text-text-disabled"
          />
        </div>
        <select
          value={roleFilter}
          onChange={(e) => {
            const v = e.target.value;
            setPage(1);
            setRoleFilter(v === "" || v === "none" ? v : Number(v));
          }}
          aria-label="Filter by role"
          className="px-3 py-1.5 border border-border-subtle rounded-md text-sm text-text-secondary bg-bg-base"
        >
          <option value="">All roles</option>
          {roles.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
          <option value="none">Unassigned</option>
        </select>
        {user?.role === "admin" && (
          <label className="flex items-center gap-2 text-sm text-text-secondary">
            <input
              type="checkbox"
              checked={showTerminated}
              onChange={(e) => {
                setPage(1);
                setShowTerminated(e.target.checked);
              }}
              className="accent-[var(--text-accent)] w-4 h-4 cursor-pointer"
            />
            Show terminated
          </label>
        )}
        {ticketingOn && (
          <div className="flex flex-wrap items-center gap-2 ml-auto">
            <span className="text-xs font-medium text-text-tertiary">Tickets done</span>
            <TicketDateRange
              value={ticketPreset}
              onChange={setTicketPreset}
              custom={ticketCustom}
              onCustom={setTicketCustom}
              now={now}
            />
          </div>
        )}
      </div>

      {err && <div className="text-sm text-text-accent bg-[var(--gold-hover)] border border-border-subtle rounded-md p-3 mb-4">{err}</div>}

      {/* Desktop / tablet: table view. Hidden below md so it never forces
          horizontal scrolling on phones (the card list below takes over).
          Everyone sees the same columns (what the admin set: role);
          only admins get the Actions column. */}
      <div className="hidden md:block bg-bg-surface rounded-lg border border-border-subtle overflow-x-auto">
        <table className={`w-full text-sm ${isAdmin ? "min-w-[720px]" : "min-w-[600px]"}`}>
          <thead className="bg-bg-elevated">
            <tr>
              <th className="text-left px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-text-secondary">Name</th>
              <th className="text-left px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-text-secondary">Role</th>
              <th className="text-left px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-text-secondary">Status</th>
              {ticketCounts && (
                <th className="text-left px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-text-secondary">Tickets</th>
              )}
              {isAdmin && (
                <th className="text-right px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-text-secondary">Actions</th>
              )}
            </tr>
          </thead>
          <tbody>
            {!data && (
              <>
                {[0, 1, 2, 3, 4].map((i) => (
                  <tr key={i}>
                    <td colSpan={tableCols}>
                      <SkeletonRow cols={tableCols} />
                    </td>
                  </tr>
                ))}
              </>
            )}
            {data?.items.map((e) => (
              <EmployeeRow
                key={e.id}
                e={e}
                presence={presence.get(e.user_id) || null}
                tickets={ticketCounts && { ...(ticketCounts.get(e.user_id) ?? ZERO_TICKETS), doneLink }}
                isAdmin={isAdmin}
                onOpen={isAdmin ? openEmployee : undefined}
                onEdit={isAdmin ? editEmployee : undefined}
                onDelete={isAdmin ? handleDelete : undefined}
                deleting={deletingId === e.id}
              />
            ))}
          </tbody>
        </table>
      </div>

      {/* Mobile: card list. No table, no horizontal scroll. Same data,
          presence and handlers as the desktop rows. */}
      <div className="md:hidden space-y-3">
        {!data &&
          [0, 1, 2, 3, 4].map((i) => (
            <div
              key={i}
              className="bg-bg-surface rounded-lg border border-border-subtle p-4 animate-pulse"
            >
              <div className="h-4 w-32 rounded bg-bg-elevated" />
              <div className="mt-2 h-3 w-44 rounded bg-bg-elevated" />
              <div className="mt-3 h-3 w-24 rounded bg-bg-elevated" />
            </div>
          ))}
        {data?.items.map((e) => (
          <EmployeeCard
            key={e.id}
            e={e}
            presence={presence.get(e.user_id) || null}
            isAdmin={isAdmin}
            tickets={ticketCounts && { ...(ticketCounts.get(e.user_id) ?? ZERO_TICKETS), doneLink }}
            onOpen={isAdmin ? openEmployee : undefined}
            onEdit={isAdmin ? editEmployee : undefined}
            onDelete={isAdmin ? handleDelete : undefined}
            deleting={deletingId === e.id}
          />
        ))}
      </div>

      {/* Shared empty state — only one of the two views above is visible at a
          time, so this renders once regardless of viewport. */}
      {data && data.items.length === 0 && (
        <div className="bg-bg-surface rounded-lg border border-border-subtle p-6">
          <EmptyState
            icon={UserX}
            title="No employees match"
            description={
              filter || roleFilter !== ""
                ? "Try clearing the search or changing the role filter."
                : "Add the first employee to populate the directory."
            }
            action={
              user?.role === "admin" && !filter && roleFilter === "" ? (
                <Link
                  href="/employees/new"
                  className="inline-flex items-center gap-1.5 bg-text-accent hover:opacity-90 text-bg-base font-semibold px-3 py-2 rounded-lg text-sm transition-opacity"
                >
                  <Plus size={14} /> Add employee
                </Link>
              ) : null
            }
          />
        </div>
      )}

      {/* Remove-employee confirmation: terminate (active) or delete for good (terminated). */}
      {confirmEmp && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[var(--scrim)]"
          role="dialog"
          aria-modal="true"
          aria-labelledby="remove-emp-title"
          onClick={() => setConfirmEmp(null)}
        >
          <div
            className="w-full max-w-md bg-bg-surface border border-border-subtle rounded-xl shadow-2xl p-5"
            onClick={(ev) => ev.stopPropagation()}
          >
            <h2 id="remove-emp-title" className="text-lg font-semibold text-text-primary">
              {confirmEmp.employment_status === "terminated" ? "Delete permanently?" : "Remove Employee"}
            </h2>
            {confirmEmp.employment_status === "terminated" ? (
              <p className="text-sm text-text-secondary mt-2 leading-relaxed">
                <span className="font-medium text-text-primary">{confirmEmp.name}</span> will be removed for good.
                Their username and email can be used again. Chats and history stay.
              </p>
            ) : (
              <p className="text-sm text-text-secondary mt-2 leading-relaxed">
                Are you sure you want to remove{" "}
                <span className="font-medium text-text-primary">{confirmEmp.name}</span>? The
                employee will no longer appear in the active employee list.
              </p>
            )}
            <div className="flex justify-end gap-2 mt-5">
              <button
                type="button"
                onClick={() => setConfirmEmp(null)}
                className="px-4 py-2 rounded-lg text-sm font-medium border border-border-subtle text-text-secondary hover:bg-bg-elevated hover:text-text-primary transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={confirmRemove}
                className="px-4 py-2 rounded-lg text-sm font-semibold bg-status-offline text-text-primary hover:opacity-90 transition-opacity"
              >
                {confirmEmp.employment_status === "terminated" ? "Delete permanently" : "Remove"}
              </button>
            </div>
          </div>
        </div>
      )}

      {manageRolesOpen && (
        <ManageRolesDialog
          roles={roles}
          onClose={() => setManageRolesOpen(false)}
          onChanged={async () => {
            await reloadRoles();
            await reload();
          }}
        />
      )}

      {data && (
        <div className="flex items-center justify-between mt-4 text-sm text-text-tertiary">
          <div className="tabular-nums">{data.total} total · page {data.page} of {totalPages}</div>
          <div className="flex gap-2">
            <button
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={page <= 1}
              className="px-3 py-1 border border-border-subtle text-text-secondary rounded-md hover:bg-bg-elevated hover:text-text-primary disabled:opacity-50 disabled:hover:bg-transparent disabled:hover:text-text-secondary transition-colors"
            >
              Prev
            </button>
            <button
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              disabled={page >= totalPages}
              className="px-3 py-1 border border-border-subtle text-text-secondary rounded-md hover:bg-bg-elevated hover:text-text-primary disabled:opacity-50 disabled:hover:bg-transparent disabled:hover:text-text-secondary transition-colors"
            >
              Next
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// Row actions (Edit, Delete): one look so they line up.
const ROW_ACTION_CLASS =
  "inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium text-text-secondary hover:text-text-accent hover:bg-bg-base border border-transparent hover:border-border-subtle transition-colors disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:text-text-secondary disabled:hover:bg-transparent disabled:hover:border-transparent";

const ZERO_TICKETS = { done: 0, pending: 0 };

// Count buttons: tone border + tint, the same tokens as the ticket pills.
const COUNT_BUTTON =
  "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-xs font-medium whitespace-nowrap transition-opacity";

// "[1 done] [0 pending]" as buttons. Done opens /tickets on the Done tab over
// the same closed range; pending opens All open. A zero is a dimmed,
// unclickable chip. stopPropagation: on phones the whole card is the admin's
// open-details tap target.
function TicketCounts({ userId, cell }: { userId: number; cell: TicketCell }) {
  const button = (n: number, label: string, href: string, tone: string, title: string) =>
    n ? (
      <Link
        href={href}
        onClick={(ev) => ev.stopPropagation()}
        title={title}
        className={clsx(COUNT_BUTTON, tone, "hover:opacity-80")}
      >
        <span className="font-semibold tabular-nums">{n}</span>
        {label}
      </Link>
    ) : (
      <span className={clsx(COUNT_BUTTON, "border-border-subtle text-text-disabled")}>
        <span className="font-semibold tabular-nums">0</span>
        {label}
      </span>
    );
  return (
    <div className="flex items-center gap-2">
      {button(cell.done, "done", employeeTicketsHref(userId, "done", cell.doneLink), TONE.success, "See the tickets they closed in this range")}
      {button(cell.pending, "pending", employeeTicketsHref(userId, "open"), TONE.accent, "See their open tickets")}
    </div>
  );
}

function EmployeeRow({
  e,
  presence,
  tickets,
  isAdmin,
  onOpen,
  onEdit,
  onDelete,
  deleting,
}: {
  e: Employee;
  presence: PresenceRow | null;
  /** null while Ticketing is off: no Tickets cell. */
  tickets: TicketCell | null;
  isAdmin: boolean;
  onOpen?: (e: Employee) => void;
  onEdit?: (e: Employee) => void;
  onDelete?: (e: Employee) => void;
  deleting?: boolean;
}) {
  const status: PresenceStatus = presence?.status ?? "offline";
  const alreadyTerminated = e.employment_status === "terminated";
  return (
    <tr className="border-t border-border-subtle hover:bg-bg-elevated transition-colors">
      <td className="px-4 py-2.5">
        {isAdmin ? (
          <button
            type="button"
            onClick={() => onOpen?.(e)}
            className="font-medium text-text-primary hover:text-text-accent transition-colors text-left"
          >
            {e.name}
          </button>
        ) : (
          <span className="font-medium text-text-primary">{e.name}</span>
        )}
        <div className="text-xs text-text-tertiary mt-0.5">{e.email}</div>
      </td>
      <td className="px-4 py-2.5">
        <RolePill name={e.role_name} color={e.role_color} />
      </td>
      <td className="px-4 py-2.5">
        <EmployeeStatus e={e} status={status} lastSeen={presence?.last_seen ?? null} />
      </td>
      {tickets && (
        <td className="px-4 py-2.5">
          <TicketCounts userId={e.user_id} cell={tickets} />
        </td>
      )}
      {isAdmin && (
        <td className="px-4 py-2.5 text-right whitespace-nowrap">
          <div className="inline-flex items-center gap-1">
            <button
              type="button"
              onClick={() => onEdit?.(e)}
              disabled={alreadyTerminated || deleting}
              title={alreadyTerminated ? "Terminated employees can't be edited" : "Edit employee and reset password"}
              className={ROW_ACTION_CLASS}
            >
              <Pencil size={14} />
              Edit
            </button>
            <button
              type="button"
              onClick={() => onDelete?.(e)}
              disabled={deleting}
              title={alreadyTerminated ? "Delete permanently (frees the username)" : "Delete employee (mark terminated, disable login)"}
              className={ROW_ACTION_CLASS}
            >
              <Trash2 size={14} />
              {deleting ? "Deleting…" : "Delete"}
            </button>
          </div>
        </td>
      )}
    </tr>
  );
}

// Mobile counterpart to EmployeeRow. Same data, presence and handlers — only
// the presentation differs (card instead of a table row) so phones never need
// horizontal scrolling. Everyone sees the role line;
// admins also get the tap-to-detail link and the Edit / Delete actions,
// mirroring the desktop table.
function EmployeeCard({
  e,
  presence,
  isAdmin,
  tickets,
  onOpen,
  onEdit,
  onDelete,
  deleting,
}: {
  e: Employee;
  presence: PresenceRow | null;
  isAdmin: boolean;
  /** null while Ticketing is off: no tickets line. */
  tickets: TicketCell | null;
  onOpen?: (e: Employee) => void;
  onEdit?: (e: Employee) => void;
  onDelete?: (e: Employee) => void;
  deleting?: boolean;
}) {
  const status: PresenceStatus = presence?.status ?? "offline";
  const alreadyTerminated = e.employment_status === "terminated";
  // Admins: the whole card is the tap target that opens the read-only details
  // drawer. Employees: a plain, non-interactive card (simplified directory).
  const cardInteractive = isAdmin
    ? {
        role: "button" as const,
        tabIndex: 0,
        onClick: () => onOpen?.(e),
        onKeyDown: (ev: React.KeyboardEvent) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            onOpen?.(e);
          }
        },
      }
    : {};
  return (
    <div
      {...cardInteractive}
      className={`bg-bg-surface rounded-lg border border-border-subtle p-4 ${
        isAdmin ? "cursor-pointer hover:bg-bg-elevated transition-colors" : ""
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <span className="font-medium text-text-primary break-words">{e.name}</span>
          <div className="text-xs text-text-tertiary mt-0.5 break-all">{e.email}</div>
        </div>
        <div className="shrink-0">
          <EmployeeStatus e={e} status={status} lastSeen={presence?.last_seen ?? null} />
        </div>
      </div>

      {e.role_name && (
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-text-secondary">
          <RolePill name={e.role_name} color={e.role_color} />
        </div>
      )}

      {tickets && (
        <div className="mt-2">
          <TicketCounts userId={e.user_id} cell={tickets} />
        </div>
      )}

      {isAdmin && (
          <div className="mt-3 flex items-center justify-end gap-1">
            <button
              type="button"
              onClick={(ev) => {
                // Don't let the card's open-details click fire too.
                ev.stopPropagation();
                onEdit?.(e);
              }}
              disabled={alreadyTerminated || deleting}
              title={alreadyTerminated ? "Terminated employees can't be edited" : "Edit employee and reset password"}
              className={ROW_ACTION_CLASS}
            >
              <Pencil size={14} />
              Edit
            </button>
            <button
              type="button"
              onClick={(ev) => {
                // Don't let the card's open-drawer click fire too.
                ev.stopPropagation();
                onDelete?.(e);
              }}
              disabled={deleting}
              title={alreadyTerminated ? "Delete permanently (frees the username)" : "Delete employee (mark terminated, disable login)"}
              className={ROW_ACTION_CLASS}
            >
              <Trash2 size={14} />
              {deleting ? "Deleting…" : "Delete"}
            </button>
          </div>
      )}
    </div>
  );
}

// Status = presence (Online / Inactive / Offline) with when they were last
// seen. "Active" employment is the normal case and isn't shown; On leave and
// Terminated still get their own pill next to it.
function EmployeeStatus({ e, status, lastSeen }: { e: Employee; status: PresenceStatus; lastSeen: number | null }) {
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <span
        className={clsx(
          "inline-flex items-center gap-1.5 text-xs font-medium px-2 py-0.5 rounded-full border whitespace-nowrap",
          PRESENCE_TONE[status]
        )}
      >
        <span className={`w-1.5 h-1.5 rounded-full ${PRESENCE_DOT[status]}`} aria-hidden />
        {PRESENCE_LABEL[status]}
      </span>
      <span className="text-xs text-text-tertiary whitespace-nowrap">
        {status === "online" ? "now" : relativeTime(lastSeen)}
      </span>
      {e.employment_status !== "active" && <StatusPill status={e.employment_status} />}
    </div>
  );
}

function StatusPill({ status }: { status: "on_leave" | "terminated" }) {
  const cls =
    status === "on_leave"
      ? "bg-bg-elevated text-text-secondary border-border-subtle"
      : "bg-bg-surface text-text-disabled border-border-subtle";
  return (
    <span className={`inline-block text-xs font-medium px-2 py-0.5 rounded-full border ${cls}`}>{STATUS_LABEL[status]}</span>
  );
}
