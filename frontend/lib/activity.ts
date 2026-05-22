import { getJSON } from "./api";

export type ActivitySource = "activity" | "presence" | "audit";

export type ActivityEvent = {
  ts: number;
  kind: string;
  source: ActivitySource;
  outcome?: "success" | "failure";
  detail?: Record<string, any> | null;
};

export type ActivityAggregates = {
  messagesSentToday: number;
  messagesSentWeek: number;
  bySource: { text: number; media: number };
  eventsLast7Days: number;
  lastSendAt: number | null;
  onlineMinutesToday: number;
};

export type ActivityResponse = {
  employee: {
    id: number;
    user_id: number;
    username: string;
    name: string;
    role: string;
    department_name: string | null;
    job_title: string | null;
    employment_status: string;
    photo_url: string | null;
  };
  session: {
    last_login_at: number | null;
    previous_login_at: number | null;
    last_login_ip: string | null;
    enabled: boolean;
    must_change_password: boolean;
  };
  aggregates: ActivityAggregates;
  window: { since: number; until: number; limit: number };
  events: ActivityEvent[];
};

export type ActivityBroadcast = {
  user_id: number;
  id: number;
  kind: string;
  ts: number;
  detail?: Record<string, any> | null;
};

export function getEmployeeActivity(employeeId: number, opts: { limit?: number; since?: number } = {}) {
  const qs = new URLSearchParams();
  if (opts.limit) qs.set("limit", String(opts.limit));
  if (opts.since) qs.set("since", String(opts.since));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return getJSON<ActivityResponse>(`/api/employees/${employeeId}/activity${suffix}`);
}
