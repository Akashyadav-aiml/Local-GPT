import { getPool } from "../auth/db.js";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS hr_departments (
  id           SERIAL PRIMARY KEY,
  name         TEXT NOT NULL,
  name_lc      TEXT NOT NULL UNIQUE,
  archived     BOOLEAN NOT NULL DEFAULT FALSE,
  created_at   BIGINT NOT NULL,
  archived_at  BIGINT
);

CREATE TABLE IF NOT EXISTS hr_employees (
  id                  SERIAL PRIMARY KEY,
  user_id             INTEGER NOT NULL UNIQUE REFERENCES auth_users(id) ON DELETE CASCADE,
  name                TEXT NOT NULL,
  email               TEXT NOT NULL,
  email_lc            TEXT NOT NULL,
  phone               TEXT,
  job_title           TEXT,
  department_id       INTEGER REFERENCES hr_departments(id) ON DELETE RESTRICT,
  manager_id          INTEGER REFERENCES hr_employees(id) ON DELETE SET NULL,
  employment_status   TEXT NOT NULL DEFAULT 'active'
                        CHECK (employment_status IN ('active','on_leave','terminated')),
  joining_date        BIGINT,
  photo_url           TEXT,
  bio                 TEXT,
  created_at          BIGINT NOT NULL,
  updated_at          BIGINT NOT NULL,
  terminated_at       BIGINT
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_hr_employees_email_active
  ON hr_employees(email_lc)
  WHERE employment_status <> 'terminated';

CREATE INDEX IF NOT EXISTS ix_hr_employees_department ON hr_employees(department_id, employment_status);
CREATE INDEX IF NOT EXISTS ix_hr_employees_manager ON hr_employees(manager_id);
CREATE INDEX IF NOT EXISTS ix_hr_employees_status ON hr_employees(employment_status);

-- Custom roles, defined by admins on the Employees page. Not the portal's
-- access role (auth_users.role admin|operator|viewer): a role here is a label
-- only and grants nothing. Deleting one unassigns its employees.
CREATE TABLE IF NOT EXISTS hr_roles (
  id           SERIAL PRIMARY KEY,
  name         TEXT NOT NULL,
  name_lc      TEXT NOT NULL UNIQUE,
  description  TEXT,
  color        TEXT,
  created_at   BIGINT NOT NULL,
  created_by   INTEGER REFERENCES auth_users(id) ON DELETE SET NULL
);

ALTER TABLE hr_employees
  ADD COLUMN IF NOT EXISTS role_id INTEGER REFERENCES hr_roles(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS ix_hr_employees_role ON hr_employees(role_id);
`;

export async function initHrSchema() {
  await getPool().query(SCHEMA_SQL);
}
