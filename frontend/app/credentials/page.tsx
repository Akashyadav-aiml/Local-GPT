"use client";

/**
 * Credentials — pick a project to manage its client logins (RDP, MT5
 * manager, CRM…). This page only lists project names and credential counts;
 * values are fetched one credential at a time on the project page. Projects
 * are created on the Projects page, not here.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { AlertTriangle, FileLock2, FolderKanban, FolderKey, RefreshCw, Search } from "lucide-react";
import { useAuth } from "@/components/AuthGate";
import {
  CredentialProjectCard,
  CredentialProjectCardSkeleton,
} from "@/components/credentials/CredentialProjectCard";
import { ExportDialog } from "@/components/credentials/ExportDialog";
import { secondaryButton } from "@/components/credentials/Modal";
import { useVault } from "@/components/credentials/VaultProvider";
import {
  apiErrorStatus,
  canAccessCredentials,
  listCredentialProjects,
  type CredentialProject,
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
  const canExport = !!useVault().status?.canExport;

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

  const { active, inactive } = useMemo(() => {
    const projects = state.kind === "ready" ? state.projects : [];
    const q = query.trim().toLowerCase();
    const shown = (q ? projects.filter((p) => p.name.toLowerCase().includes(q)) : [...projects]).sort(
      (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
    );
    return {
      active: shown.filter((p) => p.status !== "inactive"),
      inactive: shown.filter((p) => p.status === "inactive"),
    };
  }, [state, query]);

  const total = state.kind === "ready" ? state.projects.length : 0;

  return (
    <div className="max-w-7xl mx-auto px-4 md:px-6 lg:px-8 py-6 md:py-8">
      <div className="flex items-end justify-between mb-6 gap-3 flex-wrap">
        <div>
          <h1 className="text-2xl font-semibold text-text-primary tracking-tight">Credentials</h1>
          <p className="text-sm text-text-tertiary mt-1">Select a project to manage its credentials</p>
        </div>
        <div className="flex items-center gap-2 w-full sm:w-auto">
          {allowed && total > 0 && (
            <div className="flex items-center bg-bg-surface border border-border-subtle rounded-lg px-3 flex-1 min-w-0 sm:w-72">
              <Search size={14} className="text-text-tertiary shrink-0" aria-hidden />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search projects"
                aria-label="Search projects"
                className="bg-transparent flex-1 min-w-0 w-full px-2 py-2 text-sm text-text-primary outline-none focus-visible:shadow-none placeholder:text-text-disabled"
              />
            </div>
          )}
          {canExport && total > 0 && (
            <button
              type="button"
              onClick={() => setExporting(true)}
              aria-label="Download PDF"
              className={`${secondaryButton} h-10 shrink-0 whitespace-nowrap`}
            >
              <FileLock2 size={15} aria-hidden />
              <span className="sm:hidden">PDF</span>
              <span className="hidden sm:inline">Download PDF</span>
            </button>
          )}
        </div>
      </div>

      {!allowed || (state.kind === "error" && state.forbidden) ? (
        <Notice
          title="No access"
          body="Your role can't view credentials. Ask an admin if you need access."
        />
      ) : state.kind === "loading" ? (
        <Section title="Active Projects">
          {Array.from({ length: 9 }, (_, i) => (
            <CredentialProjectCardSkeleton key={i} />
          ))}
        </Section>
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
      ) : total === 0 ? (
        <Notice
          title="No projects yet"
          body="Create a project for the client on the Projects page, then add its credentials here."
          action={
            <Link href="/credentials/projects" className={secondaryButton}>
              <FolderKanban size={14} aria-hidden /> Go to Projects
            </Link>
          }
        />
      ) : active.length === 0 && inactive.length === 0 ? (
        <Notice title="No matching projects" body={`Nothing matches “${query.trim()}”.`} />
      ) : (
        <div className="space-y-8">
          {active.length > 0 && (
            <Section title="Active Projects" count={active.length}>
              {active.map((p) => (
                <CredentialProjectCard key={p.id} project={p} />
              ))}
            </Section>
          )}
          {inactive.length > 0 && (
            <Section title="Inactive Projects" count={inactive.length}>
              {inactive.map((p) => (
                <CredentialProjectCard key={p.id} project={p} />
              ))}
            </Section>
          )}
        </div>
      )}
      <ExportDialog open={exporting} project={null} onClose={() => setExporting(false)} />
    </div>
  );
}

function Section({
  title,
  count,
  children,
}: {
  title: string;
  count?: number;
  children: React.ReactNode;
}) {
  return (
    <section>
      <h2 className="mb-4 flex items-baseline gap-2 text-lg font-semibold text-text-primary tracking-tight">
        {title}
        {count !== undefined && (
          <span className="text-sm font-normal text-text-tertiary">({count})</span>
        )}
      </h2>
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4">{children}</div>
    </section>
  );
}

function Notice({ title, body, action }: { title: string; body: string; action?: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-border-subtle bg-bg-surface p-8 flex flex-col items-center text-center gap-2">
      <FolderKey size={24} className="text-text-tertiary" aria-hidden />
      <p className="text-sm font-semibold text-text-primary">{title}</p>
      <p className="text-[13px] text-text-tertiary">{body}</p>
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}
