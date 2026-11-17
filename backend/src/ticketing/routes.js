// REST surface for Ticketing (rules in ./db.js and ./tickets.js, engine in
// ./engine.js, design in docs/ticketing-plan.md). server.js mounts it at
// /api/ticketing only when TICKETING_ENABLED=1.
//
//   GET    /config                       { enabled, canAdmin, canWrite }
//
// Tickets — everyone signed in reads; admin + operator write:
//   GET    /tickets?tab=mine|tagged|open|waiting|overdue|done&q=&priority=&category=&openedBy=&closedBy=&tagId=&source=&from=&to=
//          { tickets, limited } — from/to (epoch ms, from inclusive, to exclusive)
//          apply to the done tab only (by closed time); open tabs show everything, the viewer's own
//          first (assigned to them or @mentioned in a note); each row's `forMe` { assigned, mentioned } says why
//   GET    /tickets/summary?dayStart=&from=&to=   stats row + tab counts (`openNow` = sidebar badge)
//   GET    /tickets/filter-options       { users, closers, tags } for the "Opened by", "Closed by" and "Tag" filters
//   GET    /tickets/by-employee?from=&to=   { counts: [{ userId, done, pending }] }: done = tickets the
//          person closed (closed time in from/to, epoch ms), pending = their own tickets not done
//   GET    /tickets/:id                  { ticket, events, messages, notes }
//   POST   /tickets                      New ticket form, or { chatId, messageId } (chat menu)
//   PATCH  /tickets/:id                  { status?, closeReason?, priority?, category?, assigneeUserId? }
//                                        closing: any writer; reopening: the owner, whoever closed it, or an admin;
//                                        assigneeUserId (null = unassign): any enabled admin/operator, not on a done
//                                        ticket (409 ticket_closed); else 400 unknown_assignee
//   POST   /tickets/:id/notes            { body, mentions?: [{ userId }] }; each mentioned teammate
//                                        (not the writer) gets `ticket:mention` in their user:<id> room
//   POST   /tickets/:id/messages         { chatId, messageId, reopen? } "Attach to ticket" (chat menu):
//                                        a client message onto a ticket of the same Group tag
//   GET    /picker/groups                tagged groups (New ticket)
//   GET    /picker/messages?chatId=      latest client messages of one
//   GET    /picker/tickets?chatId=&messageId=&q=   the group's client's tickets, for "Attach to ticket"
//   GET    /settings                     { categories, sla }
//
// Admin only:
//   PUT    /settings                     replace the categories / SLA minutes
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
  attachMessage,
  createTicketByHand,
  employeeTicketCounts,
  filterOptions,
  getSettings,
  listTickets,
  pickerGroups,
  pickerMessages,
  pickerTickets,
  saveSettings,
  ticketDetail,
  ticketSummary,
  updateTicket,
} from "./tickets.js";

const router = express.Router();
const adminOnly = requireRole("admin");
const writer = requireRole("admin", "operator");
// Who is acting, for the owner-or-admin rule on close / reopen. Never from the body.
const actorOf = (req) => ({ id: req.user.id, role: req.user.role });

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

/** One optional epoch-ms query value. 400 when malformed. */
function parseTime(raw, name) {
  if (raw === undefined || raw === "") return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) {
    const e = new Error(`invalid ${name}`);
    e.status = 400;
    throw e;
  }
  return n;
}

/** `?from=&to=` (from inclusive, to exclusive; either may be missing). */
function parseRange(q) {
  const range = { from: parseTime(q.from, "from"), to: parseTime(q.to, "to") };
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
    const q = req.query;
    res.json(
      await listTickets(req.companySessionId, req.user.id, {
        tab: q.tab === undefined ? "open" : String(q.tab),
        q: q.q === undefined ? "" : String(q.q),
        priority: q.priority === undefined ? null : String(q.priority),
        category: q.category ? String(q.category) : null,
        openedBy: q.openedBy ? parseId(q.openedBy, "user") : null,
        closedBy: q.closedBy ? parseId(q.closedBy, "user") : null,
        tagId: q.tagId ? parseId(q.tagId, "tag") : null,
        source: q.source === undefined ? null : String(q.source),
        // Tickets assigned to the viewer or with a note @mentioning them lead the open tabs.
        forMeFirst: true,
        ...parseRange(q),
      })
    );
  })
);

router.get(
  "/tickets/summary",
  asyncRoute(async (req, res) => {
    const now = Date.now();
    // No dayStart (the sidebar badge): the server's own midnight.
    const dayStart = parseTime(req.query.dayStart, "dayStart") ?? new Date(now).setHours(0, 0, 0, 0);
    res.json(await ticketSummary(req.companySessionId, req.user.id, { now, dayStart, ...parseRange(req.query) }));
  })
);

router.get(
  "/tickets/filter-options",
  asyncRoute(async (req, res) => {
    res.json(await filterOptions(req.companySessionId));
  })
);

// Before /tickets/:id, which would read "by-employee" as an id.
router.get(
  "/tickets/by-employee",
  asyncRoute(async (req, res) => {
    res.json({ counts: await employeeTicketCounts(req.companySessionId, parseRange(req.query)) });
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
    const id = await createTicketByHand(req.companySessionId, req.user.id, req.body || {});
    res.status(201).json(await ticketDetail(req.companySessionId, id));
    changed(req, [id]);
  })
);

router.patch(
  "/tickets/:id",
  writer,
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id, "ticket");
    if (!(await updateTicket(req.companySessionId, id, actorOf(req), req.body || {}))) return ticketNotFound(res);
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
    const out = await addNote(req.companySessionId, id, req.user.id, req.body?.body, req.body?.mentions);
    if (!out) return ticketNotFound(res);
    res.status(201).json(await ticketDetail(req.companySessionId, id));
    changed(req, [id]);
    // A teammate @mentioned in the note hears about it in their own room only.
    // The client alerts like a chat-note mention (sound + desktop card); this
    // module never reaches the push / FCM fan-out.
    const io = req.app.get("io");
    const preview = out.body.length > 140 ? `${out.body.slice(0, 140)}…` : out.body;
    for (const m of out.mentions) {
      if (m.userId === req.user.id) continue;
      io?.to(`user:${m.userId}`).emit("ticket:mention", {
        sessionId: req.companySessionId,
        ticketId: id,
        ticketNo: out.ticketNo,
        subject: out.subject,
        fromUserId: req.user.id,
        fromUserName: out.authorName,
        preview,
        ts: out.at,
      });
    }
  })
);

router.post(
  "/tickets/:id/messages",
  writer,
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id, "ticket");
    const out = await attachMessage(req.companySessionId, id, actorOf(req), req.body || {});
    if (!out) return ticketNotFound(res);
    res.json(await ticketDetail(req.companySessionId, id));
    changed(req, out.movedFrom ? [id, out.movedFrom] : [id]);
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

router.get(
  "/picker/tickets",
  writer,
  asyncRoute(async (req, res) => {
    const q = req.query;
    res.json(
      await pickerTickets(req.companySessionId, actorOf(req), {
        chatId: String(q.chatId || ""),
        messageId: String(q.messageId || ""),
        q: String(q.q || ""),
        scope: String(q.scope || ""),
      })
    );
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
