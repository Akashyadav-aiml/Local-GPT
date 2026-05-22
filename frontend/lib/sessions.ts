import { getJSON, postJSON, API } from "./api";

const CSRF_COOKIE = "portal_csrf";

function readCookie(name: string): string | null {
  if (typeof document === "undefined") return null;
  const m = document.cookie.match(new RegExp("(?:^|; )" + name + "=([^;]*)"));
  return m ? decodeURIComponent(m[1]) : null;
}

function csrfHeader(): Record<string, string> {
  const t = readCookie(CSRF_COOKIE);
  return t ? { "X-CSRF-Token": t } : {};
}

export type WhatsAppSession = {
  id: string;
  ownerUserId: number;
  label: string | null;
  status: "pending" | "connecting" | "connected" | "disconnected" | "logged_out";
  phoneNumber: string | null;
  createdAt: number;
  updatedAt: number;
  lastConnectedAt: number | null;
  live?: boolean;
  connected?: boolean;
  hasQR?: boolean;
};

export async function listSessions(): Promise<WhatsAppSession[]> {
  return getJSON("/api/wa/sessions");
}

export async function createSession(label?: string): Promise<WhatsAppSession> {
  return postJSON("/api/wa/sessions", { label: label || null });
}

export async function getSessionQR(
  sessionId: string
): Promise<{ connected: boolean; qr: string | null }> {
  return getJSON(`/api/wa/sessions/${encodeURIComponent(sessionId)}/qr`, {
    noStore: true,
  });
}

export async function startSession(sessionId: string): Promise<{ ok: boolean }> {
  return postJSON(`/api/wa/sessions/${encodeURIComponent(sessionId)}/start`, {});
}

export async function stopSession(sessionId: string): Promise<{ ok: boolean }> {
  return postJSON(`/api/wa/sessions/${encodeURIComponent(sessionId)}/stop`, {});
}

export async function refreshSessionQR(sessionId: string): Promise<{ ok: boolean }> {
  return postJSON(
    `/api/wa/sessions/${encodeURIComponent(sessionId)}/refresh-qr`,
    {}
  );
}

export async function deleteSession(sessionId: string): Promise<{ ok: boolean }> {
  const r = await fetch(`${API}/api/wa/sessions/${encodeURIComponent(sessionId)}`, {
    method: "DELETE",
    credentials: "include",
    headers: { ...csrfHeader() },
  });
  if (!r.ok) {
    const body = await r.json().catch(() => ({}));
    const e = new Error((body as any).error || `HTTP ${r.status}`) as any;
    e.status = r.status;
    e.body = body;
    throw e;
  }
  return r.json();
}
