// Custom chat lists (WhatsApp-style "+" filter chips above the chat list).
//
// Private to each user, scoped to the company session: a list is a name plus
// a set of chat ids. Members carry no session_id of their own; every query
// reaches them through a chat_lists row matched on (session_id, user_id).
//
//   GET    /api/wa/company/lists        — my lists, each with its chatIds
//   POST   /api/wa/company/lists        — { name, chatIds? } create
//   PUT    /api/wa/company/lists/:id    — { name?, chatIds? } rename and/or
//                                         replace the members
//   DELETE /api/wa/company/lists/:id    — delete (members cascade)
//
// Schema: initCollabSchema (collab.js).

import express from "express";

import { requireAuth } from "../middleware/requireAuth.js";
import { requireCsrf } from "../middleware/requireCsrf.js";
import { asyncRoute } from "../util/httpError.js";

import { pool } from "../../db.js";
import { getCompanySession } from "./db.js";

const router = express.Router();

const MAX_NAME = 40;
const MAX_LISTS = 20;
const MAX_CHATS = 1000;

async function loadCompanySession(req, res, next) {
  try {
    const sess = await getCompanySession();
    if (!sess) return res.status(503).json({ error: "Company WhatsApp is not linked yet." });
    req.companySession = sess;
    next();
  } catch (e) {
    next(e);
  }
}

function badRequest(res, error) {
  return res.status(400).json({ error });
}

/** undefined = not sent; otherwise a trimmed name or an error string. */
function parseName(raw) {
  if (raw === undefined) return { value: undefined };
  const name = typeof raw === "string" ? raw.trim().replace(/\s+/g, " ") : "";
  if (!name) return { error: "List name is required." };
  if (name.length > MAX_NAME) return { error: `List name can be at most ${MAX_NAME} characters.` };
  return { value: name };
}

function parseChatIds(raw) {
  if (raw === undefined) return { value: undefined };
  if (!Array.isArray(raw)) return { error: "chatIds must be a list." };
  const ids = [...new Set(raw.filter((x) => typeof x === "string" && x.length > 0 && x.length <= 200))];
  if (ids.length > MAX_CHATS) return { error: `A list can hold at most ${MAX_CHATS} chats.` };
  return { value: ids };
}

function nameTaken(e) {
  return e?.code === "23505";
}

async function listsFor(sessionId, userId) {
  const { rows } = await pool.query(
    `SELECT l.id, l.name, COALESCE(array_agg(m.chat_id ORDER BY m.added_at) FILTER (WHERE m.chat_id IS NOT NULL), '{}') AS chat_ids
       FROM chat_lists l
       LEFT JOIN chat_list_members m ON m.list_id = l.id
      WHERE l.session_id = $1 AND l.user_id = $2
      GROUP BY l.id
      ORDER BY l.created_at, l.id`,
    [sessionId, userId]
  );
  return rows.map((r) => ({ id: Number(r.id), name: r.name, chatIds: r.chat_ids }));
}

async function replaceMembers(client, listId, chatIds, now) {
  await client.query(`DELETE FROM chat_list_members WHERE list_id = $1`, [listId]);
  if (chatIds.length === 0) return;
  await client.query(
    `INSERT INTO chat_list_members (list_id, chat_id, added_at)
     SELECT $1, unnest($2::text[]), $3`,
    [listId, chatIds, now]
  );
}

router.get(
  "/",
  requireAuth(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    res.json(await listsFor(req.companySession.id, req.user.id));
  })
);

router.post(
  "/",
  requireAuth(),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const name = parseName(req.body?.name);
    if (name.error || name.value === undefined) return badRequest(res, name.error || "List name is required.");
    const chatIds = parseChatIds(req.body?.chatIds);
    if (chatIds.error) return badRequest(res, chatIds.error);

    const sessionId = req.companySession.id;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Serializes one user's creates, so parallel POSTs can't pass the cap.
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('chat_lists'), $1)`, [req.user.id]);
      const { rows: count } = await client.query(
        `SELECT COUNT(*)::int AS n FROM chat_lists WHERE session_id = $1 AND user_id = $2`,
        [sessionId, req.user.id]
      );
      if (count[0].n >= MAX_LISTS) {
        await client.query("ROLLBACK");
        return badRequest(res, `You can have at most ${MAX_LISTS} lists.`);
      }
      const now = Date.now();
      const { rows } = await client.query(
        `INSERT INTO chat_lists (session_id, user_id, name, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $4) RETURNING id`,
        [sessionId, req.user.id, name.value, now]
      );
      const id = Number(rows[0].id);
      await replaceMembers(client, id, chatIds.value ?? [], now);
      await client.query("COMMIT");
      res.status(201).json({ id, name: name.value, chatIds: chatIds.value ?? [] });
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      if (nameTaken(e)) return res.status(409).json({ error: "You already have a list with this name." });
      throw e;
    } finally {
      client.release();
    }
  })
);

router.put(
  "/:id",
  requireAuth(),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0 || id > 2147483647) return badRequest(res, "Invalid list.");
    const name = parseName(req.body?.name);
    if (name.error) return badRequest(res, name.error);
    const chatIds = parseChatIds(req.body?.chatIds);
    if (chatIds.error) return badRequest(res, chatIds.error);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const now = Date.now();
      const { rows } = await client.query(
        `UPDATE chat_lists SET name = COALESCE($4, name), updated_at = $5
          WHERE id = $1 AND session_id = $2 AND user_id = $3
        RETURNING id`,
        [id, req.companySession.id, req.user.id, name.value ?? null, now]
      );
      if (!rows[0]) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "List not found." });
      }
      if (chatIds.value !== undefined) await replaceMembers(client, id, chatIds.value, now);
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      if (nameTaken(e)) return res.status(409).json({ error: "You already have a list with this name." });
      throw e;
    } finally {
      client.release();
    }
    const list = (await listsFor(req.companySession.id, req.user.id)).find((l) => l.id === id);
    res.json(list);
  })
);

router.delete(
  "/:id",
  requireAuth(),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0 || id > 2147483647) return badRequest(res, "Invalid list.");
    const { rowCount } = await pool.query(
      `DELETE FROM chat_lists WHERE id = $1 AND session_id = $2 AND user_id = $3`,
      [id, req.companySession.id, req.user.id]
    );
    if (!rowCount) return res.status(404).json({ error: "List not found." });
    res.status(204).end();
  })
);

export default router;
