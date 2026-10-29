// Employees module client: custom roles (`/api/employees/roles`) and the
// password rule shared by the New and Edit employee forms.
import { deleteJSON, getJSON, patchJSON, postJSON, putJSON } from "./api";
import type { EmployeeRole, EmployeeRoleColor } from "./types";

/** Same palette as chat tags; mirrors ROLE_COLORS in backend/src/hr/roles.service.js. */
export const ROLE_COLORS: EmployeeRoleColor[] = ["gray", "red", "orange", "yellow", "green", "blue", "purple", "pink"];

export function listRoles() {
  return getJSON<EmployeeRole[]>("/api/employees/roles");
}

export function createRole(body: {
  name: string;
  description?: string | null;
  color?: EmployeeRoleColor | null;
  /** Existing employees to put in the new role (moves them from their old one). */
  employee_ids?: number[];
}) {
  return postJSON<EmployeeRole>("/api/employees/roles", body);
}

/** The role's current members become exactly these employees. */
export function setRoleMembers(id: number, employeeIds: number[]) {
  return putJSON<EmployeeRole & { added: number; removed: number }>(`/api/employees/roles/${id}/members`, {
    employee_ids: employeeIds,
  });
}

export function updateRole(
  id: number,
  body: { name?: string; description?: string | null; color?: EmployeeRoleColor | null }
) {
  return patchJSON<EmployeeRole>(`/api/employees/roles/${id}`, body);
}

export function deleteRole(id: number) {
  return deleteJSON<{ ok: true; unassigned: number }>(`/api/employees/roles/${id}`);
}

/**
 * Client copy of the server's validatePasswordPolicy (backend/src/auth/
 * password.js): 12–24 characters, at least 3 of lowercase, uppercase, digit,
 * symbol. The server checks again; change both together.
 */
export function passwordPolicyError(plain: string): string | null {
  if (plain.length < 12) return "Use at least 12 characters.";
  if (plain.length > 24) return "Use at most 24 characters.";
  let classes = 0;
  if (/[a-z]/.test(plain)) classes++;
  if (/[A-Z]/.test(plain)) classes++;
  if (/[0-9]/.test(plain)) classes++;
  if (/[^A-Za-z0-9]/.test(plain)) classes++;
  if (classes < 3) return "Use at least 3 of: lowercase, uppercase, a number, a symbol.";
  return null;
}

/**
 * The user-facing message of a failed API call plus the form field the server
 * blamed (`{ error, field }` bodies from the HR routes), for inline errors.
 */
export function apiFailure(e: unknown, fallback: string): { message: string; field: string | null } {
  const message = e instanceof Error && e.message ? e.message : fallback;
  const body = e && typeof e === "object" && "body" in e ? e.body : null;
  const field =
    body && typeof body === "object" && "field" in body && typeof body.field === "string" ? body.field : null;
  return { message, field };
}
