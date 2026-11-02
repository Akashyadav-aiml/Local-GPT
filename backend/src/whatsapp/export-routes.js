// Bulk export (Phase 3H).
//
//   POST /api/wa/company/export/chat/:chatId  → CSV transcript download
//
// Streams a CSV directly to the client — no async job queue, no on-disk
// staging file. Works for any chat size because we stream in 1k-row
// pages instead of loading the whole conversation. Auth + CSRF protected
// like every other write surface (a download IS a side effect — produces
// an audit row).
//
// With `X-Download-Ticket: 1` (the Android app, which can't save a file the
// page builds) the CSV is collected instead and the answer is a short-lived
// GET link (util/download-tickets.js).

import express from "express";

import { requireAuth } from "../middleware/requireAuth.js";
import { requireCsrf } from "../middleware/requireCsrf.js";
import { requireRole } from "../middleware/requireRole.js";
import { asyncRoute } from "../util/httpError.js";
import { logger } from "../util/logger.js";
import { createDownloadTicket, wantsDownloadTicket } from "../util/download-tickets.js";
import { pool } from "../../db.js";
import { getCompanySession } from "./db.js";
import { recordActivity as collabRecordActivity } from "./collab.js";

const router = express.Router();

async function loadCompanySession(req, res, next) {
  try {
    const sess = await getCompanySession();
    if (!sess) return res.status(503).json({ error: "company WhatsApp not paired" });
    req.companySession = sess;
    next();
  } catch (e) {
    next(e);
  }
}

function csvCell(v) {
  if (v == null) return "";
  const s = String(v).replace(/"/g, '""');
  if (/[",\r\n]/.test(s)) return `"${s}"`;
  return s;
}

router.post(
  "/chat/:chatId",
  requireAuth(),
  requireRole("admin", "operator"),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    const { chatId } = req.params;
    const filename = `chat-${chatId.replace(/[^A-Za-z0-9._-]/g, "_")}-${Date.now()}.csv`;
    const asTicket = wantsDownloadTicket(req);
    const chunks = [];
    const write = asTicket ? (s) => chunks.push(s) : (s) => res.write(s);
    if (!asTicket) {
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    }
    write("ts,iso,direction,sender,sender_name,sender_role,type,text,media_url,filename\r\n");

    const PAGE = 1000;
    let lastTs = 0;
    let totalRows = 0;
    while (true) {
      const { rows } = await pool.query(
        `SELECT m.id, m.ts, m.from_me, m.sender, m.push_name, m.type, m.text,
                m.media_url, m.filename, m.sender_role, m.sender_name,
                COALESCE(
                  ct.custom_name, ct.push_name, ct.name, ct.verified_name,
                  ct.notify, m.push_name
                ) AS incoming_sender_name
           FROM messages m
           LEFT JOIN contacts ct
             ON ct.session_id = m.session_id
            AND ct.jid        = m.sender
            AND ct.jid       <> m.chat_id
          WHERE m.session_id = $1 AND m.chat_id = $2 AND m.ts > $3
          ORDER BY m.ts ASC, m.id ASC
          LIMIT $4`,
        [sess.id, chatId, lastTs, PAGE]
      );
      if (rows.length === 0) break;
      for (const r of rows) {
        const ts = Number(r.ts);
        const iso = new Date(ts).toISOString();
        const direction = r.from_me ? "out" : "in";
        const senderName = r.from_me
          ? r.sender_name || ""
          : r.incoming_sender_name || r.push_name || "";
        const senderRole = r.from_me ? r.sender_role || "" : "";
        write(
          [
            ts,
            iso,
            direction,
            r.sender || "",
            senderName,
            senderRole,
            r.type || "",
            r.text || "",
            r.media_url || "",
            r.filename || "",
          ]
            .map(csvCell)
            .join(",") + "\r\n"
        );
        lastTs = Math.max(lastTs, ts);
      }
      totalRows += rows.length;
      if (rows.length < PAGE) break;
    }
    if (asTicket) {
      const url = createDownloadTicket({
        userId: req.user.id,
        body: Buffer.from(chunks.join(""), "utf8"),
        contentType: "text/csv; charset=utf-8",
        filename,
      });
      res.json({ url, filename });
    } else {
      res.end();
    }
    collabRecordActivity(sess.id, chatId, req.user.id, "export_chat", {
      rows: totalRows,
    }).catch(() => {});
    logger.info(
      { userId: req.user.id, sessionId: sess.id, chatId, rows: totalRows },
      "chat_export_streamed"
    );
  })
);

export default router;
