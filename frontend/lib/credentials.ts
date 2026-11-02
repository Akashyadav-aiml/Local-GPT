import { deleteJSON, getJSON, patchJSON, postForBlob, postForDownloadLink, postJSON, putJSON } from "./api";
import { isNativeApp } from "./native/capacitor";
import { openDownload, saveBlob } from "./native/save-file";
import type { Role } from "./auth";

// Client credentials (RDP, MT5 manager, CRM logins) grouped by project.
// The backend re-checks the role on every call; this only shapes the UI.
export const CREDENTIAL_ROLES: readonly Role[] = ["admin", "operator"];

export function canAccessCredentials(role: Role | undefined): boolean {
  return !!role && CREDENTIAL_ROLES.includes(role);
}

// Mirrors backend/src/credentials/validate.js.
export const CREDENTIAL_LIMITS = {
  projectName: 120,
  summary: 200,
  fieldName: 100,
  fieldValue: 5000,
  fields: 50,
  tag: 40,
  tags: 10,
} as const;
export const SECRET_NAME_RE = /pass|pin|secret|key|token/i;

export type ProjectStatus = "active" | "inactive";
/** A project without its credential count (what the detail endpoints return). */
export type ProjectDetails = {
  id: number;
  name: string;
  status: ProjectStatus;
  tags: string[];
};

export type CredentialProject = ProjectDetails & { credentialCount: number };

export type ProjectInput = Omit<ProjectDetails, "id">;

export type DeletedProject = CredentialProject & { deletedAt: number; deletedBy: string | null };

export type CredentialSummary = {
  id: number;
  summary: string;
  fieldCount: number;
  /** Previous versions kept for this credential (0 = never edited). */
  versionCount?: number;
  updatedAt: number;
};

/** A previous version, as listed: no values. */
export type CredentialVersionSummary = {
  id: number;
  summary: string;
  fieldCount: number;
  savedAt: number;
  savedBy: string | null;
  replacedAt: number;
  replacedBy: string | null;
};

/** A previous version WITH decrypted values. */
export type CredentialVersion = {
  id: number;
  credentialId: number;
  summary: string;
  fields: CredentialField[];
  savedAt: number;
  replacedAt: number;
};

export type CredentialField = { id: number; name: string; value: string; isSecret: boolean };

export type Credential = {
  id: number;
  projectId: number;
  summary: string;
  fields: CredentialField[];
  updatedAt: number;
};

export type DeletedCredential = {
  id: number;
  summary: string;
  fieldCount: number;
  deletedAt: number;
  deletedBy: string | null;
};

export type CredentialInput = {
  summary: string;
  fields: { name: string; value: string; isSecret: boolean }[];
};

const BASE = "/api/credentials";
const noStore = { noStore: true };

export function credentialCountLabel(n: number): string {
  return `${n} ${n === 1 ? "credential" : "credentials"}`;
}

/** HTTP status on errors thrown by lib/api.ts, if any. */
export function apiErrorStatus(e: unknown): number | undefined {
  if (typeof e === "object" && e !== null && "status" in e && typeof e.status === "number") {
    return e.status;
  }
  return undefined;
}

/** The server's `code` on errors thrown by lib/api.ts, if any. */
export function apiErrorCode(e: unknown): string | undefined {
  if (typeof e !== "object" || e === null || !("body" in e)) return undefined;
  const body = e.body;
  return typeof body === "object" && body !== null && "code" in body && typeof body.code === "string"
    ? body.code
    : undefined;
}

// Fired when the server says the vault session is gone (expired, locked,
// revoked). VaultProvider listens and puts the sign-in screen back.
export const VAULT_LOCKED_EVENT = "credentials:vault-locked";

async function guarded<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (apiErrorCode(e) === "vault_locked" && typeof window !== "undefined") {
      window.dispatchEvent(new Event(VAULT_LOCKED_EVENT));
    }
    throw e;
  }
}

// Summaries and counts only: no list call ever carries a value.
export const listCredentialProjects = () => guarded(getJSON<CredentialProject[]>(`${BASE}/projects`, noStore));

export const createCredentialProject = (input: ProjectInput) =>
  guarded(postJSON<CredentialProject>(`${BASE}/projects`, input));

export const updateCredentialProject = (id: number, patch: Partial<ProjectInput>) =>
  guarded(patchJSON<ProjectDetails>(`${BASE}/projects/${id}`, patch));

/**
 * Credentials admins only, with a fresh authenticator code. Soft delete: the
 * project and its credentials disappear; an admin can restore it.
 */
export const deleteCredentialProject = (id: number, code: string) =>
  guarded(deleteJSON<void>(`${BASE}/projects/${id}`, { code }));

export const listDeletedProjects = () => guarded(getJSON<DeletedProject[]>(`${BASE}/projects/deleted`, noStore));

export const restoreCredentialProject = (id: number) =>
  guarded(postJSON<ProjectDetails>(`${BASE}/projects/${id}/restore`, {}));

export const getCredentialProject = (id: number) =>
  guarded(
    getJSON<{ project: ProjectDetails; credentials: CredentialSummary[] }>(`${BASE}/projects/${id}`, noStore),
  );

export const listDeletedCredentials = (projectId: number) =>
  guarded(getJSON<DeletedCredential[]>(`${BASE}/projects/${projectId}/deleted`, noStore));

/** Decrypted values. The server records a `view` for every call. */
export const getCredential = (id: number) => guarded(getJSON<Credential>(`${BASE}/${id}`, noStore));

export const listCredentialVersions = (id: number) =>
  guarded(getJSON<CredentialVersionSummary[]>(`${BASE}/${id}/versions`, noStore));

/** Decrypted values of an old version. The server records a `view_version`. */
export const getCredentialVersion = (id: number, versionId: number) =>
  guarded(getJSON<CredentialVersion>(`${BASE}/${id}/versions/${versionId}`, noStore));

export const createCredential = (projectId: number, input: CredentialInput) =>
  guarded(postJSON<CredentialSummary>(`${BASE}/projects/${projectId}`, input));

export const updateCredential = (id: number, input: CredentialInput) =>
  guarded(putJSON<CredentialSummary>(`${BASE}/${id}`, input));

export const deleteCredential = (id: number) => guarded(deleteJSON<void>(`${BASE}/${id}`));

export const restoreCredential = (id: number) => guarded(postJSON<{ id: number }>(`${BASE}/${id}/restore`, {}));

/**
 * Reveal and copy happen in the browser, so the browser reports them. Never
 * blocks the action: a failed report is dropped.
 */
export function reportCredentialEvent(
  id: number,
  action: "reveal" | "copy",
  fieldName?: string,
  versionId?: number,
) {
  void guarded(postJSON<void>(`${BASE}/${id}/audit`, { action, fieldName, versionId })).catch(() => {});
}

// ---------- vault sign-in ----------

// Credentials role of a vault login (separate from the portal role).
export type VaultRole = "admin" | "user";

export type VaultStatus = {
  hasAccount: boolean;
  role: VaultRole | null;
  // false = the first visit shows the QR code to set up the authenticator.
  enrolled: boolean;
  disabled: boolean;
  lockedUntil: number | null;
  unlocked: boolean;
  expiresAt: number | null;
  ttlMs: number;
  // Admin-granted: may download credentials as a PDF.
  canExport: boolean;
  // May open the Access page (portal admin, or a Credentials admin).
  canManageAccess: boolean;
};

export type VaultEnrollStep = { challengeId: string; qr: string; secret: string; issuer: string; account: string };

export const getVaultStatus = () => getJSON<VaultStatus>(`${BASE}/vault/status`, noStore);
export const vaultEnroll = () => postJSON<VaultEnrollStep>(`${BASE}/vault/enroll`, {});
export const vaultVerify = (challengeId: string, code: string) =>
  postJSON<{ unlocked: true; expiresAt: number }>(`${BASE}/vault/verify`, { challengeId, code });
export const vaultQuickUnlock = (code: string) =>
  postJSON<{ unlocked: true; expiresAt: number }>(`${BASE}/vault/unlock`, { code });

// ---------- admin: Access ----------

export type VaultAccessRow = {
  userId: number;
  portalUsername: string;
  role: Role;
  portalEnabled: boolean;
  // Every portal admin/operator has one; nobody creates it.
  vault: {
    enrolled: boolean;
    disabled: boolean;
    lockedUntil: number | null;
    lastUnlockAt: number | null;
    createdAt: number;
    canExport: boolean;
    role: VaultRole;
  };
};

export type VaultAccessPatch = {
  disabled?: boolean;
  resetAuthenticator?: true;
  unlock?: true;
  canExport?: boolean;
  role?: VaultRole;
};

export const listVaultAccess = () => getJSON<VaultAccessRow[]>(`${BASE}/vault/accounts`, noStore);
export const updateVaultAccess = (userId: number, patch: VaultAccessPatch) =>
  patchJSON<{ ok: true }>(`${BASE}/vault/accounts/${userId}`, patch);

// ---------- PDF export ----------

export type ExportRequest =
  | { scope: "all"; includeInactive: boolean; code: string; pdfPassword: string }
  | { scope: "project"; projectId: number; code: string; pdfPassword: string };

/**
 * Downloads an AES-256 encrypted PDF. Needs the export permission and a
 * fresh authenticator code; the server records it in Activity. In the
 * Android app the server answers with a short-lived link instead of the file
 * (lib/native/save-file.ts explains why).
 */
export async function exportCredentialsPdf(req: ExportRequest): Promise<string> {
  if (isNativeApp()) {
    const { url, filename } = await guarded(postForDownloadLink(`${BASE}/export`, req));
    openDownload(url);
    return filename;
  }
  const { blob, filename } = await guarded(postForBlob(`${BASE}/export`, req));
  const name = filename ?? "credentials.pdf";
  saveBlob(blob, name);
  return name;
}

// ---------- admin: Activity ----------

export const ACTIVITY_ACTIONS = [
  "view",
  "reveal",
  "copy",
  "create",
  "update",
  "delete",
  "restore",
  "view_version",
  "project_create",
  "project_update",
  "project_delete",
  "project_restore",
  "vault_unlock",
  "vault_failed",
  "vault_enroll",
  "vault_lock",
  "vault_account_create",
  "vault_account_update",
  "vault_account_delete",
  "export",
] as const;
export type ActivityAction = (typeof ACTIVITY_ACTIONS)[number];

export type ActivityItem = {
  id: number;
  at: number;
  user: { id: number | null; username: string | null } | null;
  action: ActivityAction;
  project: { id: number; name: string | null } | null;
  credential: { id: number; summary: string | null } | null;
  detail: Record<string, unknown> | null;
  ip: string | null;
};

export type ActivityQuery = { before?: number; action?: ActivityAction; userId?: number; limit?: number };

export function listActivity(q: ActivityQuery) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined) params.set(k, String(v));
  return guarded(getJSON<{ items: ActivityItem[]; nextBefore: number | null }>(`${BASE}/activity?${params}`, noStore));
}

export const listActivityUsers = () =>
  guarded(getJSON<{ id: number; username: string }[]>(`${BASE}/activity/users`, noStore));

export function formatCredentialForCopy(c: Pick<Credential, "summary" | "fields">): string {
  return [c.summary, ...c.fields.map((f) => `${f.name}: ${f.value}`)].join("\n");
}

const CLIPBOARD_CLEAR_MS = 60_000;
/** Toast text for the copy confirmation; keep in step with CLIPBOARD_CLEAR_MS. */
export const CLIPBOARD_CLEAR_LABEL = "Clears in 1 minute";
let clearTimer: number | undefined;

/**
 * Copies `text` and blanks the clipboard 1 minute later. Browsers only allow the
 * write while the tab has focus, so the clear is skipped if the user has
 * switched away (it would fail anyway).
 */
export async function copySecret(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    if (!ok) return false;
  }
  window.clearTimeout(clearTimer);
  clearTimer = window.setTimeout(() => {
    if (document.hasFocus()) void navigator.clipboard?.writeText("").catch(() => {});
  }, CLIPBOARD_CLEAR_MS);
  return true;
}
