"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useAuth } from "@/components/AuthGate";
import {
  listIssues,
  createIssue,
  Issue,
  IssueStatus,
  ISSUE_STATUSES,
  ISSUE_STATUS_LABEL,
} from "@/lib/issues";
import { EmptyState } from "@/components/ui/EmptyState";
import { IssueStatusBadge, formatDate } from "@/components/issues/shared";
import { CircleDot, Plus, RefreshCw, MessageSquare, X, Loader2 } from "lucide-react";

const POLL_MS = 25_000;

export default function IssuesBoard() {
  const { user } = useAuth();
  const [issues, setIssues] = useState<Issue[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [statusFilter, setStatusFilter] = useState<IssueStatus | "all">("all");
  const [showCreate, setShowCreate] = useState(false);
  const filterRef = useRef(statusFilter);
  filterRef.current = statusFilter;

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setIssues(await listIssues(filterRef.current));
    } catch (e: any) {
      setError(e?.body?.error || e?.message || "Failed to load issues");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [statusFilter, refresh]);

  // Poll + refetch on focus (badge/count freshness) without touching the
  // socket/notification systems.
  useEffect(() => {
    const id = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      refresh();
    }, POLL_MS);
    const onVisible = () => {
      if (typeof document !== "undefined" && !document.hidden) refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);

  return (
    <div className="h-full flex flex-col">
      {/* Header */}
      <div className="shrink-0 border-b border-border-subtle bg-bg-surface px-4 md:px-6 py-4">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-text-accent/10 flex items-center justify-center shrink-0">
              <CircleDot size={18} className="text-text-accent" />
            </div>
            <div className="min-w-0">
              <h1 className="text-lg font-semibold text-text-primary tracking-tight">Issues</h1>
              <p className="text-xs text-text-tertiary truncate">
                Internal issue board for the 4XBO Support team
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={refresh}
              title="Refresh"
              aria-label="Refresh issues"
              className="p-2 rounded-lg text-text-tertiary hover:bg-bg-elevated hover:text-text-primary transition-colors"
            >
              <RefreshCw size={16} className={loading ? "animate-spin" : ""} />
            </button>
            <button
              type="button"
              onClick={() => setShowCreate(true)}
              className="inline-flex items-center gap-1.5 bg-text-accent hover:opacity-90 text-bg-base font-semibold px-3 py-2 rounded-lg text-sm transition-opacity"
            >
              <Plus size={15} /> New Issue
            </button>
          </div>
        </div>

        {/* Status filter tabs (everyone) */}
        <div className="mt-3 flex items-center gap-1.5 overflow-x-auto pb-0.5">
          {(["all", ...ISSUE_STATUSES] as const).map((s) => {
            const active = statusFilter === s;
            return (
              <button
                key={s}
                type="button"
                onClick={() => setStatusFilter(s)}
                className={`px-3 py-1.5 rounded-full text-xs font-medium whitespace-nowrap transition-colors border ${
                  active
                    ? "bg-text-accent/10 text-text-accent border-text-accent/30"
                    : "bg-bg-base text-text-secondary border-border-subtle hover:bg-bg-elevated hover:text-text-primary"
                }`}
              >
                {s === "all" ? "All" : ISSUE_STATUS_LABEL[s]}
              </button>
            );
          })}
        </div>
      </div>

      {/* Board */}
      <div className="flex-1 overflow-y-auto bg-bg-base">
        <div className="max-w-5xl mx-auto p-4 md:p-6">
          {error && (
            <div className="text-sm text-text-accent bg-[var(--gold-hover)] border border-border-subtle rounded-lg p-3 mb-4">
              {error}
            </div>
          )}

          {!issues && !error && (
            <div className="grid gap-3 sm:grid-cols-2">
              {[0, 1, 2, 3].map((i) => (
                <div
                  key={i}
                  className="bg-bg-surface rounded-xl border border-border-subtle p-4 animate-pulse"
                >
                  <div className="h-4 w-40 rounded bg-bg-elevated" />
                  <div className="mt-2 h-3 w-24 rounded bg-bg-elevated" />
                  <div className="mt-4 h-3 w-32 rounded bg-bg-elevated" />
                </div>
              ))}
            </div>
          )}

          {issues && issues.length === 0 && (
            <EmptyState
              icon={CircleDot}
              title="No issues"
              description="No issues match this filter. Create one to report a bug, problem, or request."
              action={
                <button
                  type="button"
                  onClick={() => setShowCreate(true)}
                  className="inline-flex items-center gap-1.5 bg-text-accent hover:opacity-90 text-bg-base font-semibold px-3 py-2 rounded-lg text-sm transition-opacity"
                >
                  <Plus size={15} /> New Issue
                </button>
              }
            />
          )}

          {issues && issues.length > 0 && (
            <div className="grid gap-3 sm:grid-cols-2">
              {issues.map((issue) => (
                <IssueCard key={issue.id} issue={issue} />
              ))}
            </div>
          )}
        </div>
      </div>

      {showCreate && (
        <CreateIssueModal
          onClose={() => setShowCreate(false)}
          onCreated={async (created) => {
            setShowCreate(false);
            await refresh();
            // jump straight into the new issue
            window.location.assign(`/issues/${created.id}`);
          }}
        />
      )}
    </div>
  );
}

function IssueCard({ issue }: { issue: Issue }) {
  return (
    <Link
      href={`/issues/${issue.id}`}
      className="block bg-bg-surface rounded-xl border border-border-subtle p-4 hover:border-text-tertiary/40 hover:bg-bg-elevated transition-colors"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[11px] font-mono text-text-tertiary">{issue.ref}</div>
          <div className="font-medium text-text-primary break-words mt-0.5">{issue.title}</div>
        </div>
        <IssueStatusBadge status={issue.status} />
      </div>
      <div className="mt-3 flex items-center justify-between gap-2 text-xs text-text-tertiary">
        <span className="truncate">
          {issue.createdByName} · {formatDate(issue.createdAt)}
        </span>
        <span className="inline-flex items-center gap-1 shrink-0">
          <MessageSquare size={13} />
          {issue.commentCount ?? 0}
        </span>
      </div>
    </Link>
  );
}

function CreateIssueModal({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (issue: Issue) => void;
}) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const canSubmit = title.trim().length > 0 && description.trim().length > 0 && !busy;

  async function submit() {
    if (!canSubmit) return;
    setBusy(true);
    setErr(null);
    try {
      const issue = await createIssue({ title: title.trim(), description: description.trim() });
      onCreated(issue);
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "Failed to create issue");
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-[var(--scrim)]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-issue-title"
      onClick={onClose}
    >
      <div
        className="w-full sm:max-w-lg bg-bg-surface border border-border-subtle rounded-t-2xl sm:rounded-xl shadow-2xl p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-4">
          <h2 id="create-issue-title" className="text-lg font-semibold text-text-primary">
            New Issue
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-md text-text-tertiary hover:bg-bg-elevated hover:text-text-primary transition-colors"
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>

        {err && (
          <div className="text-sm text-text-accent bg-[var(--gold-hover)] border border-border-subtle rounded-lg p-3 mb-3">
            {err}
          </div>
        )}

        <label className="block text-xs font-medium text-text-secondary mb-1">Title</label>
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          maxLength={200}
          placeholder="Short summary of the issue"
          className="w-full bg-bg-base border border-border-subtle rounded-lg px-3 py-2 text-sm text-text-primary outline-none focus:border-text-accent/50 placeholder:text-text-disabled mb-4"
        />

        <label className="block text-xs font-medium text-text-secondary mb-1">Description</label>
        <textarea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          maxLength={5000}
          rows={5}
          placeholder="Describe the bug / problem / request and any steps to reproduce."
          className="w-full bg-bg-base border border-border-subtle rounded-lg px-3 py-2 text-sm text-text-primary outline-none focus:border-text-accent/50 placeholder:text-text-disabled resize-y"
        />

        <div className="flex justify-end gap-2 mt-5">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-lg text-sm font-medium border border-border-subtle text-text-secondary hover:bg-bg-elevated hover:text-text-primary transition-colors"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={!canSubmit}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-semibold bg-text-accent text-bg-base hover:opacity-90 transition-opacity disabled:opacity-50"
          >
            {busy && <Loader2 size={14} className="animate-spin" />}
            {busy ? "Creating…" : "Create Issue"}
          </button>
        </div>
      </div>
    </div>
  );
}
