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
  "otp_create",
  "otp_update",
  "otp_delete",
  "otp_restore",
  "otp_view",
  "otp_copy",
  "otp_share",
  "otp_section_create",
  "otp_section_update",
  "otp_section_delete",
] as const;
export type ActivityAction = (typeof ACTIVITY_ACTIONS)[number];

export type ActivityItem = {
  id: number;
  at: number;
  user: { id: number | null; username: string | null } | null;
  action: ActivityAction;
  project: { id: number; name: string | null } | null;
  credential: { id: number; summary: string | null } | null;
  authenticator: { id: number; name: string | null } | null;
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

// ---------- Authenticator (shared TOTP keys) ----------

// Mirrors AUTHENTICATOR_LIMITS in backend/src/credentials/validate.js.
export const AUTHENTICATOR_LIMITS = {
  name: 80,
  account: 120,
  secretMinChars: 16,
  secretMaxChars: 205,
  sectionName: 60,
} as const;
export const AUTHENTICATOR_ALGORITHMS = ["SHA1", "SHA256", "SHA512"] as const;
export type AuthenticatorAlgorithm = (typeof AUTHENTICATOR_ALGORITHMS)[number];

/** One entry as the page lists it: codes only. The setup key comes back only from Share. */
export type AuthenticatorEntry = {
  id: number;
  name: string;
  account: string;
  issuer: string;
  algorithm: AuthenticatorAlgorithm;
  digits: number;
  period: number;
  /** null = "No section". */
  sectionId: number | null;
  updatedAt: number;
  /** null when the server couldn't read the stored key. */
  code: string | null;
  next: string | null;
  /** Server-clock ms when `code` gives way to `next`. */
  expiresAt: number | null;
};

export type AuthenticatorKeySettings = { algorithm: AuthenticatorAlgorithm; digits: number; period: number };

export type AuthenticatorCreate = {
  name: string;
  account: string;
  issuer?: string;
  secret: string;
  sectionId?: number | null;
} & AuthenticatorKeySettings;

export type AuthenticatorPatch = {
  name?: string;
  account?: string;
  secret?: string;
  uri?: string;
  sectionId?: number | null;
} & Partial<AuthenticatorKeySettings>;

/** A group on the Authenticator page (TFB, Centroid, Internal…). */
export type AuthenticatorSection = { id: number; name: string };

const OTP = `${BASE}/authenticators`;

/** Live codes and every section. The server records an `otp_view` (at most every 10 minutes per user). */
export const listAuthenticators = () =>
  guarded(getJSON<{ now: number; sections: AuthenticatorSection[]; items: AuthenticatorEntry[] }>(OTP, noStore));
export const createAuthenticator = (input: AuthenticatorCreate) => guarded(postJSON<{ id: number }>(OTP, input));
export const updateAuthenticator = (id: number, patch: AuthenticatorPatch) =>
  guarded(patchJSON<{ id: number }>(`${OTP}/${id}`, patch));
export const deleteAuthenticator = (id: number) => guarded(deleteJSON<void>(`${OTP}/${id}`));
export const createAuthenticatorSection = (name: string) =>
  guarded(postJSON<AuthenticatorSection>(`${OTP}/sections`, { name }));
export const renameAuthenticatorSection = (id: number, name: string) =>
  guarded(patchJSON<AuthenticatorSection>(`${OTP}/sections/${id}`, { name }));
/** 409 `section_not_empty` while it holds accounts. */
export const deleteAuthenticatorSection = (id: number) => guarded(deleteJSON<void>(`${OTP}/sections/${id}`));
/** Never blocks the copy: a failed report is dropped. */
export function reportAuthenticatorCopy(id: number) {
  void guarded(postJSON<void>(`${OTP}/${id}/audit`, { action: "copy" })).catch(() => {});
}

/** What Share gets: the entry plus its setup key, for an authenticator app on a phone. */
export type AuthenticatorShare = Omit<AuthenticatorEntry, "code" | "next" | "expiresAt"> & {
  /** Base32 setup key, for typing into the app by hand. */
  secret: string;
  /** `otpauth://totp/…` with the entry's own algorithm, digits and period. */
  uri: string;
  /** PNG data URL of a QR code holding `uri`. */
  qr: string;
};

/**
 * The setup key of one account. Every call is recorded in Activity
 * (`otp_share`); 409 `otp_key_unreadable` when the stored key is damaged.
 * Keep the result only while the Share dialog is open.
 */
export const shareAuthenticator = (id: number) =>
  guarded(postJSON<AuthenticatorShare>(`${OTP}/${id}/share`, {}));

export type OtpauthLink = { secret: string; issuer: string; account: string } & AuthenticatorKeySettings;

/** What the Add account dialog sends for one link or exported account. */
export function linkToCreate(link: OtpauthLink): AuthenticatorCreate {
  const name = (link.issuer || link.account || "Account").slice(0, AUTHENTICATOR_LIMITS.name);
  return {
    name,
    // An issuer-less label is used as the name; don't repeat it as the account.
    account: link.issuer ? link.account.slice(0, AUTHENTICATOR_LIMITS.account) : "",
    issuer: link.issuer,
    secret: link.secret,
    algorithm: link.algorithm,
    digits: link.digits,
    period: link.period,
  };
}

/** Base32 setup key as typed → canonical form, or null if it can't be one. Mirrors the server. */
export function normalizeTotpSecret(raw: string): string | null {
  const s = raw.toUpperCase().replace(/[\s=-]/g, "");
  if (!/^[A-Z2-7]+$/.test(s)) return null;
  if (s.length < AUTHENTICATOR_LIMITS.secretMinChars || s.length > AUTHENTICATOR_LIMITS.secretMaxChars) return null;
  return s;
}

/**
 * Reads an `otpauth://totp/…` link (what a setup QR holds) to fill the form.
 * Throws a readable Error otherwise. The server parses it again on save.
 */
export function parseOtpauthUri(raw: string): OtpauthLink {
  const s = raw.trim();
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error("Not an authenticator QR code or link.");
  }
  if (u.protocol !== "otpauth:") throw new Error("Not an authenticator QR code or link.");
  // Browsers differ on where a non-special scheme puts "totp": host or path.
  const rest = `${u.host}${u.pathname}`.replace(/^\/+/, "");
  const slash = rest.indexOf("/");
  const type = (slash >= 0 ? rest.slice(0, slash) : rest).toLowerCase();
  if (type === "hotp") throw new Error("Counter-based (HOTP) keys are not supported.");
  if (type !== "totp") throw new Error("Not an authenticator QR code or link.");
  let label = slash >= 0 ? rest.slice(slash + 1) : "";
  try {
    label = decodeURIComponent(label);
  } catch {
    /* keep it as written */
  }
  const colon = label.indexOf(":");
  const p = u.searchParams;
  const secret = normalizeTotpSecret(p.get("secret") ?? "");
  if (!secret) throw new Error("The QR code's setup key isn't valid.");
  const algorithm = (p.get("algorithm") ?? "SHA1").toUpperCase().replace("-", "");
  const digits = Number(p.get("digits") ?? 6);
  const period = Number(p.get("period") ?? 30);
  if (!(AUTHENTICATOR_ALGORITHMS as readonly string[]).includes(algorithm)) throw new Error("Unsupported algorithm.");
  if (!Number.isInteger(digits) || digits < 6 || digits > 8) throw new Error("Unsupported number of digits.");
  if (!Number.isInteger(period) || period < 10 || period > 120) throw new Error("Unsupported code period.");
  return {
    secret,
    issuer: (p.get("issuer") || (colon >= 0 ? label.slice(0, colon) : "")).trim(),
    account: (colon >= 0 ? label.slice(colon + 1) : label).trim(),
    algorithm: algorithm as AuthenticatorAlgorithm,
    digits,
    period,
  };
}

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

/** Minimal protobuf reader for Google Authenticator's export payload. */
function readProto(bytes: Uint8Array): { field: number; value: number | Uint8Array }[] {
  const out: { field: number; value: number | Uint8Array }[] = [];
  let i = 0;
  const varint = () => {
    let result = 0;
    let mul = 1;
    for (;;) {
      if (i >= bytes.length) throw new Error("truncated");
      const b = bytes[i++];
      result += (b & 0x7f) * mul;
      if (!(b & 0x80)) return result;
      mul *= 128;
    }
  };
  while (i < bytes.length) {
    const key = varint();
    const field = Math.floor(key / 8);
    const wire = key & 7;
    if (wire === 0) out.push({ field, value: varint() });
    else if (wire === 2) {
      const len = varint();
      if (i + len > bytes.length) throw new Error("truncated");
      out.push({ field, value: bytes.subarray(i, i + len) });
      i += len;
    } else if (wire === 1) i += 8;
    else if (wire === 5) i += 4;
    else throw new Error("unsupported wire type");
  }
  return out;
}

/**
 * Google Authenticator's "Transfer accounts" QR (`otpauth-migration://offline?data=…`):
 * a protobuf list of accounts. Counter-based ones are skipped by name.
 */
function parseMigration(raw: string): AuthenticatorImport {
  // `+` in unescaped base64 would read as a space through URLSearchParams.
  const data = (new URL(raw.trim()).searchParams.get("data") ?? "").replace(/ /g, "+");
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(data.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  } catch {
    throw new Error("This export code can't be read.");
  }
  const text = new TextDecoder();
  const links: OtpauthLink[] = [];
  const skipped: string[] = [];
  for (const entry of readProto(bytes)) {
    if (entry.field !== 1 || !(entry.value instanceof Uint8Array)) continue;
    let secret: Uint8Array | null = null;
    let name = "";
    let issuer = "";
    let algorithm: AuthenticatorAlgorithm = "SHA1";
    let digits = 6;
    let type = 2;
    for (const f of readProto(entry.value)) {
      if (f.field === 1 && f.value instanceof Uint8Array) secret = f.value;
      else if (f.field === 2 && f.value instanceof Uint8Array) name = text.decode(f.value);
      else if (f.field === 3 && f.value instanceof Uint8Array) issuer = text.decode(f.value);
      else if (f.field === 4 && typeof f.value === "number") algorithm = f.value === 2 ? "SHA256" : f.value === 3 ? "SHA512" : "SHA1";
      else if (f.field === 5 && typeof f.value === "number") digits = f.value === 2 ? 8 : 6;
      else if (f.field === 6 && typeof f.value === "number") type = f.value;
    }
    const colon = name.indexOf(":");
    const account = (colon >= 0 ? name.slice(colon + 1) : name).trim();
    const label = issuer || (colon >= 0 ? name.slice(0, colon).trim() : "") || account || "Account";
    const key = secret ? normalizeTotpSecret(base32Encode(secret)) : null;
    if (type === 1 || !key) {
      skipped.push(type === 1 ? `${label} (counter-based)` : `${label} (key too short)`);
      continue;
    }
    links.push({ secret: key, issuer: issuer || (colon >= 0 ? name.slice(0, colon).trim() : ""), account, algorithm, digits, period: 30 });
  }
  return { links, skipped };
}

/** Accounts read from a QR or the Paste box; `skipped` names the ones that can't be added. */
export type AuthenticatorImport = { links: OtpauthLink[]; skipped: string[] };

/**
 * Everything the Paste tab (and a scanned QR) accepts: one or more
 * `otpauth://totp/…` links, one per line, and Google Authenticator export
 * links. Throws a readable Error when nothing in it can be added.
 */
export function parseAuthenticatorImport(text: string): AuthenticatorImport {
  const lines = text.split(/\s+/).map((l) => l.trim()).filter(Boolean);
  const links: OtpauthLink[] = [];
  const skipped: string[] = [];
  let firstError: string | null = null;
  for (const line of lines) {
    try {
      if (/^otpauth-migration:/i.test(line)) {
        const m = parseMigration(line);
        links.push(...m.links);
        skipped.push(...m.skipped);
      } else {
        links.push(parseOtpauthUri(line));
      }
    } catch (e) {
      firstError ??= e instanceof Error ? e.message : "Not an authenticator link.";
    }
  }
  if (links.length === 0) {
    throw new Error(skipped.length ? `Nothing to add: ${skipped.join(", ")}.` : firstError ?? "Paste an otpauth:// link.");
  }
  return { links, skipped };
}

/** "196646" → "196 646"; 8 digits → "1234 5678"; 7 → "123 4567". */
export function groupOtp(code: string): string {
  const cut = code.length === 6 ? 3 : code.length === 8 ? 4 : 3;
  return `${code.slice(0, cut)} ${code.slice(cut)}`;
}

export function formatCredentialForCopy(c: Pick<Credential, "summary" | "fields">): string {
  return [c.summary, ...c.fields.map((f) => `${f.name}: ${f.value}`)].join("\n");
}

const CLIPBOARD_CLEAR_MS = 60_000;
/** The whole copy toast; keep in step with CLIPBOARD_CLEAR_MS. */
export const COPIED_LABEL = "Copied · clears in 1 min";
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
