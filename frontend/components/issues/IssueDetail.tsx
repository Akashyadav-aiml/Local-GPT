"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { useAuth } from "@/components/AuthGate";
import {
  getIssue,
  addComment,
  setIssueStatus,
  IssueDetail as IssueDetailT,
  IssueStatus,
  ISSUE_STATUSES,
  ISSUE_STATUS_LABEL,
} from "@/lib/issues";
import { IssueStatusBadge, formatDate, initials } from "@/components/issues/shared";
import {
  ChevronLeft,
  Loader2,
  Send,
  CheckCircle2,
  Save,
  Pencil,
} from "lucide-react";

export default function IssueDetail({ issueId }: { issueId: number }) {
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";

  const [issue, setIssue] = useState<IssueDetailT | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [comment, setComment] = useState("");
  const [sending, setSending] = useState(false);

  // Admin controls
  const [statusSel, setStatusSel] = useState<IssueStatus>("open");
  const [resolution, setResolution] = useState("");
  const [busy, setBusy] = useState(false);
  // A solved issue keeps its form hidden behind an Edit toggle so the admin
  // sees the resolution exactly as saved and only changes it deliberately.
  const [editing, setEditing] = useState(false);

  async function load() {
    setError(null);
    try {
      const i = await getIssue(issueId);
      setIssue(i);
      setStatusSel(i.status);
      setResolution(i.resolutionMessage || "");
    } catch (e: any) {
      setError(e?.body?.error || e?.message || "Failed to load issue");
    }
  }

  useEffect(() => {
    load();
    // light poll so a new comment from a teammate appears without reload
    const id = setInterval(() => {
      if (typeof document !== "undefined" && !document.hidden) load();
    }, 20_000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [issueId]);

  async function submitComment() {
    const body = comment.trim();
    if (!body || sending) return;
    setSending(true);
    setError(null);
    try {
      const updated = await addComment(issueId, body);
      setIssue(updated);
      setComment("");
    } catch (e: any) {
      setError(e?.body?.error || e?.message || "Failed to add comment");
    } finally {
      setSending(false);
    }
  }

  // Single save path for every admin status/resolution change — including
  // reopening (switch status back to Open). Resolution only applies when the
  // chosen status is "solved"; the backend clears it for any other status.
  async function save() {
    setBusy(true);
    setError(null);
    try {
      const updated = await setIssueStatus(issueId, {
        status: statusSel,
        resolutionMessage:
          statusSel === "solved" ? resolution.trim() || undefined : undefined,
      });
      setIssue(updated);
      setStatusSel(updated.status);
      setResolution(updated.resolutionMessage || "");
      setEditing(false);
    } catch (e: any) {
      setError(e?.body?.error || e?.message || "Update failed");
    } finally {
      setBusy(false);
    }
  }

  function startEdit() {
    if (!issue) return;
    setStatusSel(issue.status);
    setResolution(issue.resolutionMessage || "");
    setEditing(true);
  }

  function cancelEdit() {
    if (!issue) return;
    setStatusSel(issue.status);
    setResolution(issue.resolutionMessage || "");
    setEditing(false);
  }

  return (
    <div className="h-full flex flex-col bg-bg-base">
      {/* Header */}
      <div className="shrink-0 flex items-center gap-2 px-4 md:px-6 h-14 border-b border-border-subtle bg-bg-surface">
        <Link
          href="/issues"
          className="p-1.5 rounded-md text-text-tertiary hover:bg-bg-elevated hover:text-text-primary transition-colors"
          aria-label="Back to issues"
        >
          <ChevronLeft size={20} />
        </Link>
        <div className="text-xs font-mono text-text-tertiary">
          {issue?.ref ?? `#${issueId}`}
        </div>
        {issue && (
          <div className="ml-auto">
            <IssueStatusBadge status={issue.status} />
          </div>
        )}
      </div>

      <div className="flex-1 overflow-y-auto">
        <div className="max-w-3xl mx-auto px-4 md:px-6 py-5">
          {error && (
            <div className="text-sm text-text-accent bg-[var(--gold-hover)] border border-border-subtle rounded-lg p-3 mb-4">
              {error}
            </div>
          )}

          {!issue && !error && (
            <div className="flex items-center justify-center py-16 text-text-tertiary">
              <Loader2 size={20} className="animate-spin" />
            </div>
          )}

          {issue && (
            <>
              <h1 className="text-xl font-semibold text-text-primary tracking-tight break-words">
                {issue.title}
              </h1>
              <div className="mt-1.5 text-xs text-text-tertiary">
                Created by{" "}
                <span className="text-text-secondary font-medium">{issue.createdByName}</span> ·{" "}
                {formatDate(issue.createdAt)}
              </div>

              <div className="mt-4 bg-bg-surface border border-border-subtle rounded-xl p-4 text-sm text-text-secondary whitespace-pre-wrap break-words leading-relaxed">
                {issue.description}
              </div>

              {/* Solved banner */}
              {issue.status === "solved" && (
                <div className="mt-4 bg-status-online/10 border border-status-online/30 rounded-xl p-4">
                  <div className="flex items-center gap-2 text-status-online font-semibold text-sm">
                    <CheckCircle2 size={16} /> Solved
                  </div>
                  {issue.resolutionMessage && (
                    <div className="mt-1.5 text-sm text-text-primary whitespace-pre-wrap break-words leading-relaxed">
                      {issue.resolutionMessage}
                    </div>
                  )}
                  <div className="mt-2 text-xs text-text-tertiary">
                    {issue.solvedByName ? `by ${issue.solvedByName}` : ""}
                    {issue.solvedAt ? ` · ${formatDate(issue.solvedAt)}` : ""}
                  </div>
                </div>
              )}

              {/* Admin controls */}
              {isAdmin && (
                <div className="mt-5 bg-bg-surface border border-border-subtle rounded-xl p-4 space-y-3">
                  <div className="text-xs font-semibold uppercase tracking-wider text-text-tertiary">
                    Admin controls
                  </div>
                  {issue.status === "solved" && !editing ? (
                    <button
                      type="button"
                      onClick={startEdit}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-medium border border-border-subtle text-text-secondary hover:bg-bg-elevated hover:text-text-primary transition-colors"
                    >
                      <Pencil size={15} />
                      Edit
                    </button>
                  ) : (
                    <>
                      <div className="sm:w-48">
                        <label className="block text-xs font-medium text-text-secondary mb-1">
                          Status
                        </label>
                        <select
                          value={statusSel}
                          onChange={(e) => setStatusSel(e.target.value as IssueStatus)}
                          className="w-full bg-bg-base border border-border-subtle rounded-lg px-3 py-2 text-sm text-text-primary outline-none focus:border-text-accent/50"
                        >
                          {ISSUE_STATUSES.map((s) => (
                            <option key={s} value={s}>
                              {ISSUE_STATUS_LABEL[s]}
                            </option>
                          ))}
                        </select>
                      </div>

                      {statusSel === "solved" && (
                        <div>
                          <label className="block text-xs font-medium text-text-secondary mb-1">
                            Resolution message <span className="text-text-disabled">(optional)</span>
                          </label>
                          <textarea
                            value={resolution}
                            onChange={(e) => setResolution(e.target.value)}
                            rows={2}
                            maxLength={5000}
                            placeholder="e.g. Fixed in build 1.3.1. Please update your app."
                            className="w-full bg-bg-base border border-border-subtle rounded-lg px-3 py-2 text-sm text-text-primary outline-none focus:border-text-accent/50 placeholder:text-text-disabled resize-y"
                          />
                        </div>
                      )}

                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={save}
                          disabled={busy}
                          className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-semibold text-bg-base hover:opacity-90 transition-opacity disabled:opacity-50 ${
                            statusSel === "solved" && issue.status !== "solved"
                              ? "bg-status-online"
                              : "bg-text-accent"
                          }`}
                        >
                          {busy ? (
                            <Loader2 size={14} className="animate-spin" />
                          ) : statusSel === "solved" && issue.status !== "solved" ? (
                            <CheckCircle2 size={15} />
                          ) : (
                            <Save size={15} />
                          )}
                          {statusSel === "solved" && issue.status !== "solved"
                            ? "Mark Solved"
                            : "Save Changes"}
                        </button>
                        {editing && (
                          <button
                            type="button"
                            onClick={cancelEdit}
                            disabled={busy}
                            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-medium border border-border-subtle text-text-secondary hover:bg-bg-elevated hover:text-text-primary transition-colors disabled:opacity-50"
                          >
                            Cancel
                          </button>
                        )}
                      </div>
                    </>
                  )}
                </div>
              )}

              {/* Comments thread */}
              <div className="mt-7">
                <div className="text-xs font-semibold uppercase tracking-wider text-text-tertiary mb-3">
                  Comments ({issue.comments.length})
                </div>
                <div className="space-y-3">
                  {issue.comments.length === 0 && (
                    <div className="text-sm text-text-tertiary italic">No comments yet.</div>
                  )}
                  {issue.comments.map((c) => (
                    <div key={c.id} className="flex items-start gap-3">
                      <div className="mt-0.5 w-8 h-8 rounded-full bg-bg-elevated text-text-secondary text-xs font-semibold flex items-center justify-center shrink-0">
                        {initials(c.authorName)}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-medium text-text-primary">
                            {c.authorName}
                          </span>
                          {c.authorRole === "admin" && (
                            <span className="text-[10px] font-semibold uppercase tracking-wide text-text-accent bg-text-accent/10 px-1.5 py-0.5 rounded">
                              Admin
                            </span>
                          )}
                          <span className="text-xs text-text-tertiary">
                            {formatDate(c.createdAt)}
                          </span>
                        </div>
                        <div className="mt-1 bg-bg-surface border border-border-subtle rounded-lg px-3 py-2 text-sm text-text-secondary whitespace-pre-wrap break-words leading-relaxed">
                          {c.body}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>

                {/* Add comment (everyone) */}
                <div className="mt-4 flex items-end gap-2">
                  <textarea
                    value={comment}
                    onChange={(e) => setComment(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                        e.preventDefault();
                        submitComment();
                      }
                    }}
                    rows={2}
                    maxLength={5000}
                    placeholder="Write a comment…  (Ctrl/⌘+Enter to send)"
                    className="flex-1 bg-bg-base border border-border-subtle rounded-lg px-3 py-2 text-sm text-text-primary outline-none focus:border-text-accent/50 placeholder:text-text-disabled resize-y"
                  />
                  <button
                    type="button"
                    onClick={submitComment}
                    disabled={!comment.trim() || sending}
                    className="inline-flex items-center gap-1.5 px-3 py-2.5 rounded-lg text-sm font-semibold bg-text-accent text-bg-base hover:opacity-90 transition-opacity disabled:opacity-50 shrink-0"
                    aria-label="Send comment"
                  >
                    {sending ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
