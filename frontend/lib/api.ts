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
  if (window.location.pathname === "/login" || window.location.pathname === "/admin") return;
  const back = window.location.pathname + window.location.search;
  window.location.replace("/login?next=" + encodeURIComponent(back));
}

/**
 * Face unlock: this session hasn't passed today's face check (day rollover,
 * or the check got switched on). The backend answers 403 `face_required` on
 * every call but the unlock ones (never 401: the session is still valid).
 * AuthGate listens, reloads /api/auth/me and shows the lock screen.
 */
export const FACE_REQUIRED_EVENT = "4xbo:face-required";

export function notifyFaceRequired() {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(FACE_REQUIRED_EVENT));
}

// What users read when a request fails for a reason that isn't theirs to fix.
// The technical detail goes to the console and stays on `e.body`.
const SERVER_DOWN = "Server unavailable. Try again in a moment.";
const OFFLINE = "Can't reach the server. Check your connection.";

function shortStatusMessage(status: number): string {
  if (status === 404) return "Not found.";
  if (status === 413) return "File is too large.";
  if (status === 429) return "Too many attempts. Wait a moment and try again.";
  if (status >= 400 && status < 500) return "Something went wrong. Try again.";
  return SERVER_DOWN;
}

type ApiError = Error & { status: number; body: unknown };

function apiError(message: string, status: number, body: unknown): ApiError {
  return Object.assign(new Error(message), { status, body });
}

/** fetch, but a dropped connection becomes a short ApiError (status 0). */
async function send(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (cause) {
    console.warn("api: request failed", url, cause);
    throw apiError(OFFLINE, 0, { error: OFFLINE, code: "network_error" });
  }
}

async function handle<T>(r: Response): Promise<T> {
  if (r.status === 204) return undefined as unknown as T;
  const ctype = r.headers.get("content-type") || "";
  // HTML/text instead of JSON: the backend is down or restarting (the proxy
  // answers for it), or BACKEND_URL / NEXT_PUBLIC_API is wrong on the deploy.
  // Users get a short message; the detail goes to the console.
  if (!ctype.includes("application/json")) {
    const snippet = (await r.text().catch(() => "")).slice(0, 200);
    console.warn(
      `api: expected JSON, got "${ctype || "no content-type"}" (HTTP ${r.status}) from ${r.url}. ` +
        "Backend unreachable? Check BACKEND_URL (server) or NEXT_PUBLIC_API (browser).",
    );
    const message = shortStatusMessage(r.status);
    // Many pages show `e.body.error` first, so it carries the same short text.
    throw apiError(message, r.status, { error: message, code: "non_json_response", contentType: ctype, snippet });
  }
  const body = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err: Record<string, unknown> = typeof body === "object" && body !== null ? body : { error: String(body) };
    if (r.status === 401 && err.code === "no_session") {
      onUnauthenticated();
      throw apiError("Session expired. Please sign in again.", 401, err);
    }
    if (r.status === 403 && err.code === "face_required") notifyFaceRequired();
    // 500/502/504 bodies are internal ("auth error", "internal error"); a 503
    // carries a reason meant for users (e.g. WhatsApp not connected).
    const serverFault = r.status >= 500 && r.status !== 503;
    const reason = typeof err.error === "string" ? err.error : "";
    throw apiError(serverFault ? SERVER_DOWN : reason || shortStatusMessage(r.status), r.status, err);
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
  const r = await send(`${API}${path}`, init);
  return handle<T>(r);
}

export async function postJSON<T>(path: string, body: any): Promise<T> {
  const r = await send(`${API}${path}`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json", ...csrfHeader() },
    body: JSON.stringify(body ?? {}),
  });
  return handle<T>(r);
}

export async function patchJSON<T>(path: string, body: any): Promise<T> {
  const r = await send(`${API}${path}`, {
    method: "PATCH",
    credentials: "include",
    headers: { "Content-Type": "application/json", ...csrfHeader() },
    body: JSON.stringify(body ?? {}),
  });
  return handle<T>(r);
}

export async function putJSON<T>(path: string, body: any): Promise<T> {
  const r = await send(`${API}${path}`, {
    method: "PUT",
    credentials: "include",
    headers: { "Content-Type": "application/json", ...csrfHeader() },
    body: JSON.stringify(body ?? {}),
  });
  return handle<T>(r);
}

export async function deleteJSON<T>(path: string, body?: unknown): Promise<T> {
  const r = await send(`${API}${path}`, {
    method: "DELETE",
    credentials: "include",
    headers:
      body === undefined ? { ...csrfHeader() } : { "Content-Type": "application/json", ...csrfHeader() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return handle<T>(r);
}

/**
 * POST JSON, expect a file back (e.g. a PDF). Errors keep handle()'s shape:
 * a JSON error body becomes the thrown Error with `status` and `body`.
 */
export async function postForBlob(path: string, body: unknown): Promise<{ blob: Blob; filename: string | null }> {
  const r = await send(`${API}${path}`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json", ...csrfHeader() },
    body: JSON.stringify(body ?? {}),
  });
  if (!r.ok) return handle<never>(r);
  const disposition = r.headers.get("content-disposition") || "";
  const filename = /filename="([^"]+)"/.exec(disposition)?.[1] ?? null;
  return { blob: await r.blob(), filename };
}

/**
 * Like postForBlob, but the server parks the file and answers with a
 * short-lived GET link to it (`X-Download-Ticket`, backend
 * util/download-tickets.js). The Android app needs this: it can only save a
 * download it can fetch by URL.
 */
export async function postForDownloadLink(
  path: string,
  body: unknown
): Promise<{ url: string; filename: string }> {
  const r = await send(`${API}${path}`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json", "X-Download-Ticket": "1", ...csrfHeader() },
    body: JSON.stringify(body ?? {}),
  });
  return handle<{ url: string; filename: string }>(r);
}

export async function postForm<T>(path: string, form: FormData): Promise<T> {
  const r = await send(`${API}${path}`, {
    method: "POST",
    credentials: "include",
    headers: { ...csrfHeader() },
    body: form,
  });
  return handle<T>(r);
}

/**
 * Upload a FormData body with REAL upload progress.
 *
 * `fetch` cannot report request-body progress (no streaming upload in browsers
 * without duplex half + HTTP/2), so this uses XMLHttpRequest purely for its
 * `upload.onprogress` event. Error shape is kept byte-compatible with handle()
 * above — `{ status, body }` on the thrown Error — so existing callers (notably
 * the 429 / Retry-After path in ChatPanel) keep working unchanged.
 *
 * `onProgress` reports 0-100 of BYTES SENT TO THE BACKEND. WhatsApp's own
 * upload to its media servers happens after that, so 100% means "backend has
 * the file", not "delivered" — the bubble's tick still owns delivery state.
 */
export function postFormWithProgress<T>(
  path: string,
  form: FormData,
  onProgress?: (pct: number) => void,
  onAbortRef?: (abort: () => void) => void
): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const xhr = new XMLHttpRequest();
  xhr.open("POST", `${API}${path}`, true);
  xhr.withCredentials = true;
  for (const [k, v] of Object.entries(csrfHeader())) xhr.setRequestHeader(k, v);
  onAbortRef?.(() => xhr.abort());

  if (onProgress) {
    xhr.upload.onprogress = (e: ProgressEvent) => {
      if (!e.lengthComputable || !e.total) return;
      onProgress(Math.min(99, Math.round((e.loaded / e.total) * 100)));
    };
    // Body fully flushed — the backend is now uploading onward to WhatsApp.
    xhr.upload.onload = () => onProgress(100);
  }

  xhr.onload = () => {
    let body: any = {};
    try {
      body = JSON.parse(xhr.responseText || "{}");
    } catch {
      body = { code: "non_json_response" };
    }
    if (xhr.status >= 200 && xhr.status < 300) {
      resolve(body as T);
      return;
    }
    if (xhr.status === 401 && body?.code === "no_session") {
      onUnauthenticated();
    }
    if (xhr.status === 403 && body?.code === "face_required") notifyFaceRequired();
    const reason = typeof body?.error === "string" ? body.error : "";
    const serverFault = xhr.status >= 500 && xhr.status !== 503;
    reject(apiError(serverFault ? SERVER_DOWN : reason || shortStatusMessage(xhr.status), xhr.status, body));
  };
  xhr.onerror = () => {
    reject(apiError(OFFLINE, 0, { error: OFFLINE, code: "network_error" }));
  };
  xhr.onabort = () => {
    reject(apiError("Upload cancelled.", 0, { error: "aborted" }));
  };
  xhr.send(form);
  return promise;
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
  // A download carries the browser's time zone so the server can name a
  // photo like WhatsApp does ("WhatsApp Image <date> at <time>.jpeg").
  const qs = download ? `?download=1&tz=${encodeURIComponent(browserTimeZone())}` : "";
  return `${API}/api/wa/company/media/${encodeURIComponent(chatId)}/${encodeURIComponent(msgId)}${qs}`;
}

function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch {
    return "";
  }
}
