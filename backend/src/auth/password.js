import crypto from "crypto";
import bcrypt from "bcryptjs";

// Tunable via BCRYPT_COST env (range 10..15). Default 12 is the OWASP minimum
// for 2024; bump to 13 if hardware allows. Higher cost slows login linearly.
const COST = Math.min(
  15,
  Math.max(10, Number(process.env.BCRYPT_COST) || 12)
);

function pepper() {
  const p = process.env.AUTH_PEPPER;
  if (!p || p.length < 32) {
    throw new Error("AUTH_PEPPER missing or < 32 chars");
  }
  return p;
}

function pepperedInput(plain) {
  return crypto.createHmac("sha256", pepper()).update(plain).digest("base64");
}

export async function hashPassword(plain) {
  return bcrypt.hash(pepperedInput(plain), COST);
}

export async function verifyPassword(plain, hash) {
  if (!hash) return false;
  try {
    return await bcrypt.compare(pepperedInput(plain), hash);
  } catch {
    return false;
  }
}

export function validatePasswordPolicy(plain) {
  if (typeof plain !== "string") return "password required";
  if (plain.length < 12) return "password must be at least 12 characters";
  if (plain.length > 24) return "password must be at most 24 characters";
  let classes = 0;
  if (/[a-z]/.test(plain)) classes++;
  if (/[A-Z]/.test(plain)) classes++;
  if (/[0-9]/.test(plain)) classes++;
  if (/[^A-Za-z0-9]/.test(plain)) classes++;
  if (classes < 3) return "password must include at least 3 of: lowercase, uppercase, digit, symbol";
  return null;
}

// Crypto-random temp password meeting validatePasswordPolicy.
// Confusables (0/O, 1/l/I) omitted to reduce hand-off errors.
export function generateTempPassword() {
  const lower = "abcdefghjkmnpqrstuvwxyz";
  const upper = "ABCDEFGHJKMNPQRSTUVWXYZ";
  const digits = "23456789";
  const symbols = "!@#$%^&*";
  const pick = (set, n) => {
    const out = [];
    for (let i = 0; i < n; i++) out.push(set[crypto.randomInt(set.length)]);
    return out;
  };
  const chars = [
    ...pick(lower, 4),
    ...pick(upper, 4),
    ...pick(digits, 4),
    ...pick(symbols, 2),
  ];
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}
