import path from "path";
import fs from "fs/promises";
import { fileURLToPath } from "url";
import sharp from "sharp";

const ALLOWED_MIME = new Set(["image/jpeg", "image/png", "image/webp"]);
const MAX_BYTES = Number(process.env.HR_AVATAR_MAX_BYTES) || 2 * 1024 * 1024;
const MAX_DIM = 4096;
const FINAL_DIM = 512;

// Resolve relative to the backend module dir so the path is stable regardless
// of where the process was started from (cwd may be project root or backend/
// depending on the launcher). Previously this used path.resolve(cwd) which
// produced `backend/backend/uploads/...` when started from the repo root.
const BACKEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export function getAvatarDir() {
  const raw = process.env.HR_AVATAR_DIR || "uploads/avatars";
  // Absolute paths used verbatim. Relative paths anchor at the backend module dir.
  return path.isAbsolute(raw) ? raw : path.resolve(BACKEND_DIR, raw);
}

export async function ensureAvatarDir() {
  const dir = getAvatarDir();
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

export async function processUpload({ userId, file }) {
  if (!file) throw httpErr(400, "file part 'photo' required");
  if (!ALLOWED_MIME.has(file.mimetype)) throw httpErr(400, "only jpeg/png/webp accepted", "photo");
  if (file.size > MAX_BYTES) throw httpErr(400, "file too large", "photo");

  let buf;
  try {
    buf = await fs.readFile(file.path);
  } finally {
    fs.unlink(file.path).catch(() => {});
  }

  let pipeline;
  try {
    const meta = await sharp(buf).metadata();
    if ((meta.width || 0) > MAX_DIM || (meta.height || 0) > MAX_DIM) {
      throw httpErr(400, `image larger than ${MAX_DIM}px`, "photo");
    }
    pipeline = sharp(buf).rotate().resize({ width: FINAL_DIM, height: FINAL_DIM, fit: "cover" }).jpeg({ quality: 85, mozjpeg: false });
  } catch (e) {
    if (e.status) throw e;
    throw httpErr(400, "could not decode image", "photo");
  }

  const dir = await ensureAvatarDir();
  const fname = `${userId}.jpg`;
  const dest = path.join(dir, fname);
  const tmp = `${dest}.tmp`;
  const out = await pipeline.toBuffer();
  await fs.writeFile(tmp, out);
  await fs.rename(tmp, dest);
  return { relativePath: `/api/employees/${userId}/photo`, diskPath: dest };
}

export async function resolvePhotoForUser(userId) {
  const dir = await ensureAvatarDir();
  const candidate = path.join(dir, `${userId}.jpg`);
  try {
    await fs.access(candidate);
    return { diskPath: candidate, mime: "image/jpeg" };
  } catch {
    return null;
  }
}

function httpErr(status, message, field = null) {
  const err = new Error(message);
  err.status = status;
  err.field = field;
  return err;
}
