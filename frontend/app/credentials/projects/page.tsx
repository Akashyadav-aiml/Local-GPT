"use client";

/**
 * Projects — the client list behind Credentials: name, modules, status.
 * Anyone in the vault creates and edits projects; nobody deletes them from
 * the UI. Credentials admins can still restore previously deleted ones.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, FolderKanban, Plus, RefreshCw, SearchX } from "lucide-react";
import { useAuth } from "@/components/AuthGate";
import { useVault } from "@/components/credentials/VaultProvider";
import { primaryButton, secondaryButton } from "@/components/credentials/Modal";
import { ProjectCard, ProjectCardSkeleton } from "@/components/credentials/ProjectCard";
import { ProjectFormModal } from "@/components/credentials/ProjectFormModal";
import {
  DeletedRow,
  DisclosureTitle,
  PageHeader,
  Panel,
  SearchField,
  SectionTitle,
} from "@/components/credentials/ui";
import { notify } from "@/lib/notify";
import {
  apiErrorStatus,
  canAccessCredentials,
  createCredentialProject,
  credentialCountLabel,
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
        />
      ))}
    </div>
  );

  const stats =
    state.kind === "ready" && projects.length > 0
      ? [
          { label: "Projects", value: projects.length, accent: true },
          { label: "Modules", value: tagPool.length },
          { label: "Inactive", value: projects.filter((p) => p.status === "inactive").length },
        ]
      : undefined;

  return (
    <div className="max-w-7xl mx-auto px-4 md:px-6 lg:px-8 py-6 md:py-10">
      <PageHeader
        eyebrow="Client list"
        title="Projects"
        subtitle="Every client, the modules you run for them and whether they're active."
        stats={stats}
        actions={
          <>
            {allowed && projects.length > 0 && (
              <SearchField value={query} onChange={setQuery} placeholder="Search projects or modules" />
            )}
            {state.kind === "ready" && (
              <button type="button" onClick={() => setEditing({ open: true, project: null })} className={`${primaryButton} shrink-0`}>
                <Plus size={16} aria-hidden /> New Project
              </button>
            )}
          </>
        }
      />

      {!allowed || (state.kind === "error" && state.forbidden) ? (
        <Panel
          icon={<FolderKanban size={22} />}
          title="No access"
          body="Your role can't view projects. Ask an admin if you need access."
        />
      ) : state.kind === "loading" ? (
        <section>
          <SectionTitle title="Active" />
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {Array.from({ length: 6 }, (_, i) => (
              <ProjectCardSkeleton key={i} />
            ))}
          </div>
        </section>
      ) : state.kind === "error" ? (
        <Panel
          icon={<AlertTriangle size={22} className="text-text-accent" />}
          title="Couldn’t load projects"
          body={state.message}
          action={
            <button type="button" onClick={() => void load()} className={secondaryButton}>
              <RefreshCw size={14} aria-hidden /> Retry
            </button>
          }
        />
      ) : projects.length === 0 ? (
        <Panel icon={<FolderKanban size={22} />} title="No projects yet" body="Create the first one with New Project." />
      ) : active.length === 0 && inactive.length === 0 ? (
        <Panel icon={<SearchX size={22} />} title="No matching projects" body={`Nothing matches “${query.trim()}”.`} />
      ) : (
        <div className="space-y-10">
          {active.length > 0 && (
            <section>
              <SectionTitle title="Active" count={active.length} />
              {renderGrid(active)}
            </section>
          )}
          {inactive.length > 0 && (
            <section>
              <SectionTitle title="Inactive" count={inactive.length} />
              {renderGrid(inactive)}
            </section>
          )}
        </div>
      )}

      {isAdmin && deleted && deleted.length > 0 && (
        <section className="mt-10">
          <DisclosureTitle
            title="Recently deleted"
            count={deleted.length}
            open={showDeleted}
            onToggle={() => setShowDeleted((s) => !s)}
          />
          {showDeleted && (
            <ul className="mt-4 space-y-2">
              {deleted.map((d) => (
                <DeletedRow
                  key={d.id}
                  title={d.name}
                  meta={`${credentialCountLabel(d.credentialCount)} · deleted ${new Date(d.deletedAt).toLocaleString()}${
                    d.deletedBy ? ` by ${d.deletedBy}` : ""
                  }`}
                  onRestore={() => void restore(d)}
                />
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
    </div>
  );
}
