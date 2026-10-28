"use client";

/**
 * One project's credentials. The list carries summaries and field counts
 * only; each row fetches its own values when expanded, copied or edited.
 */

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { AlertTriangle, ArrowLeft, FileLock2, KeyRound, Pencil, Plus, RefreshCw, SearchX } from "lucide-react";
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
import {
  DeletedRow,
  DisclosureTitle,
  PageHeader,
  Panel,
  ProjectMonogram,
  SectionTitle,
  StatusPill,
} from "@/components/credentials/ui";
import { notify } from "@/lib/notify";
import {
  apiErrorStatus,
  canAccessCredentials,
  createCredential,
  deleteCredential,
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

  if (!allowed || (state.kind === "error" && state.status === 403)) {
    return (
      <Shell>
        <Panel icon={<KeyRound size={22} />} title="No access" body="Your role can't view credentials. Ask an admin if you need access." />
      </Shell>
    );
  }

  if (state.kind === "error") {
    const missing = state.status === 404;
    return (
      <Shell>
        <div className="mb-6">
          <BackLink />
        </div>
        <Panel
          icon={missing ? <SearchX size={22} /> : <AlertTriangle size={22} className="text-text-accent" />}
          title={missing ? "Project not found" : "Couldn’t load credentials"}
          body={missing ? undefined : state.message}
          action={
            missing ? (
              <button type="button" onClick={() => router.push("/credentials")} className={secondaryButton}>
                All projects
              </button>
            ) : (
              <button type="button" onClick={() => void load()} className={secondaryButton}>
                <RefreshCw size={14} aria-hidden /> Retry
              </button>
            )
          }
        />
      </Shell>
    );
  }

  const ready = state.kind === "ready" ? state : null;
  const inactive = ready?.project.status === "inactive";
  const lastChange = ready?.credentials.reduce((t, c) => Math.max(t, c.updatedAt), 0) ?? 0;

  return (
    <Shell>
      <PageHeader
        eyebrow="Project"
        leading={
          <>
            <BackLink />
            {ready && (
              <span className="hidden sm:block">
                <ProjectMonogram name={ready.project.name} size="lg" />
              </span>
            )}
          </>
        }
        title={ready ? ready.project.name : <span className="block h-10 w-56 rounded-lg bg-bg-elevated animate-pulse" aria-hidden />}
        badge={ready && <StatusPill inactive={inactive} />}
        stats={
          ready
            ? [
                { label: "Credentials", value: ready.credentials.length, accent: true },
                { label: "Fields", value: ready.credentials.reduce((n, c) => n + c.fieldCount, 0) },
                {
                  label: "Last change",
                  value: lastChange
                    ? new Date(lastChange).toLocaleDateString(undefined, { day: "numeric", month: "short" })
                    : "—",
                },
              ]
            : undefined
        }
        actions={
          <>
            {canExport && ready && (
              <button type="button" onClick={() => setExporting(true)} className={secondaryButton}>
                <FileLock2 size={15} aria-hidden /> Download PDF
              </button>
            )}
            {ready && (
              <button type="button" onClick={() => setProjectFormOpen(true)} className={secondaryButton}>
                <Pencil size={15} aria-hidden /> Edit project
              </button>
            )}
            <button
              type="button"
              onClick={() => setForm({ open: true, mode: "add", initial: null })}
              disabled={!ready}
              className={primaryButton}
            >
              <Plus size={16} aria-hidden /> Add Credential
            </button>
          </>
        }
      >
        {ready && ready.project.tags.length > 0 && <ProjectTags tags={ready.project.tags} className="mt-3" />}
      </PageHeader>

      {!ready ? (
        <ul className="space-y-3" aria-label="Loading credentials">
          {Array.from({ length: 4 }, (_, i) => (
            <li key={i} className="h-[72px] rounded-2xl border border-border-subtle bg-bg-surface animate-pulse" />
          ))}
        </ul>
      ) : ready.credentials.length === 0 ? (
        <Panel
          icon={<KeyRound size={22} />}
          title="No credentials yet"
          body="Add the first login for this project with Add Credential."
        />
      ) : (
        <section>
          <SectionTitle title="Logins" count={ready.credentials.length} />
          <ul className={clsx("space-y-3", editingId !== null && "cursor-progress")}>
            {ready.credentials.map((c) => (
              <CredentialAccordionItem
                key={`${c.id}:${c.updatedAt}`}
                item={c}
                onEdit={(item) => void openEdit(item)}
                onDelete={(item) => void remove(item)}
              />
            ))}
          </ul>
        </section>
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
                  title={d.summary}
                  meta={`${d.fieldCount} ${d.fieldCount === 1 ? "field" : "fields"} · deleted ${new Date(
                    d.deletedAt,
                  ).toLocaleString()}${d.deletedBy ? ` by ${d.deletedBy}` : ""}`}
                  onRestore={() => void restore(d)}
                />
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
  return <div className="max-w-5xl mx-auto px-4 md:px-6 lg:px-8 py-6 md:py-10">{children}</div>;
}

function BackLink() {
  return (
    <Link
      href="/credentials"
      aria-label="Back to projects"
      className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-border-subtle text-text-secondary transition-colors hover:bg-bg-elevated hover:text-text-primary"
    >
      <ArrowLeft size={18} />
    </Link>
  );
}
