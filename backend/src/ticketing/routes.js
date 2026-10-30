// REST surface for Ticketing (rules in ./db.js and ./tickets.js, engine in
// ./engine.js, design in docs/ticketing-plan.md). server.js mounts it at
// /api/ticketing only when TICKETING_ENABLED=1.
//
//   GET    /config                       { enabled, canAdmin, canWrite }
//
// Tickets — everyone signed in reads; admin + operator write:
//   GET    /tickets?view=mine|open|closed&from=&to=   { tickets } — range in epoch
//          ms (from inclusive, to exclusive): open tabs by opened time, Done by closed time
//   GET    /tickets/counts?from=&to=     { open, mine, closed, openBefore } — no range = all time (sidebar badge)
//   GET    /tickets/:id                  { ticket, events, notes }
//   POST   /tickets                      { chatId, messageId } → manual open
//   POST   /tickets/:id/close            { reason: done | not_a_ticket }
//   POST   /tickets/:id/reopen
//   PATCH  /tickets/:id                  { category }
//   POST   /tickets/:id/notes            { body }
//   GET    /picker/groups                tagged groups (New ticket)
//   GET    /picker/messages?chatId=      latest client messages of one
//   GET    /settings                     { open, close, ask, categories }
//
// Admin only:
//   PUT    /settings                     replace any of the four lists
//   GET    /tags, POST /tags, PATCH /tags/:id, DELETE /tags/:id
//   GET    /groups/available
//   POST   /tags/:id/groups              { chatIds[] }; 409 if one is in another tag
//   DELETE /tags/:id/groups/:chatId
//
// Every write is CSRF-protected. All data is scoped to the company session
// (503 while none is paired). Ticket writes emit `ticketing:changed { ids }`
// to the session room; the page refetches through REST.

import express from "express";

import { requireAuth } from "../middleware/requireAuth.js";
import { requireCsrf } from "../middleware/requireCsrf.js";
import { requireRole } from "../middleware/requireRole.js";
import { asyncRoute } from "../util/httpError.js";
import { getCompanySession } from "../whatsapp/db.js";

import {
  listTags,
  listAvailableGroups,
  createTag,
  updateTag,
  deleteTag,
  addGroups,
  removeGroup,
} from "./db.js";
import {
  addNote,
  closeTicketByHand,
  getSettings,
  listTickets,
  openTicketByHand,
  pickerGroups,
  pickerMessages,
  reopenTicket,
  saveSettings,
  setCategory,
  ticketCounts,
  ticketDetail,
} from "./tickets.js";

const router = express.Router();
const adminOnly = requireRole("admin");
const writer = requireRole("admin", "operator");
// Who is acting, for the owner-or-admin rule on close / reopen.
const viewerOf = (req) => ({ id: req.user.id, role: req.user.role });

function parseId(raw, what) {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) {
    const e = new Error(`invalid ${what} id`);
    e.status = 400;
    throw e;
  }
  return id;
}

const tagNotFound = (res) => res.status(404).json({ error: "tag not found", code: "tag_not_found" });
const ticketNotFound = (res) => res.status(404).json({ error: "ticket not found", code: "ticket_not_found" });

/** Tells the open Tickets pages; runs after the response. */
function changed(req, ids) {
  req.app.get("io")?.to(`wa:${req.companySessionId}`).emit("ticketing:changed", { ids });
}

router.use(requireAuth());

router.get(
  "/config",
  asyncRoute(async (req, res) => {
    res.json({
      enabled: true,
      canAdmin: req.user.role === "admin",
      canWrite: req.user.role === "admin" || req.user.role === "operator",
    });
  })
);

// Everything below works on the company session.
router.use(
  asyncRoute(async (req, res, next) => {
    const sess = await getCompanySession();
    if (!sess) return res.status(503).json({ error: "company WhatsApp not paired", code: "no_company_session" });
    req.companySessionId = sess.id;
    next();
  })
);

// ---------- tickets ----------

/** `?from=&to=` (epoch ms, from inclusive, to exclusive; either may be missing). 400 when malformed. */
function parseRange(q) {
  const one = (raw, name) => {
    if (raw === undefined || raw === "") return null;
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < 0) {
      const e = new Error(`invalid ${name}`);
      e.status = 400;
      throw e;
    }
    return n;
  };
  const range = { from: one(q.from, "from"), to: one(q.to, "to") };
  if (range.from != null && range.to != null && range.to <= range.from) {
    const e = new Error("the range ends before it starts");
    e.status = 400;
    throw e;
  }
  return range;
}

router.get(
  "/tickets",
  asyncRoute(async (req, res) => {
    const view = String(req.query.view || "open");
    const range = parseRange(req.query);
    const tickets =
      view === "closed"
        ? await listTickets(req.companySessionId, { status: "closed", ...range })
        : await listTickets(req.companySessionId, {
            status: "open",
            mineUserId: view === "mine" ? req.user.id : null,
            ...range,
          });
    res.json({ tickets });
  })
);

router.get(
  "/tickets/counts",
  asyncRoute(async (req, res) => {
    res.json(await ticketCounts(req.companySessionId, req.user.id, parseRange(req.query)));
  })
);

router.get(
  "/tickets/:id",
  asyncRoute(async (req, res) => {
    const out = await ticketDetail(req.companySessionId, parseId(req.params.id, "ticket"));
    if (!out) return ticketNotFound(res);
    res.json(out);
  })
);

router.post(
  "/tickets",
  writer,
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const id = await openTicketByHand(req.companySessionId, req.user.id, req.body || {});
    res.status(201).json(await ticketDetail(req.companySessionId, id));
    changed(req, [id]);
  })
);

router.post(
  "/tickets/:id/close",
  writer,
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id, "ticket");
    const ok = await closeTicketByHand(req.companySessionId, id, viewerOf(req), req.body?.reason);
    const out = await ticketDetail(req.companySessionId, id);
    if (!out) return ticketNotFound(res);
    if (!ok) return res.status(409).json({ error: "This ticket is already closed.", code: "not_open" });
    res.json(out);
    changed(req, [id]);
  })
);

router.post(
  "/tickets/:id/reopen",
  writer,
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id, "ticket");
    const ok = await reopenTicket(req.companySessionId, id, viewerOf(req));
    const out = await ticketDetail(req.companySessionId, id);
    if (!out) return ticketNotFound(res);
    if (!ok) return res.status(409).json({ error: "This ticket is already open.", code: "not_closed" });
    res.json(out);
    changed(req, [id]);
  })
);

router.patch(
  "/tickets/:id",
  writer,
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id, "ticket");
    if (!(await setCategory(req.companySessionId, id, req.user.id, req.body?.category))) return ticketNotFound(res);
    res.json(await ticketDetail(req.companySessionId, id));
    changed(req, [id]);
  })
);

router.post(
  "/tickets/:id/notes",
  writer,
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id, "ticket");
    if (!(await addNote(req.companySessionId, id, req.user.id, req.body?.body))) return ticketNotFound(res);
    res.status(201).json(await ticketDetail(req.companySessionId, id));
    changed(req, [id]);
  })
);

router.get(
  "/picker/groups",
  writer,
  asyncRoute(async (req, res) => {
    res.json({ groups: await pickerGroups(req.companySessionId) });
  })
);

router.get(
  "/picker/messages",
  writer,
  asyncRoute(async (req, res) => {
    res.json({ messages: await pickerMessages(req.companySessionId, String(req.query.chatId || "")) });
  })
);

// ---------- settings ----------

router.get(
  "/settings",
  asyncRoute(async (_req, res) => {
    res.json(await getSettings());
  })
);

router.put(
  "/settings",
  adminOnly,
  requireCsrf(),
  asyncRoute(async (req, res) => {
    res.json(await saveSettings(req.body || {}));
  })
);

// ---------- group tags (admin) ----------

router.get(
  "/tags",
  adminOnly,
  asyncRoute(async (req, res) => {
    res.json({ tags: await listTags(req.companySessionId) });
  })
);

router.post(
  "/tags",
  adminOnly,
  requireCsrf(),
  asyncRoute(async (req, res) => {
    res.status(201).json({ tag: await createTag(req.companySessionId, req.user.id, req.body || {}) });
  })
);

router.patch(
  "/tags/:id",
  adminOnly,
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const tag = await updateTag(req.companySessionId, parseId(req.params.id, "tag"), req.body || {});
    if (!tag) return tagNotFound(res);
    res.json({ tag });
  })
);

router.delete(
  "/tags/:id",
  adminOnly,
  requireCsrf(),
  asyncRoute(async (req, res) => {
    if (!(await deleteTag(req.companySessionId, parseId(req.params.id, "tag")))) return tagNotFound(res);
    res.json({ ok: true });
  })
);

router.get(
  "/groups/available",
  adminOnly,
  asyncRoute(async (req, res) => {
    res.json({ groups: await listAvailableGroups(req.companySessionId) });
  })
);

router.post(
  "/tags/:id/groups",
  adminOnly,
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const tag = await addGroups(req.companySessionId, parseId(req.params.id, "tag"), req.body?.chatIds, req.user.id);
    if (!tag) return tagNotFound(res);
    res.json({ tag });
  })
);

router.delete(
  "/tags/:id/groups/:chatId",
  adminOnly,
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const ok = await removeGroup(req.companySessionId, parseId(req.params.id, "tag"), String(req.params.chatId));
    if (!ok) return res.status(404).json({ error: "that group is not in this tag", code: "group_not_in_tag" });
    res.json({ ok: true });
  })
);

export default router;
