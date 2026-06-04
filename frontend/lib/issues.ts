// Issues board API client — thin wrappers over /api/issues using the shared
// fetch helpers (lib/api.ts).
import { getJSON, postJSON, patchJSON } from "./api";

export type IssueStatus = "open" | "in_progress" | "solved";

export const ISSUE_STATUSES: IssueStatus[] = ["open", "in_progress", "solved"];

export const ISSUE_STATUS_LABEL: Record<IssueStatus, string> = {
  open: "Open",
  in_progress: "In Progress",
  solved: "Solved",
};

export type IssueComment = {
  id: number;
  issueId: number;
  body: string;
  authorUserId: number;
  authorName: string;
  authorRole: string | null;
  createdAt: number;
};

export type Issue = {
  id: number;
  ref: string;
  title: string;
  description: string;
  status: IssueStatus;
  createdByUserId: number;
  createdByName: string;
  createdAt: number;
  updatedAt: number;
  resolutionMessage: string | null;
  solvedByUserId: number | null;
  solvedByName: string | null;
  solvedAt: number | null;
  commentCount?: number;
};

export type IssueDetail = Issue & { comments: IssueComment[] };

export async function listIssues(status?: IssueStatus | "all"): Promise<Issue[]> {
  const qs = status && status !== "all" ? `?status=${encodeURIComponent(status)}` : "";
  const r = await getJSON<{ issues: Issue[] }>(`/api/issues${qs}`, { noStore: true });
  return r.issues;
}

export async function getIssue(id: number): Promise<IssueDetail> {
  const r = await getJSON<{ issue: IssueDetail }>(`/api/issues/${id}`, { noStore: true });
  return r.issue;
}

export async function createIssue(input: {
  title: string;
  description: string;
}): Promise<Issue> {
  const r = await postJSON<{ issue: Issue }>("/api/issues", input);
  return r.issue;
}

export async function addComment(id: number, body: string): Promise<IssueDetail> {
  const r = await postJSON<{ issue: IssueDetail }>(`/api/issues/${id}/comments`, { body });
  return r.issue;
}

export async function setIssueStatus(
  id: number,
  patch: { status: IssueStatus; resolutionMessage?: string },
): Promise<IssueDetail> {
  const r = await patchJSON<{ issue: IssueDetail }>(`/api/issues/${id}`, patch);
  return r.issue;
}
