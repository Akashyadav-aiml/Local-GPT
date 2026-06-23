export const API = process.env.NEXT_PUBLIC_API ?? "";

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

function onUnauthenticated() {
  if (typeof window === "undefined") return;
  if (window.location.pathname === "/login") return;
  const back = window.location.pathname + window.location.search;
  window.location.replace("/login?next=" + encodeURIComponent(back));
}

async function handle<T>(r: Response): Promise<T> {
  if (r.status === 204) return undefined as unknown as T;
  const ctype = r.headers.get("content-type") || "";
  // If the API returns HTML/text instead of JSON, the request is hitting the
  // wrong origin — most often a missing BACKEND_URL on Vercel (next.config.js
  // rewrites return [] when unset, so /api/* hits the frontend 404 page) or a
  // missing NEXT_PUBLIC_API when running without rewrites. Fail loud here so
  // the misconfig surfaces in 5 seconds instead of cascading into a generic
  // "HTTP 404" with no clue.
  if (!ctype.includes("application/json")) {
    const snippet = (await r.text().catch(() => "")).slice(0, 200);
    const e = new Error(
      `Expected JSON from API but got "${ctype || "no content-type"}" (HTTP ${r.status}). ` +
        `Backend likely unreachable — check BACKEND_URL (server) or NEXT_PUBLIC_API (browser) on the deploy.`,
    ) as any;
    e.status = r.status;
    e.body = { error: "non_json_response", contentType: ctype, snippet };
    throw e;
  }
  const body = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = typeof body === "object" && body !== null ? body : { error: String(body) };
    if (r.status === 401 && (err as any).code === "no_session") {
      onUnauthenticated();
      const e = new Error("Session expired — please sign in again.") as any;
      e.status = 401;
      e.body = err;
      throw e;
    }
    const e = new Error((err as any).error || `HTTP ${r.status}`) as any;
    e.status = r.status;
    e.body = err;
    throw e;
  }
  return body as T;
}

// Endpoints that change frequently and rely on socket events for freshness.
// REST is only the seed; the socket pushes deltas. We force-bust the browser
// cache on these so a back/forward nav can't paint last hour's chat list.
const NO_STORE_PATTERNS = [
  /^\/api\/wa\/company\b/,
  /^\/api\/wa\/sessions\b/,
  /^\/api\/presence(\?|$|\/)/,
];

function shouldBypassCache(path: string): boolean {
  return NO_STORE_PATTERNS.some((p) => p.test(path));
}

export async function getJSON<T>(path: string, opts?: { noStore?: boolean }): Promise<T> {
  const bypass = opts?.noStore ?? shouldBypassCache(path);
  const init: RequestInit = { credentials: "include" };
  if (bypass) {
    init.cache = "no-store";
    init.headers = { "Cache-Control": "no-cache" };
  }
  const r = await fetch(`${API}${path}`, init);
  return handle<T>(r);
}

export async function postJSON<T>(path: string, body: any): Promise<T> {
  const r = await fetch(`${API}${path}`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json", ...csrfHeader() },
    body: JSON.stringify(body ?? {}),
  });
  return handle<T>(r);
}

export async function patchJSON<T>(path: string, body: any): Promise<T> {
  const r = await fetch(`${API}${path}`, {
    method: "PATCH",
    credentials: "include",
    headers: { "Content-Type": "application/json", ...csrfHeader() },
    body: JSON.stringify(body ?? {}),
  });
  return handle<T>(r);
}

export async function putJSON<T>(path: string, body: any): Promise<T> {
  const r = await fetch(`${API}${path}`, {
    method: "PUT",
    credentials: "include",
    headers: { "Content-Type": "application/json", ...csrfHeader() },
    body: JSON.stringify(body ?? {}),
  });
  return handle<T>(r);
}

export async function deleteJSON<T>(path: string): Promise<T> {
  const r = await fetch(`${API}${path}`, {
    method: "DELETE",
    credentials: "include",
    headers: { ...csrfHeader() },
  });
  return handle<T>(r);
}

export async function postForm<T>(path: string, form: FormData): Promise<T> {
  const r = await fetch(`${API}${path}`, {
    method: "POST",
    credentials: "include",
    headers: { ...csrfHeader() },
    body: form,
  });
  return handle<T>(r);
}

export function mediaUrl(p: string | null | undefined) {
  if (!p) return "";
  if (p.startsWith("http")) return p;
  return `${API}${p}`;
}

export function lazyMediaUrl(
  _sessionId: string,
  chatId: string,
  msgId: string,
  download = false
) {
  // sessionId arg kept for back-compat; the shared inbox derives the
  // company session server-side. Path is now company-relative.
  const qs = download ? "?download=1" : "";
  return `${API}/api/wa/company/media/${encodeURIComponent(chatId)}/${encodeURIComponent(msgId)}${qs}`;
}
