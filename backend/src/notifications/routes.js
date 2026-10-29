// REST surface for per-user notification preferences.
//
// GET    /api/notification-settings        → caller's settings (auto-created on first hit)
// PATCH  /api/notification-settings        → partial update
// POST   /api/notification-settings/sound  → upload a custom chime (multipart field "sound")
// GET    /api/notification-settings/sound  → the caller's own chime (bytes)
// DELETE /api/notification-settings/sound  → back to the default chime
//
// Every change is also sent to every open device of the user (socket event
// `notification_settings`). Auth: every route requires a valid session
// cookie; writes are CSRF-protected like every other mutating endpoint.

import express from "express";
import multer from "multer";

import { requireAuth } from "../middleware/requireAuth.js";
import { requireCsrf } from "../middleware/requireCsrf.js";
import { asyncRoute } from "../util/httpError.js";

import {
  getOrCreateSettings,
  updateSettings,
  saveCustomSound,
  getCustomSound,
  deleteCustomSound,
  sniffAudioMime,
  cleanSoundName,
  NOTIFICATION_SOUND_MAX_BYTES,
} from "./db.js";

const router = express.Router();

// Every other open tab and the phone/desktop apps switch to the new settings
// at once; otherwise a change applied there only after a reload.
function broadcast(req, settings) {
  req.app.get("io")?.to(`user:${req.user.id}`).emit("notification_settings", settings);
}

// Kept in memory: the file goes straight into Postgres, capped at 1 MB.
const soundUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: NOTIFICATION_SOUND_MAX_BYTES, files: 1 },
}).single("sound");

router.post(
  "/sound",
  requireAuth(),
  requireCsrf(),
  (req, res, next) => {
    soundUpload(req, res, (err) => {
      if (!err) return next();
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(413).json({ error: "The sound must be 1 MB or smaller.", field: "sound" });
      }
      return res.status(400).json({ error: 'Upload one audio file as "sound".', field: "sound" });
    });
  },
  asyncRoute(async (req, res) => {
    const file = req.file;
    if (!file) return res.status(400).json({ error: "Choose an audio file.", field: "sound" });
    const mime = sniffAudioMime(file.buffer);
    if (!mime) {
      return res
        .status(415)
        .json({ error: "That isn't an audio file. Use MP3, WAV, OGG, M4A, AAC, WebM or FLAC.", field: "sound" });
    }
    const settings = await saveCustomSound(req.user.id, {
      name: cleanSoundName(file.originalname),
      mime,
      data: file.buffer,
    });
    broadcast(req, settings);
    res.json(settings);
  })
);

router.get(
  "/sound",
  requireAuth(),
  asyncRoute(async (req, res) => {
    const sound = await getCustomSound(req.user.id);
    if (!sound) return res.status(404).json({ error: "no custom sound" });
    res.setHeader("Content-Type", sound.mime);
    res.setHeader("Content-Length", String(sound.data.length));
    // The client asks for ?v=<updatedAt>, so a new upload is a new URL.
    res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
    res.setHeader("Content-Disposition", "inline");
    res.end(sound.data);
  })
);

router.delete(
  "/sound",
  requireAuth(),
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const settings = await deleteCustomSound(req.user.id);
    broadcast(req, settings);
    res.json(settings);
  })
);

router.get(
  "/",
  requireAuth(),
  asyncRoute(async (req, res) => {
    const settings = await getOrCreateSettings(req.user.id);
    res.json(settings);
  })
);

router.patch(
  "/",
  requireAuth(),
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const settings = await updateSettings(req.user.id, req.body || {});
    broadcast(req, settings);
    res.json(settings);
  })
);

export default router;
