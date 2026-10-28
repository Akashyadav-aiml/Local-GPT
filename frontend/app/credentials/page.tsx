"use client";

/**
 * Credentials — pick a project to manage its client logins (RDP, MT5
 * manager, CRM…). This page only lists project names and credential counts;
 * values are fetched one credential at a time on the project page. A login
 * for a new client starts here too: New Project creates it and opens it.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, FileLock2, FolderKey, Plus, RefreshCw, SearchX } from "lucide-react";
import { useAuth } from "@/components/AuthGate";
import {
  CredentialProjectCard,
  CredentialProjectCardSkeleton,
} from "@/components/credentials/CredentialProjectCard";
import { ExportDialog } from "@/components/credentials/ExportDialog";
import { primaryButton, secondaryButton } from "@/components/credentials/Modal";
import { ProjectFormModal } from "@/components/credentials/ProjectFormModal";
import { useVault } from "@/components/credentials/VaultProvider";
import { PageHeader, Panel, SearchField, SectionTitle } from "@/components/credentials/ui";
import { notify } from "@/lib/notify";
import {
  apiErrorStatus,
  canAccessCredentials,
  createCredentialProject,
  listCredentialProjects,
  type CredentialProject,
  type ProjectInput,
} from "@/lib/credentials";

type LoadState =
  | { kind: "loading" }
  | { kind: "ready"; projects: CredentialProject[] }
  | { kind: "error"; message: string; forbidden: boolean };

export default function CredentialsPage() {
  const { user } = useAuth();
  const allowed = canAccessCredentials(user?.role);
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [query, setQuery] = useState("");
  const [exporting, setExporting] = useState(false);
  const [creating, setCreating] = useState(false);
  const canExport = !!useVault().status?.canExport;
  const router = useRouter();

  const load = useCallback(async () => {
    setState({ kind: "loading" });
    try {
      const projects = await listCredentialProjects();
      setState({ kind: "ready", projects });
    } catch (e) {
      setState({
        kind: "error",
        forbidden: apiErrorStatus(e) === 403,
        message: e instanceof Error ? e.message : "Request failed",
      });
    }
  }, []);

  useEffect(() => {
    if (allowed) void load();
  }, [allowed, load]);

  const { active, inactive, tagPool } = useMemo(() => {
    const projects = state.kind === "ready" ? state.projects : [];
    const q = query.trim().toLowerCase();
    const shown = (q ? projects.filter((p) => p.name.toLowerCase().includes(q)) : [...projects]).sort(
      (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
    );
    const pool = new Map<string, string>();
    for (const p of projects) for (const t of p.tags) if (!pool.has(t.toLowerCase())) pool.set(t.toLowerCase(), t);
    return {
      active: shown.filter((p) => p.status !== "inactive"),
      inactive: shown.filter((p) => p.status === "inactive"),
      tagPool: [...pool.values()].sort((a, b) => a.localeCompare(b)),
    };
  }, [state, query]);

  // Errors (e.g. 409 name taken) surface inside the modal.
  async function createProject(value: ProjectInput) {
    const created = await createCredentialProject(value);
    setCreating(false);
    notify.success(`Created ${created.name}`, { description: "Add its credentials with Add Credential." });
    router.push(`/credentials/${created.id}`);
  }

  const ready = state.kind === "ready" ? state.projects : null;
  const total = ready?.length ?? 0;
  const stats = ready
    ? [
        { label: "Active", value: ready.filter((p) => p.status !== "inactive").length, accent: true },
        { label: "Credentials", value: ready.reduce((n, p) => n + p.credentialCount, 0) },
        { label: "Inactive", value: ready.filter((p) => p.status === "inactive").length },
      ]
    : undefined;

  return (
    <div className="max-w-7xl mx-auto px-4 md:px-6 lg:px-8 py-6 md:py-10">
      <PageHeader
        eyebrow="Client vault"
        title="Credentials"
        subtitle="Pick a client to open its logins. Values stay encrypted until you expand one."
        stats={total > 0 ? stats : undefined}
        actions={
          <>
            {allowed && total > 0 && (
              <SearchField value={query} onChange={setQuery} placeholder="Search projects" />
            )}
            {canExport && total > 0 && (
              <button type="button" onClick={() => setExporting(true)} className={`${secondaryButton} shrink-0`}>
                <FileLock2 size={15} aria-hidden /> Download PDF
              </button>
            )}
            {state.kind === "ready" && (
              <button type="button" onClick={() => setCreating(true)} className={`${primaryButton} shrink-0`}>
                <Plus size={16} aria-hidden /> New Project
              </button>
            )}
          </>
        }
      />

      {!allowed || (state.kind === "error" && state.forbidden) ? (
        <Panel
          icon={<FolderKey size={22} />}
          title="No access"
          body="Your role can't view credentials. Ask an admin if you need access."
        />
      ) : state.kind === "loading" ? (
        <Section title="Active">
          {Array.from({ length: 6 }, (_, i) => (
            <CredentialProjectCardSkeleton key={i} />
          ))}
        </Section>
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
      ) : total === 0 ? (
        <Panel
          icon={<FolderKey size={22} />}
          title="No projects yet"
          body="Create a project for the client, then add its credentials."
          action={
            <button type="button" onClick={() => setCreating(true)} className={secondaryButton}>
              <Plus size={15} aria-hidden /> New Project
            </button>
          }
        />
      ) : active.length === 0 && inactive.length === 0 ? (
        <Panel icon={<SearchX size={22} />} title="No matching projects" body={`Nothing matches “${query.trim()}”.`} />
      ) : (
        <div className="space-y-10">
          {active.length > 0 && (
            <Section title="Active" count={active.length}>
              {active.map((p) => (
                <CredentialProjectCard key={p.id} project={p} />
              ))}
            </Section>
          )}
          {inactive.length > 0 && (
            <Section title="Inactive" count={inactive.length}>
              {inactive.map((p) => (
                <CredentialProjectCard key={p.id} project={p} />
              ))}
            </Section>
          )}
        </div>
      )}
      <ExportDialog open={exporting} project={null} onClose={() => setExporting(false)} />
      <ProjectFormModal
        open={creating}
        initial={null}
        suggestions={tagPool}
        onClose={() => setCreating(false)}
        onSubmit={createProject}
      />
    </div>
  );
}

function Section({ title, count, children }: { title: string; count?: number; children: React.ReactNode }) {
  return (
    <section>
      <SectionTitle title={title} count={count} />
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4">{children}</div>
    </section>
  );
}
