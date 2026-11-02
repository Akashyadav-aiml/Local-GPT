// GET /api/downloads/:token — serves a file parked by createDownloadTicket()
// (util/download-tickets.js) as an attachment, to the user who made it.

import express from "express";

import { requireAuth } from "../middleware/requireAuth.js";
import { getDownloadTicket } from "../util/download-tickets.js";

const router = express.Router();

router.get("/:token", requireAuth(), (req, res) => {
  const t = getDownloadTicket(req.params.token, req.user.id);
  if (!t) {
    return res
      .status(404)
      .json({ error: "This download link has expired. Try again.", code: "download_expired" });
  }
  res.set("Content-Type", t.contentType);
  res.set("Content-Disposition", `attachment; filename="${t.filename}"`);
  res.set("Content-Length", String(t.body.length));
  res.set("Cache-Control", "no-store");
  res.end(t.body);
});

export default router;
