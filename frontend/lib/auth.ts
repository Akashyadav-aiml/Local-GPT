import { getJSON, postJSON } from "./api";
import type { FaceLock } from "./face";

export type Role = "admin" | "operator" | "viewer";

export type SessionUser = {
  id: number;
  username: string;
  role: Role;
  mustChangePassword?: boolean;
  sessionStartedAt?: number | null;
  lastLoginAt?: number | null;
  previousLoginAt?: number | null;
  lastLoginIp?: string | null;
  previousLoginIp?: string | null;
  // Enriched fields from GET /api/auth/me
  displayName?: string;
  photoUrl?: string | null;
  hasEmployeeProfile?: boolean;
  employeeId?: number | null;
  permissions?: string[];
  /** Daily Face unlock state of this session. Absent (old backend) = off. */
  faceLock?: FaceLock;
};

export type LoginMode = "admin" | "employee";

export async function login(username: string, password: string, mode?: LoginMode) {
  return postJSON<{ ok: true; user: SessionUser }>("/api/auth/login", {
    username,
    password,
    ...(mode ? { mode } : {}),
  });
}

export async function logout() {
  return postJSON<{ ok: true }>("/api/auth/logout", {});
}

export async function me() {
  return getJSON<{ user: SessionUser }>("/api/auth/me");
}

export async function changePassword(currentPassword: string, newPassword: string) {
  return postJSON<{ ok: true; reauth_required: boolean }>("/api/auth/change-password", {
    currentPassword,
    newPassword,
  });
}

export async function recoverInfo() {
  return getJSON<{ enabled: boolean }>("/api/auth/recover-info");
}

export async function recoverPassword(
  username: string,
  recoverySecret: string,
  newPassword: string
) {
  return postJSON<{ ok: true }>("/api/auth/recover-password", {
    username,
    recoverySecret,
    newPassword,
  });
}
