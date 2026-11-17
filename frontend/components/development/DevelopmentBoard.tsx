"use client";

/**
 * Development (sidebar label; route /development): the mobile app's task board.
 * Four columns (To do, In progress, Testing, Done); drag a card to another
 * column to move it, or open it to edit every field. The board shows one
 * project at a time: every section is a project the users made themselves
 * (no built-in sections), and every new task goes into one. Everyone signed
 * in sees, adds, edits and moves cards and manages projects; whoever added a
 * card, or an admin, may delete it.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { CalendarDays, Check, FolderPlus, Inbox, Loader2, Pencil, Plus, Search, Settings2, Smartphone, Trash2, UserRound, X } from "lucide-react";
import { useAuth } from "@/components/AuthGate";
import { useConfirm } from "@/components/ConfirmDialog";
import { EmptyState } from "@/components/ui/EmptyState";
import { Skeleton } from "@/components/ui/Skeleton";
import { ago, dayStartOf, fullTime } from "@/components/tickets/TicketBits";
import { TicketDateRange, dayKey, rangeFor, type CustomDays, type RangePreset } from "@/components/tickets/TicketDateRange";
import { initials } from "@/components/issues/shared";
import { notify } from "@/lib/notify";
import { listPresence } from "@/lib/presence";
import {
  PROJECT_NAME_MAX,
  TASK_DESCRIPTION_MAX,
  TASK_STATUSES,
  TASK_STATUS_LABEL,
  TASK_TITLE_MAX,
  createMobileProject,
  createMobileTask,
  deleteMobileProject,
  deleteMobileTask,
  getMobileBoard,
  renameMobileProject,
  updateMobileTask,
  type MobileProject,
  type MobileTask,
  type TaskInput,
  type TaskStatus,
} from "@/lib/development";

const POLL_MS = 25_000;
const DRAG_TYPE = "application/x-mobile-task";

const STATUS_DOT: Record<TaskStatus, string> = {
  todo: "bg-text-tertiary",
  in_progress: "bg-text-accent",
  testing: "bg-status-away",
  done: "bg-status-online",
};

const CHIP = "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium whitespace-nowrap transition-colors border";
const CHIP_ON = "bg-text-accent/10 text-text-accent border-text-accent/30";
const CHIP_OFF = "bg-bg-base text-text-secondary border-border-subtle hover:bg-bg-elevated hover:text-text-primary";
const FIELD =
  "w-full bg-bg-base border border-border-subtle rounded-lg px-3 py-2 text-sm text-text-primary outline-none focus:border-text-accent/50";
const LABEL = "block text-xs font-medium text-text-secondary mb-1";
const ERROR_BOX = "text-sm text-text-accent bg-[var(--gold-hover)] border border-border-subtle rounded-lg p-3 mb-3";

// The section on screen: a project id, or "none" for tasks in no project. Only
// tasks from before projects were required have none; that chip shows only
// while some exist, so they can be opened and moved into a project.
type Section = number | "none";
const SECTION_KEY = "dev-board-section:v1";
type Person = { id: number; name: string };

const errText = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);

export default function DevelopmentBoard() {
  const { user } = useAuth();
  const [tasks, setTasks] = useState<MobileTask[] | null>(null);
  const [projects, setProjects] = useState<MobileProject[]>([]);
  const [error, setError] = useState<string | null>(null);
  // null until the roster has loaded (the Assignee field shows a skeleton meanwhile).
  const [people, setPeople] = useState<Person[] | null>(null);
  const [query, setQuery] = useState("");
  // The section the user picked (remembered in this browser); `active` below is what shows.
  const [picked, setPicked] = useState<Section | null>(null);
  // Date the task was added: All by default; Custom starts on the last 7 days.
  const [preset, setPreset] = useState<RangePreset>("all");
  const [custom, setCustom] = useState<CustomDays>(() => {
    const from = new Date();
    from.setDate(from.getDate() - 6);
    return { from: dayKey(from), to: dayKey(new Date()) };
  });
  // Re-read on every render (the 25 s poll re-renders), so "Today" rolls over at midnight.
  const dayStart = dayStartOf(Date.now());
  const range = useMemo(() => rangeFor(preset, dayStart, custom), [preset, dayStart, custom]);
  // null = closed; task null = a new task (into `status`), else that task.
  const [editing, setEditing] = useState<null | { task: MobileTask | null; status: TaskStatus }>(null);
  const [managing, setManaging] = useState(false);
  const [dropTarget, setDropTarget] = useState<TaskStatus | null>(null);

  // Polled and re-read on focus, so the board has no refresh button.
  const refresh = useCallback(async () => {
    try {
      const board = await getMobileBoard();
      setTasks(board.tasks);
      setProjects(board.projects);
      setError(null);
    } catch (e) {
      setError(errText(e, "Couldn't load the tasks"));
    }
  }, []);

  useEffect(() => {
    void refresh();
    const t = window.setInterval(() => {
      if (!document.hidden) void refresh();
    }, POLL_MS);
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(t);
      window.removeEventListener("focus", onFocus);
    };
  }, [refresh]);

  useEffect(() => {
    listPresence()
      .then((rows) =>
        setPeople(
          rows
            .filter((r) => r.enabled)
            .map((r) => ({ id: r.user_id, name: r.employee_name || r.username }))
            .sort((a, b) => a.name.localeCompare(b.name)),
        ),
      )
      .catch(() => setPeople([]));
  }, []);

  useEffect(() => {
    const saved = localStorage.getItem(SECTION_KEY);
    if (saved === "none") setPicked("none");
    else if (saved && Number.isInteger(Number(saved))) setPicked(Number(saved));
  }, []);

  const setSection = useCallback((s: Section) => {
    setPicked(s);
    try {
      localStorage.setItem(SECTION_KEY, String(s));
    } catch {
      // Storage full or blocked: the choice just isn't remembered.
    }
  }, []);

  // Live task counts per project, from the cards on screen.
  const counts = useMemo(() => {
    const m = new Map<number | null, number>();
    for (const t of tasks ?? []) m.set(t.projectId, (m.get(t.projectId) ?? 0) + 1);
    return m;
  }, [tasks]);
  const unassigned = counts.get(null) ?? 0;

  // The picked section while it still exists, else the first project (a deleted
  // project here or elsewhere falls back the same way); null = no projects yet.
  const active = useMemo<Section | null>(() => {
    if (picked === "none" && unassigned > 0) return "none";
    if (typeof picked === "number" && projects.some((p) => p.id === picked)) return picked;
    return projects[0]?.id ?? (unassigned > 0 ? "none" : null);
  }, [picked, projects, unassigned]);

  const columns = useMemo(() => {
    const q = query.trim().toLowerCase();
    const by = Object.fromEntries(TASK_STATUSES.map((s) => [s, [] as MobileTask[]])) as Record<TaskStatus, MobileTask[]>;
    const sectionProjectId = active === "none" ? null : active;
    for (const t of tasks ?? []) {
      if (active === null || t.projectId !== sectionProjectId) continue;
      if ((range.from != null && t.createdAt < range.from) || (range.to != null && t.createdAt >= range.to)) continue;
      if (
        q &&
        !t.title.toLowerCase().includes(q) &&
        !t.ref.toLowerCase().includes(q) &&
        !(t.assigneeName ?? "").toLowerCase().includes(q)
      )
        continue;
      by[t.status].push(t);
    }
    for (const s of TASK_STATUSES) by[s].sort((a, b) => b.updatedAt - a.updatedAt);
    return by;
  }, [tasks, query, active, range]);

  async function move(id: number, status: TaskStatus) {
    const prev = tasks;
    const task = prev?.find((t) => t.id === id);
    if (!prev || !task || task.status === status) return;
    setTasks(prev.map((t) => (t.id === id ? { ...t, status, updatedAt: Date.now() } : t)));
    try {
      const saved = await updateMobileTask(id, { status });
      setTasks((cur) => cur?.map((t) => (t.id === id ? saved : t)) ?? cur);
    } catch (e) {
      setTasks(prev);
      notify.error("Couldn't move the task", { description: errText(e, "") || undefined });
    }
  }

  function onSaved(saved: MobileTask) {
    setTasks((cur) => {
      if (!cur) return [saved];
      return cur.some((t) => t.id === saved.id) ? cur.map((t) => (t.id === saved.id ? saved : t)) : [saved, ...cur];
    });
    // A task saved into another project (changed in the form): follow it there.
    setSection(saved.projectId ?? "none");
    setEditing(null);
  }

  function onDeleted(id: number) {
    setTasks((cur) => cur?.filter((t) => t.id !== id) ?? cur);
    setEditing(null);
  }

  function onProjectsChanged(next: MobileProject[]) {
    setProjects(next);
  }

  const newTask = (status: TaskStatus) => setEditing({ task: null, status });
  // Size and progress of the section on screen (before search and date filters).
  const sectionTotal = active === null ? 0 : counts.get(active === "none" ? null : active) ?? 0;
  const shown = TASK_STATUSES.reduce((n, s) => n + columns[s].length, 0);
  const donePct = shown ? Math.round((columns.done.length / shown) * 100) : 0;
  // No project yet: the board asks for one first, since every task goes into a project.
  const needsProject = !!tasks && projects.length === 0 && unassigned === 0;

  return (
    <div className="h-full flex flex-col">
      <div className="shrink-0 border-b border-border-subtle bg-bg-surface px-4 md:px-6 py-4">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-3.5 min-w-0">
            <div className="w-11 h-11 rounded-xl bg-text-accent/10 ring-1 ring-text-accent/20 flex items-center justify-center shrink-0">
              <Smartphone size={20} className="text-text-accent" />
            </div>
            <div className="min-w-0">
              <h1 className="text-xl font-semibold text-text-primary tracking-tight">Development</h1>
              <div className="flex items-center gap-1.5 text-xs text-text-tertiary min-w-0">
                <span className="truncate">Tasks for the mobile app</span>
                {tasks ? (
                  <span className="shrink-0">
                    · {sectionTotal} task{sectionTotal === 1 ? "" : "s"}
                  </span>
                ) : (
                  <Skeleton className="h-3 w-12 shrink-0" />
                )}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-5">
            {tasks && shown > 0 && (
              <div className="hidden sm:block w-48">
                <div className="flex items-baseline justify-between text-xs">
                  <span className="text-text-tertiary">Done</span>
                  <span className="font-semibold text-text-primary tabular-nums">
                    {columns.done.length}/{shown} · {donePct}%
                  </span>
                </div>
                <div
                  role="progressbar"
                  aria-label="Tasks done"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={donePct}
                  className="mt-1.5 h-1.5 rounded-full bg-bg-elevated overflow-hidden"
                >
                  <div className="h-full rounded-full bg-status-online transition-[width] duration-500" style={{ width: `${donePct}%` }} />
                </div>
              </div>
            )}
            {!needsProject && (
              <button
                type="button"
                onClick={() => newTask("todo")}
                className="inline-flex items-center gap-1.5 bg-text-accent hover:opacity-90 text-bg-base font-semibold px-3.5 py-2 rounded-lg text-sm shadow-sm transition-opacity"
              >
                <Plus size={15} /> New task
              </button>
            )}
          </div>
        </div>

        <div className="mt-3 flex items-center gap-2 flex-wrap">
          <label className="relative flex-1 min-w-[180px] max-w-sm">
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-text-tertiary" aria-hidden />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="Search tasks"
              className={clsx(FIELD, "pl-9")}
            />
          </label>
          {/* First load: the chips depend on the projects, so they wait as skeletons. */}
          {!tasks ? (
            <div className="flex items-center gap-1.5" aria-hidden>
              <Skeleton className="h-7 w-14 rounded-full" />
              <Skeleton className="h-7 w-24 rounded-full" />
              <Skeleton className="h-7 w-20 rounded-full" />
            </div>
          ) : (
            <div className="flex items-center gap-1.5 flex-wrap" role="group" aria-label="Projects">
              {projects.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setSection(p.id)}
                  aria-pressed={active === p.id}
                  className={clsx(CHIP, active === p.id ? CHIP_ON : CHIP_OFF)}
                >
                  {p.name}
                  <span className="opacity-70">{counts.get(p.id) ?? 0}</span>
                </button>
              ))}
              {unassigned > 0 && (
                <button
                  type="button"
                  onClick={() => setSection("none")}
                  aria-pressed={active === "none"}
                  title="Tasks in no project: open one and pick its project"
                  className={clsx(CHIP, active === "none" ? CHIP_ON : CHIP_OFF)}
                >
                  No project
                  <span className="opacity-70">{unassigned}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setManaging(true)}
                className={clsx(CHIP, "border-dashed bg-transparent text-text-tertiary border-border-subtle hover:text-text-primary hover:bg-bg-elevated")}
              >
                {projects.length ? <Settings2 size={13} aria-hidden /> : <FolderPlus size={13} aria-hidden />}
                {projects.length ? "Projects" : "New project"}
              </button>
            </div>
          )}
          {tasks && (
            <div className="flex items-center gap-2 lg:ml-auto">
              <span className="text-xs font-medium text-text-tertiary">Added</span>
              <TicketDateRange
                value={preset}
                onChange={setPreset}
                custom={custom}
                onCustom={setCustom}
                now={dayStart}
                label="Added"
                idPrefix="dev-added"
              />
            </div>
          )}
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-auto bg-bg-base">
        <div className="h-full flex flex-col p-4 md:p-6">
          {error && <div className={ERROR_BOX}>{error}</div>}

          {needsProject ? (
            <EmptyState
              icon={FolderPlus}
              title="Create a project first"
              description="Tasks live in projects you create, such as RMS. Each project gets its own board."
              action={
                <button
                  type="button"
                  onClick={() => setManaging(true)}
                  className="inline-flex items-center gap-1.5 bg-text-accent hover:opacity-90 text-bg-base font-semibold px-3 py-2 rounded-lg text-sm transition-opacity"
                >
                  <FolderPlus size={15} /> New project
                </button>
              }
            />
          ) : (
            <div className="flex-1 min-h-[420px] grid grid-flow-col auto-cols-[minmax(272px,1fr)] gap-4 overflow-x-auto pb-1 lg:grid-flow-row lg:grid-cols-4 lg:auto-cols-auto">
              {TASK_STATUSES.map((status) => (
                <section
                  key={status}
                  aria-label={TASK_STATUS_LABEL[status]}
                  onDragOver={(e) => {
                    if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    setDropTarget(status);
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropTarget(null);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDropTarget(null);
                    const id = Number(e.dataTransfer.getData(DRAG_TYPE));
                    if (id) void move(id, status);
                  }}
                  className={clsx(
                    // A lane: a faint wash of the text colour over the page, so white cards stand out in light and dark.
                    "flex flex-col min-h-0 rounded-2xl border overflow-hidden transition-colors",
                    dropTarget === status
                      ? "border-text-accent/60 bg-text-accent/[0.06]"
                      : "border-border-subtle bg-[color-mix(in_srgb,var(--text-primary)_3%,var(--bg-base))]",
                  )}
                >
                  <div aria-hidden className={clsx("h-1 shrink-0", STATUS_DOT[status])} />
                  <header className="flex items-center justify-between gap-2 px-3.5 pt-3 pb-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className={clsx("w-2 h-2 rounded-full shrink-0", STATUS_DOT[status])} aria-hidden />
                      <h2 className="text-sm font-semibold text-text-primary truncate">{TASK_STATUS_LABEL[status]}</h2>
                      {tasks && (
                        <span className="min-w-[20px] h-5 px-1.5 rounded-full bg-bg-surface border border-border-subtle text-[11px] font-semibold text-text-secondary inline-flex items-center justify-center tabular-nums">
                          {columns[status].length}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => newTask(status)}
                      title={`Add to ${TASK_STATUS_LABEL[status]}`}
                      aria-label={`Add a task to ${TASK_STATUS_LABEL[status]}`}
                      className="p-1.5 rounded-lg text-text-tertiary hover:bg-bg-surface hover:text-text-primary transition-colors"
                    >
                      <Plus size={16} />
                    </button>
                  </header>
                  <div className="flex-1 min-h-0 overflow-y-auto px-2.5 pb-2.5 space-y-2.5">
                    {!tasks &&
                      [0, 1].map((i) => (
                        <div key={i} className="rounded-xl border border-border-subtle bg-bg-surface p-3.5">
                          <Skeleton className="h-3 w-16" />
                          <Skeleton className="mt-2.5 h-4 w-40" />
                          <div className="mt-4 flex items-center gap-2">
                            <Skeleton className="h-6 w-6 rounded-full" />
                            <Skeleton className="h-3 w-20" />
                          </div>
                        </div>
                      ))}
                    {tasks &&
                      columns[status].map((t) => (
                        <TaskCard key={t.id} task={t} onOpen={() => setEditing({ task: t, status: t.status })} />
                      ))}
                    {tasks && columns[status].length === 0 && (
                      <div
                        className={clsx(
                          "flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed py-10 text-xs transition-colors",
                          dropTarget === status ? "border-text-accent/60 text-text-accent" : "border-text-tertiary/30 text-text-tertiary",
                        )}
                      >
                        <Inbox size={18} aria-hidden />
                        {query || preset !== "all" ? "No matching tasks" : "Drop a task here"}
                      </div>
                    )}
                  </div>
                </section>
              ))}
            </div>
          )}
        </div>
      </div>

      {editing && (
        <TaskModal
          task={editing.task}
          initialStatus={editing.status}
          initialProjectId={typeof active === "number" ? active : null}
          projects={projects}
          people={people}
          canDelete={!!editing.task && (user?.role === "admin" || editing.task.createdByUserId === user?.id)}
          onClose={() => setEditing(null)}
          onSaved={onSaved}
          onDeleted={onDeleted}
        />
      )}

      {managing && (
        <ProjectsDialog
          projects={projects}
          counts={counts}
          onChange={onProjectsChanged}
          onCreated={(p) => setSection(p.id)}
          onClose={() => setManaging(false)}
        />
      )}
    </div>
  );
}

function TaskCard({ task, onOpen }: { task: MobileTask; onOpen: () => void }) {
  return (
    <button
      type="button"
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(DRAG_TYPE, String(task.id));
        e.dataTransfer.effectAllowed = "move";
      }}
      onClick={onOpen}
      className="w-full text-left rounded-xl border border-border-subtle bg-bg-surface p-3.5 shadow-sm hover:shadow-md hover:-translate-y-px hover:border-text-tertiary/40 transition-[box-shadow,transform,border-color] duration-150 cursor-grab active:cursor-grabbing active:shadow-sm active:translate-y-0"
    >
      {/* No project badge: the section the card sits in already names it. */}
      <div className="text-[11px] font-mono font-medium text-text-tertiary">{task.ref}</div>
      <div className="mt-1.5 text-sm font-semibold leading-snug text-text-primary break-words line-clamp-3">{task.title}</div>
      {task.description && <p className="mt-1 text-xs leading-relaxed text-text-tertiary break-words line-clamp-2">{task.description}</p>}
      <div className="mt-3.5 flex items-center justify-between gap-2">
        {task.assigneeName ? (
          <span className="flex items-center gap-2 min-w-0">
            <span
              aria-hidden
              className="w-6 h-6 rounded-full bg-text-accent/15 text-text-accent text-[10px] font-bold inline-flex items-center justify-center shrink-0"
            >
              {initials(task.assigneeName)}
            </span>
            <span className="truncate text-xs font-medium text-text-secondary">{task.assigneeName}</span>
          </span>
        ) : (
          <span className="flex items-center gap-2 text-xs text-text-tertiary">
            <span aria-hidden className="w-6 h-6 rounded-full border border-dashed border-text-tertiary/50 inline-flex items-center justify-center shrink-0">
              <UserRound size={12} />
            </span>
            Unassigned
          </span>
        )}
        <span
          className="shrink-0 inline-flex items-center gap-1 text-[11px] text-text-tertiary"
          title={`Added ${fullTime(task.createdAt)} · last change ${ago(task.updatedAt)}`}
        >
          <CalendarDays size={11} aria-hidden />
          {new Date(task.createdAt).toLocaleDateString(undefined, {
            day: "numeric",
            month: "short",
            ...(new Date(task.createdAt).getFullYear() !== new Date().getFullYear() && { year: "numeric" }),
          })}
        </span>
      </div>
    </button>
  );
}

/**
 * A confirm opened above one of this board's dialogs. Both listen for Escape
 * on `document`; `open` stays set until that Escape has reached every
 * listener (cleared on a timer), so it closes the confirm only.
 */
function useStackedConfirm() {
  const [confirm, confirmDialog] = useConfirm();
  const open = useRef(false);
  const ask = useCallback(
    async (opts: Parameters<typeof confirm>[0]) => {
      open.current = true;
      try {
        return await confirm(opts);
      } finally {
        window.setTimeout(() => {
          open.current = false;
        }, 0);
      }
    },
    [confirm],
  );
  return { ask, confirmDialog, open };
}

function Dialog({
  title,
  titleId,
  busy,
  confirmOpen,
  onClose,
  children,
}: {
  title: string;
  titleId: string;
  busy: boolean;
  confirmOpen: React.MutableRefObject<boolean>;
  onClose: () => void;
  children: ReactNode;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy && !confirmOpen.current) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [busy, confirmOpen, onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-[var(--scrim)]"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className="w-full sm:max-w-lg max-h-[100dvh] overflow-y-auto bg-bg-surface border border-border-subtle rounded-t-2xl sm:rounded-xl shadow-2xl p-5">
        <div className="flex items-center justify-between mb-4">
          <h2 id={titleId} className="text-lg font-semibold text-text-primary">
            {title}
          </h2>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="p-1.5 rounded-md text-text-tertiary hover:bg-bg-elevated hover:text-text-primary transition-colors"
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

function TaskModal({
  task,
  initialStatus,
  initialProjectId,
  projects,
  people,
  canDelete,
  onClose,
  onSaved,
  onDeleted,
}: {
  task: MobileTask | null;
  initialStatus: TaskStatus;
  initialProjectId: number | null;
  projects: MobileProject[];
  people: Person[] | null;
  canDelete: boolean;
  onClose: () => void;
  onSaved: (t: MobileTask) => void;
  onDeleted: (id: number) => void;
}) {
  const [form, setForm] = useState<TaskInput>(() => ({
    title: task?.title ?? "",
    description: task?.description ?? "",
    status: task?.status ?? initialStatus,
    projectId: task ? task.projectId : initialProjectId,
    assigneeUserId: task?.assigneeUserId ?? null,
  }));
  const [busy, setBusy] = useState<null | "save" | "delete">(null);
  const [err, setErr] = useState<string | null>(null);
  const { ask, confirmDialog, open } = useStackedConfirm();
  const set = <K extends keyof TaskInput>(k: K, v: TaskInput[K]) => setForm((f) => ({ ...f, [k]: v }));
  // Every task goes into a project (a task from before that rule must get one on its next save).
  const canSave = form.title.trim().length > 0 && form.projectId != null && !busy;

  // Someone else may assign a person who isn't in this browser's roster yet.
  const assignees =
    people && task?.assigneeUserId && !people.some((p) => p.id === task.assigneeUserId)
      ? [{ id: task.assigneeUserId, name: task.assigneeName ?? "Unknown" }, ...people]
      : people;

  async function save() {
    if (!canSave) return;
    setBusy("save");
    setErr(null);
    const input = { ...form, title: form.title.trim(), description: form.description.trim() };
    try {
      const saved = task ? await updateMobileTask(task.id, input) : await createMobileTask(input);
      notify.success(task ? "Task saved" : "Task added");
      onSaved(saved);
    } catch (e) {
      setErr(errText(e, "Couldn't save the task"));
      setBusy(null);
    }
  }

  async function remove() {
    if (!task || busy) return;
    const ok = await ask({ title: `Delete ${task.ref}?`, body: "The task leaves the board for everyone.", confirmLabel: "Delete" });
    if (!ok) return;
    setBusy("delete");
    setErr(null);
    try {
      await deleteMobileTask(task.id);
      notify.success("Task deleted");
      onDeleted(task.id);
    } catch (e) {
      setErr(errText(e, "Couldn't delete the task"));
      setBusy(null);
    }
  }

  return (
    <>
      <Dialog title={task ? task.ref : "New task"} titleId="mobile-task-title" busy={!!busy} confirmOpen={open} onClose={onClose}>
        {err && <div className={ERROR_BOX}>{err}</div>}

        <label className={LABEL} htmlFor="mt-title">
          Title
        </label>
        <input
          id="mt-title"
          value={form.title}
          onChange={(e) => set("title", e.target.value)}
          maxLength={TASK_TITLE_MAX}
          autoFocus={!task}
          className={clsx(FIELD, "mb-4")}
        />

        <label className={LABEL} htmlFor="mt-desc">
          Description
        </label>
        <textarea
          id="mt-desc"
          value={form.description}
          onChange={(e) => set("description", e.target.value)}
          maxLength={TASK_DESCRIPTION_MAX}
          rows={4}
          className={clsx(FIELD, "resize-y mb-4")}
        />

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className={LABEL} htmlFor="mt-status">
              Status
            </label>
            <select id="mt-status" value={form.status} onChange={(e) => set("status", e.target.value as TaskStatus)} className={FIELD}>
              {TASK_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {TASK_STATUS_LABEL[s]}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className={LABEL} htmlFor="mt-assignee">
              Assignee
            </label>
            {assignees ? (
              <select
                id="mt-assignee"
                value={form.assigneeUserId ?? ""}
                onChange={(e) => set("assigneeUserId", e.target.value ? Number(e.target.value) : null)}
                className={FIELD}
              >
                <option value="">Unassigned</option>
                {assignees.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            ) : (
              <Skeleton className="h-[38px] w-full rounded-lg" />
            )}
          </div>
          <div className="col-span-2">
            <label className={LABEL} htmlFor="mt-project">
              Project
            </label>
            {projects.length > 0 ? (
              <select
                id="mt-project"
                value={form.projectId ?? ""}
                onChange={(e) => set("projectId", e.target.value ? Number(e.target.value) : null)}
                required
                className={FIELD}
              >
                {form.projectId == null && (
                  <option value="" disabled>
                    Pick a project
                  </option>
                )}
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            ) : (
              <p className="text-xs text-text-tertiary">Create a project first (Projects, next to the search).</p>
            )}
          </div>
        </div>

        {task && (
          <p className="mt-4 text-xs text-text-tertiary">
            Added by {task.createdByName} · {fullTime(task.createdAt)} · last change {ago(task.updatedAt)}
          </p>
        )}

        <div className="flex items-center gap-2 mt-5">
          {task && canDelete && (
            <button
              type="button"
              onClick={() => void remove()}
              disabled={!!busy}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm font-medium border border-border-subtle text-text-secondary hover:bg-bg-elevated hover:text-status-offline transition-colors disabled:opacity-50"
            >
              {busy === "delete" ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
              Delete
            </button>
          )}
          <div className="ml-auto flex gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={!!busy}
              className="px-4 py-2 rounded-lg text-sm font-medium border border-border-subtle text-text-secondary hover:bg-bg-elevated hover:text-text-primary transition-colors"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void save()}
              disabled={!canSave}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-semibold bg-text-accent text-bg-base hover:opacity-90 transition-opacity disabled:opacity-50"
            >
              {busy === "save" && <Loader2 size={14} className="animate-spin" />}
              {task ? "Save" : "Add task"}
            </button>
          </div>
        </div>
      </Dialog>
      {confirmDialog}
    </>
  );
}

/** Make, rename and delete the board's projects. A project deletes only while empty. */
function ProjectsDialog({
  projects,
  counts,
  onChange,
  onCreated,
  onClose,
}: {
  projects: MobileProject[];
  counts: Map<number | null, number>;
  onChange: (next: MobileProject[]) => void;
  onCreated: (p: MobileProject) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [renaming, setRenaming] = useState<{ id: number; name: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const { ask, confirmDialog, open } = useStackedConfirm();
  const byName = (list: MobileProject[]) => [...list].sort((a, b) => a.name.localeCompare(b.name));

  async function run(action: () => Promise<void>, fallback: string) {
    setBusy(true);
    setErr(null);
    try {
      await action();
    } catch (e) {
      setErr(errText(e, fallback));
    } finally {
      setBusy(false);
    }
  }

  const create = () =>
    run(async () => {
      const p = await createMobileProject(name.trim());
      onChange(byName([...projects, p]));
      onCreated(p);
      setName("");
      notify.success(`${p.name} added`);
    }, "Couldn't add the project");

  const rename = () =>
    run(async () => {
      if (!renaming) return;
      const p = await renameMobileProject(renaming.id, renaming.name.trim());
      onChange(byName(projects.map((x) => (x.id === p.id ? p : x))));
      setRenaming(null);
    }, "Couldn't rename the project");

  async function remove(p: MobileProject) {
    const ok = await ask({ title: `Delete ${p.name}?`, body: "The project goes for everyone. It has no tasks.", confirmLabel: "Delete" });
    if (!ok) return;
    await run(async () => {
      await deleteMobileProject(p.id);
      onChange(projects.filter((x) => x.id !== p.id));
      notify.success(`${p.name} deleted`);
    }, "Couldn't delete the project");
  }

  return (
    <>
      <Dialog title="Projects" titleId="mobile-projects-title" busy={busy} confirmOpen={open} onClose={onClose}>
        <p className="text-sm text-text-tertiary mb-4">Group the board's tasks your own way: an app, a release, a client. Each project gets its own filter.</p>
        {err && <div className={ERROR_BOX}>{err}</div>}

        <label className={LABEL} htmlFor="mp-name">
          New project
        </label>
        <form
          className="flex gap-2 mb-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim() && !busy) void create();
          }}
        >
          <input
            id="mp-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={PROJECT_NAME_MAX}
            autoFocus
            className={FIELD}
          />
          <button
            type="submit"
            disabled={!name.trim() || busy}
            className="inline-flex items-center gap-1.5 shrink-0 px-4 py-2 rounded-lg text-sm font-semibold bg-text-accent text-bg-base hover:opacity-90 transition-opacity disabled:opacity-50"
          >
            <Plus size={14} /> Add
          </button>
        </form>

        {projects.length === 0 ? (
          <p className="text-sm text-text-tertiary py-4 text-center">No projects yet.</p>
        ) : (
          <ul className="divide-y divide-border-subtle border border-border-subtle rounded-lg">
            {projects.map((p) => {
              const n = counts.get(p.id) ?? 0;
              return (
                <li key={p.id} className="flex items-center gap-2 px-3 py-2">
                  {renaming?.id === p.id ? (
                    <form
                      className="flex flex-1 items-center gap-2"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (renaming.name.trim() && !busy) void rename();
                      }}
                    >
                      <input
                        value={renaming.name}
                        onChange={(e) => setRenaming({ id: p.id, name: e.target.value })}
                        maxLength={PROJECT_NAME_MAX}
                        aria-label={`New name for ${p.name}`}
                        autoFocus
                        className={clsx(FIELD, "py-1.5")}
                      />
                      <button type="submit" disabled={!renaming.name.trim() || busy} aria-label="Save name" className="p-1.5 rounded-md text-text-accent hover:bg-bg-elevated disabled:opacity-50">
                        <Check size={16} />
                      </button>
                      <button type="button" onClick={() => setRenaming(null)} aria-label="Cancel rename" className="p-1.5 rounded-md text-text-tertiary hover:bg-bg-elevated hover:text-text-primary">
                        <X size={16} />
                      </button>
                    </form>
                  ) : (
                    <>
                      <span className="flex-1 min-w-0 truncate text-sm text-text-primary">{p.name}</span>
                      <span className="text-xs text-text-tertiary shrink-0">
                        {n} task{n === 1 ? "" : "s"}
                      </span>
                      <button
                        type="button"
                        onClick={() => setRenaming({ id: p.id, name: p.name })}
                        disabled={busy}
                        aria-label={`Rename ${p.name}`}
                        title="Rename"
                        className="p-1.5 rounded-md text-text-tertiary hover:bg-bg-elevated hover:text-text-primary"
                      >
                        <Pencil size={14} />
                      </button>
                      <button
                        type="button"
                        onClick={() => void remove(p)}
                        disabled={busy || n > 0}
                        aria-label={`Delete ${p.name}`}
                        title={n > 0 ? "Move or delete its tasks first" : "Delete"}
                        className="p-1.5 rounded-md text-text-tertiary hover:bg-bg-elevated hover:text-status-offline disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-text-tertiary"
                      >
                        <Trash2 size={14} />
                      </button>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Dialog>
      {confirmDialog}
    </>
  );
}
