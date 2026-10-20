// Forex News API client — thin wrappers over /api/news using the shared fetch
// helpers (lib/api.ts). No socket subscription; the console is a window onto
// news_events that refetches on mount / focus (server is source of truth).
import { getJSON, postJSON, patchJSON, deleteJSON } from "./api";

export type NewsImpact = "high" | "medium" | "low" | "holiday";

export type NewsEvent = {
  id: number;
  eventTime: string; // ISO
  eventTimeMs: number;
  currency: string | null;
  impact: NewsImpact;
  title: string;
  actual: string | null;
  forecast: string | null;
  previous: string | null;
  delivered: boolean;
  pasteLine: string;
};

// Per-session scheduled auto-broadcast config for one group.
export type NewsSessionConfig = {
  enabled: boolean;
  sendTime: string; // "HH:MM" in UAE time
  scrapeBeforeMin: number;
};

export type NewsGroup = {
  id: number;
  groupJid: string;
  displayName: string;
  enabled: boolean;
  london: NewsSessionConfig;
  us: NewsSessionConfig;
};

export type AvailableGroup = { groupJid: string; displayName: string };

export type SendResult = {
  groupJid: string;
  status: "sent" | "queued" | "skipped-duplicate" | "failed";
  count: number;
  error?: string;
};

export type SendResponse = {
  results: SendResult[];
  summary: { groups: number; sent: number; skipped: number; failed: number };
};

export async function listReleasedToday(
  impacts?: NewsImpact[],
): Promise<{ events: NewsEvent[]; asOf: number | null }> {
  const qs = impacts && impacts.length ? `?impacts=${impacts.join(",")}` : "";
  return getJSON<{ events: NewsEvent[]; asOf: number | null }>(
    `/api/news/released-today${qs}`,
    { noStore: true },
  );
}

export async function listNewsGroups(): Promise<NewsGroup[]> {
  const r = await getJSON<{ groups: NewsGroup[] }>("/api/news/groups", { noStore: true });
  return r.groups;
}

export async function listAvailableGroups(): Promise<AvailableGroup[]> {
  const r = await getJSON<{ groups: AvailableGroup[] }>("/api/news/groups/available", {
    noStore: true,
  });
  return r.groups;
}

export async function addNewsGroup(input: {
  groupJid: string;
  displayName: string;
}): Promise<NewsGroup> {
  const r = await postJSON<{ group: NewsGroup }>("/api/news/groups", input);
  return r.group;
}

export async function removeNewsGroup(id: number): Promise<void> {
  await deleteJSON<void>(`/api/news/groups/${id}`);
}

// Update a group's London/US auto-broadcast schedule (admin only).
export async function updateGroupSchedule(
  id: number,
  config: {
    london?: Partial<NewsSessionConfig>;
    us?: Partial<NewsSessionConfig>;
  },
): Promise<NewsGroup> {
  const r = await patchJSON<{ group: NewsGroup }>(
    `/api/news/groups/${id}/schedule`,
    config,
  );
  return r.group;
}

export async function sendNews(input: {
  eventIds: number[];
  groupJids: string[];
}): Promise<SendResponse> {
  return postJSON<SendResponse>("/api/news/send", input);
}

export type SessionKey = "london" | "us";

export type SessionStatus = {
  sentCount: number;
  lastSentAt: number | null;
};

export type SessionData = {
  session: SessionKey;
  dayStart: string; // "HH:MM" UAE — the viewed news day runs dayStart → dayStart next day
  times: string[]; // distinct "HH:MM" send times of the opted-in groups, ascending
  events: NewsEvent[]; // that news day's session news (shown all day, sent by manual Send)
  message: string | null;
  status: SessionStatus;
  asOf: number | null;
};

// `at` ("HH:MM" UAE) picks which send time's news day to view; omitted → the
// first opted-in group's time.
export async function getSession(key: SessionKey, at?: string): Promise<SessionData> {
  const qs = at ? `?at=${encodeURIComponent(at)}` : "";
  return getJSON<SessionData>(`/api/news/session/${key}${qs}`, { noStore: true });
}

export type SessionSendResponse = {
  count: number;
  summary: { groups: number; sent: number; skipped: number; failed: number };
};

export async function sendSession(key: SessionKey): Promise<SessionSendResponse> {
  return postJSON<SessionSendResponse>(`/api/news/session/${key}/send`, {});
}

export type RefreshResult = {
  ok: boolean;
  total?: number;
  inserted?: number;
  updated?: number;
  fetchedSources?: number;
  failedSources?: number;
  reason?: string;
};

// Trigger an on-demand scrape of the live calendar (operator/admin). Resolves
// once the server-side fetch + upsert completes, so the caller can re-read.
export async function refreshNews(): Promise<RefreshResult> {
  return postJSON<RefreshResult>("/api/news/refresh", {});
}
