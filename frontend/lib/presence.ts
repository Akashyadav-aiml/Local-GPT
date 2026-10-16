import { getJSON, postJSON } from "./api";

export type PresenceStatus = "online" | "away" | "offline";

export type MyPresence = {
  user_id: number;
  status: PresenceStatus;
  /** Last MANUAL toggle choice (null = never toggled). Independent of the
   * socket-driven `status`. Drives the toggle button + notification gate. */
  manual_status: PresenceStatus | null;
  since: number | null;
  last_seen: number | null;
  updated_at: number | null;
};

export type PresenceRow = {
  user_id: number;
  username: string;
  role: "admin" | "operator" | "viewer";
  enabled: boolean;
  employee_name: string | null;
  job_title: string | null;
  department_id: number | null;
  department_name: string | null;
  photo_url: string | null;
  status: PresenceStatus;
  since: number | null;
  last_seen: number | null;
  updated_at: number | null;
  online_minutes_today: number;
  online_minutes_week: number;
  last_toggle_status: PresenceStatus | null;
  last_toggle_at: number | null;
};

export type PresenceLogRow = {
  id: number;
  user_id: number;
  status: PresenceStatus;
  started_at: number;
  ended_at: number | null;
  source: string | null;
};

export type PresenceBroadcast = {
  user_id: number;
  status: PresenceStatus;
  since: number | null;
  last_seen: number | null;
  /** "manual" only on a deliberate toggle; absent on socket-connect/disconnect. */
  source?: string;
};

export async function getMyPresence() {
  return getJSON<MyPresence>("/api/presence/me");
}

export async function setMyStatus(status: PresenceStatus) {
  return postJSON<MyPresence>("/api/presence/me", { status });
}

/** Re-confirm popup before going offline (Topbar switch and the /me card). */
export const GO_OFFLINE_CONFIRM = {
  title: "Go offline?",
  body: "You won't get message alerts or push notifications, and coworkers will see you as offline, until you turn it back on. Chats keep updating.",
  confirmLabel: "Go offline",
};

export async function listPresence() {
  return getJSON<PresenceRow[]>("/api/presence");
}

export async function getPresenceLog(
  userId: number,
  opts: { from?: number; to?: number; limit?: number } = {}
) {
  const qs = new URLSearchParams();
  qs.set("user_id", String(userId));
  if (opts.from) qs.set("from", String(opts.from));
  if (opts.to) qs.set("to", String(opts.to));
  if (opts.limit) qs.set("limit", String(opts.limit));
  return getJSON<PresenceLogRow[]>("/api/presence/log?" + qs.toString());
}
