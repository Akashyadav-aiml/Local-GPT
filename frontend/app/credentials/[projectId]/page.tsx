"use client";

/**
 * One project's credentials. The list carries summaries and field counts
 * only; each row fetches its own values when expanded, copied or edited.
 */

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import {
  AlertTriangle,
  ArrowLeft,
  ChevronRight,
  FileLock2,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
} from "lucide-react";
import clsx from "clsx";
import { useAuth } from "@/components/AuthGate";
import { useConfirm } from "@/components/ConfirmDialog";
import { CredentialAccordionItem } from "@/components/credentials/CredentialAccordionItem";
import { CredentialFormModal } from "@/components/credentials/CredentialFormModal";
import { ProjectFormModal } from "@/components/credentials/ProjectFormModal";
import { ProjectTags } from "@/components/credentials/ProjectTags";
import { ExportDialog } from "@/components/credentials/ExportDialog";
import { primaryButton, secondaryButton } from "@/components/credentials/Modal";
import { useVault } from "@/components/credentials/VaultProvider";
import { notify } from "@/lib/notify";
import {
  apiErrorStatus,
  canAccessCredentials,
  createCredential,
  credentialCountLabel,
  deleteCredential,
  deleteCredentialProject,
  getCredential,
  getCredentialProject,
  listDeletedCredentials,
  restoreCredential,
  updateCredential,
  updateCredentialProject,
  type CredentialInput,
  type CredentialSummary,
  type DeletedCredential,
  type ProjectDetails,
  type ProjectInput,
} from "@/lib/credentials";

type LoadState =
  | { kind: "loading" }
  | { kind: "ready"; project: ProjectDetails; credentials: CredentialSummary[] }
  | { kind: "error"; message: string; status: number | undefined };

type FormState =
  | { open: false }
  | { open: true; mode: "add"; initial: null }
  | { open: true; mode: "edit"; id: number; initial: CredentialInput };

export default function CredentialProjectPage() {
  const params = useParams<{ projectId: string }>();
  const projectId = Number(params?.projectId);
  const router = useRouter();
  const { user } = useAuth();
  const allowed = canAccessCredentials(user?.role);
  // Credentials admin (vault role), not the portal role.
  const isAdmin = useVault().status?.role === "admin";

  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [form, setForm] = useState<FormState>({ open: false });
  const [projectFormOpen, setProjectFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [deleted, setDeleted] = useState<DeletedCredential[] | null>(null);
  const [showDeleted, setShowDeleted] = useState(false);
  const [confirm, confirmDialog] = useConfirm();
  const [exporting, setExporting] = useState(false);
  const canExport = !!useVault().status?.canExport;

  const load = useCallback(async () => {
    if (!Number.isInteger(projectId) || projectId <= 0) {
      setState({ kind: "error", message: "Project not found", status: 404 });
      return;
    }
    try {
      const { project, credentials } = await getCredentialProject(projectId);
      setState({ kind: "ready", project, credentials });
    } catch (e) {
      setState({
        kind: "error",
        status: apiErrorStatus(e),
        message: e instanceof Error ? e.message : "Request failed",
      });
    }
  }, [projectId]);

  const loadDeleted = useCallback(async () => {
    if (!isAdmin) return;
    try {
      setDeleted(await listDeletedCredentials(projectId));
    } catch {
      setDeleted([]);
    }
  }, [isAdmin, projectId]);

  useEffect(() => {
    if (!allowed) return;
    void load();
    void loadDeleted();
  }, [allowed, load, loadDeleted]);

  async function openEdit(item: CredentialSummary) {
    if (editingId !== null) return;
    setEditingId(item.id);
    try {
      const c = await getCredential(item.id);
      setForm({
        open: true,
        mode: "edit",
        id: c.id,
        initial: { summary: c.summary, fields: c.fields.map(({ name, value, isSecret }) => ({ name, value, isSecret })) },
      });
    } catch (e) {
      notify.error("Couldn’t open credential", { description: e instanceof Error ? e.message : undefined });
    } finally {
      setEditingId(null);
    }
  }

  async function saveCredential(input: CredentialInput) {
    if (!form.open) return;
    if (form.mode === "add") {
      await createCredential(projectId, input);
      notify.success("Credential added");
    } else {
      await updateCredential(form.id, input);
      notify.success("Changes saved");
    }
    setForm({ open: false });
    await load();
  }

  async function remove(item: CredentialSummary) {
    const ok = await confirm({
      title: `Delete ‘${item.summary}’?`,
      body: "It disappears for everyone. An admin can restore it from Recently deleted.",
      confirmLabel: "Delete",
    });
    if (!ok) return;
    try {
      await deleteCredential(item.id);
      notify.success("Credential deleted");
      await Promise.all([load(), loadDeleted()]);
    } catch (e) {
      notify.error("Couldn’t delete", { description: e instanceof Error ? e.message : undefined });
    }
  }

  async function restore(item: DeletedCredential) {
    try {
      await restoreCredential(item.id);
      notify.success(`Restored ‘${item.summary}’`);
      await Promise.all([load(), loadDeleted()]);
    } catch (e) {
      notify.error("Couldn’t restore", { description: e instanceof Error ? e.message : undefined });
    }
  }

  async function saveProject(value: ProjectInput) {
    await updateCredentialProject(projectId, value);
    notify.success("Project updated");
    setProjectFormOpen(false);
    await load();
  }

  async function removeProject(project: ProjectDetails, credentialCount: number) {
    const ok = await confirm({
      title: `Delete ‘${project.name}’?`,
      body:
        credentialCount > 0
          ? `Its ${credentialCountLabel(credentialCount)} disappear for everyone too. An admin can restore the project from Recently deleted on the Projects page.`
          : "It disappears for everyone. An admin can restore it from Recently deleted on the Projects page.",
      confirmLabel: "Delete",
    });
    if (!ok) return;
    try {
      await deleteCredentialProject(project.id);
      notify.success(`Deleted ${project.name}`);
      router.push("/credentials/projects");
    } catch (e) {
      notify.error("Couldn’t delete project", { description: e instanceof Error ? e.message : undefined });
    }
  }

  if (!allowed || (state.kind === "error" && state.status === 403)) {
    return (
      <Shell>
        <Notice icon={<KeyRound size={24} />} title="No access" body="Your role can't view credentials. Ask an admin if you need access." />
      </Shell>
    );
  }

  if (state.kind === "error") {
    const missing = state.status === 404;
    return (
      <Shell>
        <BackLink />
        <div className="rounded-xl border border-border-subtle bg-bg-surface p-6 flex flex-col items-center text-center gap-3">
          <AlertTriangle size={22} className="text-text-accent" aria-hidden />
          <div>
            <p className="text-sm font-semibold text-text-primary">
              {missing ? "Project not found" : "Couldn’t load credentials"}
            </p>
            {!missing && <p className="mt-1 text-[13px] text-text-tertiary break-words">{state.message}</p>}
          </div>
          {missing ? (
            <button type="button" onClick={() => router.push("/credentials")} className={secondaryButton}>
              All projects
            </button>
          ) : (
            <button type="button" onClick={() => void load()} className={secondaryButton}>
              <RefreshCw size={14} aria-hidden /> Retry
            </button>
          )}
        </div>
      </Shell>
    );
  }

  const ready = state.kind === "ready" ? state : null;
  const inactive = ready?.project.status === "inactive";

  return (
    <Shell>
      <div className="flex items-start justify-between gap-3 flex-wrap mb-6">
        <div className="flex items-start gap-3 min-w-0">
          <BackLink />
          <div className="min-w-0">
            {ready ? (
              <h1 className="text-2xl font-semibold text-text-primary tracking-tight break-words flex items-center gap-2 flex-wrap">
                {ready.project.name}
                {inactive && (
                  <span className="text-[11px] font-medium uppercase tracking-eyebrow text-text-tertiary border border-border-subtle rounded px-1.5 py-0.5">
                    Inactive
                  </span>
                )}
              </h1>
            ) : (
              <div className="h-7 w-48 rounded bg-bg-elevated animate-pulse" aria-hidden />
            )}
            <p className="text-sm text-text-tertiary mt-1">Manage credentials for this project</p>
            {ready && <ProjectTags tags={ready.project.tags} className="mt-2" />}
          </div>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {canExport && ready && (
            <button type="button" onClick={() => setExporting(true)} className={secondaryButton}>
              <FileLock2 size={14} aria-hidden /> Download PDF
            </button>
          )}
          {ready && (
            <button type="button" onClick={() => setProjectFormOpen(true)} className={secondaryButton}>
              <Pencil size={14} aria-hidden /> Edit project
            </button>
          )}
          {ready && (
            <button
              type="button"
              onClick={() => void removeProject(ready.project, ready.credentials.length)}
              className={secondaryButton}
            >
              <Trash2 size={14} aria-hidden /> Delete project
            </button>
          )}
          <button
            type="button"
            onClick={() => setForm({ open: true, mode: "add", initial: null })}
            disabled={!ready}
            className={primaryButton}
          >
            <Plus size={15} aria-hidden /> Add Credential
          </button>
        </div>
      </div>

      {!ready ? (
        <ul className="space-y-2" aria-label="Loading credentials">
          {Array.from({ length: 4 }, (_, i) => (
            <li key={i} className="h-[52px] rounded-xl border border-border-subtle bg-bg-surface animate-pulse" />
          ))}
        </ul>
      ) : ready.credentials.length === 0 ? (
        <Notice
          icon={<KeyRound size={24} />}
          title="No credentials yet"
          body="Add the first login for this project with Add Credential."
        />
      ) : (
        <ul className={clsx("space-y-2", editingId !== null && "cursor-progress")}>
          {ready.credentials.map((c) => (
            <CredentialAccordionItem
              key={`${c.id}:${c.updatedAt}`}
              item={c}
              onEdit={(item) => void openEdit(item)}
              onDelete={(item) => void remove(item)}
            />
          ))}
        </ul>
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
                    <p className="text-sm font-medium text-text-primary truncate">{d.summary}</p>
                    <p className="text-[12px] text-text-tertiary">
                      {d.fieldCount} {d.fieldCount === 1 ? "field" : "fields"} · deleted{" "}
                      {new Date(d.deletedAt).toLocaleString()}
                      {d.deletedBy ? ` by ${d.deletedBy}` : ""}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void restore(d)}
                    aria-label={`Restore ${d.summary}`}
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

      <CredentialFormModal
        open={form.open}
        mode={form.open ? form.mode : "add"}
        initial={form.open ? form.initial : null}
        onClose={() => setForm({ open: false })}
        onSubmit={saveCredential}
      />
      {ready && (
        <ProjectFormModal
          open={projectFormOpen}
          initial={ready.project}
          onClose={() => setProjectFormOpen(false)}
          onSubmit={saveProject}
        />
      )}
      {ready && (
        <ExportDialog
          open={exporting}
          project={{ id: ready.project.id, name: ready.project.name }}
          onClose={() => setExporting(false)}
        />
      )}
      {confirmDialog}
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return <div className="max-w-5xl mx-auto px-4 md:px-6 lg:px-8 py-6 md:py-8">{children}</div>;
}

function BackLink() {
  return (
    <Link
      href="/credentials"
      aria-label="Back to projects"
      className="mt-0.5 shrink-0 p-1.5 rounded-md text-text-secondary hover:bg-bg-elevated hover:text-text-primary transition-colors"
    >
      <ArrowLeft size={20} />
    </Link>
  );
}

function Notice({ icon, title, body }: { icon: React.ReactNode; title: string; body: string }) {
  return (
    <div className="rounded-xl border border-border-subtle bg-bg-surface p-8 flex flex-col items-center text-center gap-2">
      <span className="text-text-tertiary" aria-hidden>
        {icon}
      </span>
      <p className="text-sm font-semibold text-text-primary">{title}</p>
      <p className="text-[13px] text-text-tertiary">{body}</p>
    </div>
  );
}
