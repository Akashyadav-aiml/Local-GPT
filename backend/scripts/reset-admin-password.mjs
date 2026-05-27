// One-shot local helper: rehash every auth_users row with the CURRENT AUTH_PEPPER
// using the bootstrap password. Use after rotating AUTH_PEPPER on a dev DB so old
// rows (hashed under the previous pepper) can log in again. Reads BOOTSTRAP_ADMIN_PASSWORD
// for the new plaintext.
//
// Usage: node backend/scripts/reset-admin-password.mjs [username]
//   - With no arg: resets ONLY the bootstrap admin (BOOTSTRAP_ADMIN_USER).
//   - With a username: resets just that one row.
//
// Refuses to run in NODE_ENV=production.

import "dotenv/config";
import pg from "pg";
import { hashPassword } from "../src/auth/password.js";

if (process.env.NODE_ENV === "production") {
  console.error("refusing to run in production");
  process.exit(1);
}

const targetArg = process.argv[2];
const adminUser = (process.env.BOOTSTRAP_ADMIN_USER || "").trim();
const newPass = process.env.BOOTSTRAP_ADMIN_PASSWORD || "";

if (!newPass) {
  console.error("BOOTSTRAP_ADMIN_PASSWORD missing in env");
  process.exit(1);
}

const target = (targetArg || adminUser).trim();
if (!target) {
  console.error("no target username (pass as arg or set BOOTSTRAP_ADMIN_USER)");
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const hash = await hashPassword(newPass);
const { rowCount } = await pool.query(
  `UPDATE auth_users SET password_hash = $1, must_change_password = FALSE WHERE username_lc = $2`,
  [hash, target.toLowerCase()]
);
await pool.query(`DELETE FROM auth_sessions WHERE user_id IN (SELECT id FROM auth_users WHERE username_lc = $1)`, [target.toLowerCase()]);
await pool.end();

if (rowCount === 0) {
  console.error(`no row found for username='${target}'`);
  process.exit(2);
}
console.log(`reset password for '${target}'; revoked existing sessions`);
