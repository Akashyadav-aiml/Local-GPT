// Development board (/development) API client: thin wrappers over /api/development.
// The status list is duplicated in backend/src/development/db.js; change both.
import { getJSON, postJSON, patchJSON, deleteJSON } from "./api";

export const TASK_STATUSES = ["todo", "in_progress", "testing", "done"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const TASK_STATUS_LABEL: Record<TaskStatus, string> = {
  todo: "To do",
  in_progress: "In progress",
  testing: "Testing",
  done: "Done",
};

export const TASK_TITLE_MAX = 200;
export const TASK_DESCRIPTION_MAX = 5000;
export const PROJECT_NAME_MAX = 40;

export type MobileTask = {
  id: number;
  ref: string;
  title: string;
  description: string;
  status: TaskStatus;
  projectId: number | null;
  projectName: string | null;
  assigneeUserId: number | null;
  assigneeName: string | null;
  createdByUserId: number | null;
  createdByName: string;
  createdAt: number;
  updatedAt: number;
};

/** A grouping the board's users made themselves (the filter chips). */
export type MobileProject = { id: number; name: string };

export type TaskInput = {
  title: string;
  description: string;
  status: TaskStatus;
  projectId: number | null;
  assigneeUserId: number | null;
};

export function getMobileBoard(): Promise<{ tasks: MobileTask[]; projects: MobileProject[] }> {
  return getJSON("/api/development", { noStore: true });
}

export async function createMobileTask(input: TaskInput): Promise<MobileTask> {
  const r = await postJSON<{ task: MobileTask }>("/api/development", input);
  return r.task;
}

export async function updateMobileTask(id: number, patch: Partial<TaskInput>): Promise<MobileTask> {
  const r = await patchJSON<{ task: MobileTask }>(`/api/development/${id}`, patch);
  return r.task;
}

export async function deleteMobileTask(id: number): Promise<void> {
  await deleteJSON<void>(`/api/development/${id}`);
}

export async function createMobileProject(name: string): Promise<MobileProject> {
  const r = await postJSON<{ project: MobileProject }>("/api/development/projects", { name });
  return r.project;
}

export async function renameMobileProject(id: number, name: string): Promise<MobileProject> {
  const r = await patchJSON<{ project: MobileProject }>(`/api/development/projects/${id}`, { name });
  return r.project;
}

/** 409 `project_not_empty` while a task is in it. */
export async function deleteMobileProject(id: number): Promise<void> {
  await deleteJSON<void>(`/api/development/projects/${id}`);
}
