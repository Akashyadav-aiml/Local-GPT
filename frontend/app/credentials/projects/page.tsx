"use client";

/**
 * Projects — the client list behind Credentials: name, modules, status.
 * Anyone in the vault creates, edits and deletes projects; Credentials
 * admins also restore deleted ones.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { AlertTriangle, ChevronRight, FolderKanban, Plus, RefreshCw, RotateCcw, Search } from "lucide-react";
import { useAuth } from "@/components/AuthGate";
import { useConfirm } from "@/components/ConfirmDialog";
import { useVault } from "@/components/credentials/VaultProvider";
import { primaryButton, secondaryButton } from "@/components/credentials/Modal";
import { ProjectCard, ProjectCardSkeleton } from "@/components/credentials/ProjectCard";
import { ProjectFormModal } from "@/components/credentials/ProjectFormModal";
import { notify } from "@/lib/notify";
import {
  apiErrorStatus,
  canAccessCredentials,
  createCredentialProject,
  credentialCountLabel,
  deleteCredentialProject,
  listCredentialProjects,
  listDeletedProjects,
  restoreCredentialProject,
  updateCredentialProject,
  type CredentialProject,
  type DeletedProject,
  type ProjectInput,
} from "@/lib/credentials";

type LoadState =
  | { kind: "loading" }
  | { kind: "ready"; projects: CredentialProject[] }
  | { kind: "error"; message: string; forbidden: boolean };

type Editing = { open: false } | { open: true; project: CredentialProject | null };

export default function ProjectsPage() {
  const { user } = useAuth();
  const allowed = canAccessCredentials(user?.role);
  // Credentials admin (vault role), not the portal role.
  const isAdmin = useVault().status?.role === "admin";
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<Editing>({ open: false });
  const [deleted, setDeleted] = useState<DeletedProject[] | null>(null);
  const [showDeleted, setShowDeleted] = useState(false);
  const [confirm, confirmDialog] = useConfirm();

  const load = useCallback(async () => {
    try {
      setState({ kind: "ready", projects: await listCredentialProjects() });
    } catch (e) {
      setState({
        kind: "error",
        forbidden: apiErrorStatus(e) === 403,
        message: e instanceof Error ? e.message : "Request failed",
      });
    }
  }, []);

  const loadDeleted = useCallback(async () => {
    if (!isAdmin) return;
    try {
      setDeleted(await listDeletedProjects());
    } catch {
      setDeleted([]);
    }
  }, [isAdmin]);

  useEffect(() => {
    if (!allowed) return;
    void load();
    void loadDeleted();
  }, [allowed, load, loadDeleted]);

  const projects = state.kind === "ready" ? state.projects : [];

  const { active, inactive, tagPool } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const shown = projects
      .filter((p) => !q || p.name.toLowerCase().includes(q) || p.tags.some((t) => t.toLowerCase().includes(q)))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    const pool = new Map<string, string>();
    for (const p of projects) for (const t of p.tags) if (!pool.has(t.toLowerCase())) pool.set(t.toLowerCase(), t);
    return {
      active: shown.filter((p) => p.status === "active"),
      inactive: shown.filter((p) => p.status === "inactive"),
      tagPool: [...pool.values()].sort((a, b) => a.localeCompare(b)),
    };
  }, [projects, query]);

  async function save(value: ProjectInput) {
    if (!editing.open) return;
    if (editing.project) {
      await updateCredentialProject(editing.project.id, value);
      notify.success("Project updated");
    } else {
      const created = await createCredentialProject(value);
      notify.success(`Created ${created.name}`);
    }
    setEditing({ open: false });
    await load();
  }

  async function toggleStatus(p: CredentialProject) {
    const status = p.status === "active" ? "inactive" : "active";
    try {
      await updateCredentialProject(p.id, { status });
      notify.success(`${p.name} marked ${status}`);
      await load();
    } catch (e) {
      notify.error("Couldn’t update project", { description: e instanceof Error ? e.message : undefined });
    }
  }

  async function remove(p: CredentialProject) {
    const ok = await confirm({
      title: `Delete ‘${p.name}’?`,
      body:
        p.credentialCount > 0
          ? `Its ${credentialCountLabel(p.credentialCount)} disappear for everyone too. An admin can restore the project from Recently deleted.`
          : "It disappears for everyone. An admin can restore it from Recently deleted.",
      confirmLabel: "Delete",
    });
    if (!ok) return;
    try {
      await deleteCredentialProject(p.id);
      notify.success(`Deleted ${p.name}`);
      await Promise.all([load(), loadDeleted()]);
    } catch (e) {
      notify.error("Couldn’t delete project", { description: e instanceof Error ? e.message : undefined });
    }
  }

  async function restore(p: DeletedProject) {
    try {
      await restoreCredentialProject(p.id);
      notify.success(`Restored ${p.name}`);
      await Promise.all([load(), loadDeleted()]);
    } catch (e) {
      notify.error("Couldn’t restore", { description: e instanceof Error ? e.message : undefined });
    }
  }

  const renderGrid = (list: CredentialProject[]) => (
    <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
      {list.map((p) => (
        <ProjectCard
          key={p.id}
          project={p}
          onEdit={(project) => setEditing({ open: true, project })}
          onToggleStatus={(project) => void toggleStatus(project)}
          onDelete={(project) => void remove(project)}
        />
      ))}
    </div>
  );

  return (
    <div className="max-w-7xl mx-auto px-4 md:px-6 lg:px-8 py-6 md:py-8">
      <div className="flex items-end justify-between mb-6 gap-3 flex-wrap">
        <div>
          <h1 className="text-2xl font-semibold text-text-primary tracking-tight">Projects</h1>
          <p className="text-sm text-text-tertiary mt-1">Manage and track all your projects</p>
        </div>
        <div className="flex items-center gap-2 w-full sm:w-auto">
          {allowed && projects.length > 0 && (
            <div className="flex items-center bg-bg-surface border border-border-subtle rounded-lg px-3 flex-1 sm:w-72">
              <Search size={14} className="text-text-tertiary shrink-0" aria-hidden />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search projects or modules"
                aria-label="Search projects or modules"
                className="bg-transparent flex-1 px-2 py-2 text-sm text-text-primary outline-none focus-visible:shadow-none placeholder:text-text-disabled"
              />
            </div>
          )}
          {state.kind === "ready" && (
            <button type="button" onClick={() => setEditing({ open: true, project: null })} className={primaryButton}>
              <Plus size={15} aria-hidden /> New Project
            </button>
          )}
        </div>
      </div>

      {!allowed || (state.kind === "error" && state.forbidden) ? (
        <Notice title="No access" body="Your role can't view projects. Ask an admin if you need access." />
      ) : state.kind === "loading" ? (
        <section>
          <h2 className="mb-4 text-lg font-semibold text-text-primary tracking-tight">Active Projects</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {Array.from({ length: 6 }, (_, i) => (
              <ProjectCardSkeleton key={i} />
            ))}
          </div>
        </section>
      ) : state.kind === "error" ? (
        <div className="rounded-xl border border-border-subtle bg-bg-surface p-6 flex flex-col items-center text-center gap-3">
          <AlertTriangle size={22} className="text-text-accent" aria-hidden />
          <div>
            <p className="text-sm font-semibold text-text-primary">Couldn’t load projects</p>
            <p className="mt-1 text-[13px] text-text-tertiary break-words">{state.message}</p>
          </div>
          <button type="button" onClick={() => void load()} className={secondaryButton}>
            <RefreshCw size={14} aria-hidden /> Retry
          </button>
        </div>
      ) : projects.length === 0 ? (
        <Notice title="No projects yet" body="Create the first one with New Project." />
      ) : active.length === 0 && inactive.length === 0 ? (
        <Notice title="No matching projects" body={`Nothing matches “${query.trim()}”.`} />
      ) : (
        <div className="space-y-8">
          {active.length > 0 && (
            <section>
              <SectionTitle title="Active Projects" count={active.length} />
              {renderGrid(active)}
            </section>
          )}
          {inactive.length > 0 && (
            <section>
              <SectionTitle title="Inactive Projects" count={inactive.length} />
              {renderGrid(inactive)}
            </section>
          )}
        </div>
      )}

      {isAdmin && deleted && deleted.length > 0 && (
        <section className="mt-8">
          <button
            type="button"
            onClick={() => setShowDeleted((s) => !s)}
            aria-expanded={showDeleted}
            className="flex items-center gap-2 text-sm font-medium text-text-secondary hover:text-text-primary"
          >
            <ChevronRight size={15} aria-hidden className={clsx("transition-transform", showDeleted && "rotate-90")} />
            Recently deleted <span className="text-text-tertiary">({deleted.length})</span>
          </button>
          {showDeleted && (
            <ul className="mt-3 space-y-2">
              {deleted.map((d) => (
                <li
                  key={d.id}
                  className="flex items-center gap-3 rounded-xl border border-border-subtle bg-bg-surface px-4 py-3 opacity-70"
                >
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-text-primary truncate">{d.name}</p>
                    <p className="text-[12px] text-text-tertiary">
                      {credentialCountLabel(d.credentialCount)} · deleted {new Date(d.deletedAt).toLocaleString()}
                      {d.deletedBy ? ` by ${d.deletedBy}` : ""}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void restore(d)}
                    aria-label={`Restore ${d.name}`}
                    className={secondaryButton}
                  >
                    <RotateCcw size={14} aria-hidden /> Restore
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      <ProjectFormModal
        open={editing.open}
        initial={editing.open ? editing.project : null}
        suggestions={tagPool}
        onClose={() => setEditing({ open: false })}
        onSubmit={save}
      />
      {confirmDialog}
    </div>
  );
}

function SectionTitle({ title, count }: { title: string; count: number }) {
  return (
    <h2 className="mb-4 flex items-baseline gap-2 text-lg font-semibold text-text-primary tracking-tight">
      {title}
      <span className="text-sm font-normal text-text-tertiary">({count})</span>
    </h2>
  );
}

function Notice({ title, body }: { title: string; body: string }) {
  return (
    <div className="rounded-xl border border-border-subtle bg-bg-surface p-8 flex flex-col items-center text-center gap-2">
      <FolderKanban size={24} className="text-text-tertiary" aria-hidden />
      <p className="text-sm font-semibold text-text-primary">{title}</p>
      <p className="text-[13px] text-text-tertiary">{body}</p>
    </div>
  );
}
