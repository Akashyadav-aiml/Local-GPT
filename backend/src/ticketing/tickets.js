// Ticketing — tickets. A ticket is one client message in a tagged WhatsApp
// group that an employee took on. The engine (./engine.js) opens one when an
// employee replies "checking" from the portal and closes it on "done"; the
// Tickets page can open one by hand, close, reopen, mark "not a ticket", set a
// category and add internal notes.
//
//   tickets             one row per ticket; a copy of the client's message
//                       (text, sender, time) so it survives a message purge
//   ticket_events       the timeline; every change writes exactly one row in
//                       the same transaction (opened, joined, closed,
//                       reopened, category, note)
//   ticket_notes        internal notes, never sent anywhere
//   ticket_keywords     the admin-editable open / close / ask phrase lists
//   ticket_categories   the admin-editable category list
//   ticket_engine_seen  portal messages the engine already handled (dedupe)
//   ticket_engine_state when the engine first ran per session (no history)
//
// Invariant: at most ONE open ticket per client message, enforced by the
// partial unique index ux_tickets_open_source.
// Boundary: reads chats / messages / group_metadata, writes only these tables,
// sends nothing.

import { pool } from "../../db.js";
import { DEFAULT_KEYWORDS, KEYWORD_KINDS, cleanPhrases } from "./rules.js";

const SKIP_DB = process.env.SKIP_DB === "1";

export const CLOSE_REASONS = ["done", "not_a_ticket"];
const DEFAULT_CATEGORIES = ["Account opening", "Deposit", "Withdrawal", "Trading platform", "Other"];
const SOURCE_TEXT_MAX = 2000;
const NOTE_MAX = 2000;
const CATEGORY_MAX = 40;
const LIST_MAX = 200;
const CLOSED_LIMIT = 200;

export async function initTicketsTables() {
  if (SKIP_DB) return;
  const fresh = async (table) => !(await pool.query(`SELECT to_regclass($1) AS r`, [table])).rows[0].r;
  const seedKeywords = await fresh("ticket_keywords");
  const seedCategories = await fresh("ticket_categories");

  await pool.query(`
    CREATE TABLE IF NOT EXISTS tickets (
      id                  SERIAL PRIMARY KEY,
      session_id          TEXT NOT NULL,
      tag_id              INTEGER REFERENCES ticket_tags(id) ON DELETE SET NULL,
      chat_id             TEXT NOT NULL,
      source_message_id   TEXT NOT NULL,
      source_sender       TEXT,
      source_sender_name  TEXT,
      source_text         TEXT,
      source_ts           BIGINT,
      status              TEXT NOT NULL DEFAULT 'open',
      source              TEXT NOT NULL,
      category            TEXT,
      opened_by_user_id   INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      opened_message_id   TEXT,
      opened_at           BIGINT NOT NULL,
      closed_by_user_id   INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      closed_message_id   TEXT,
      close_reason        TEXT,
      closed_at           BIGINT,
      updated_at          BIGINT NOT NULL,
      CONSTRAINT tickets_status_chk CHECK (status IN ('open','closed')),
      CONSTRAINT tickets_source_chk CHECK (source IN ('auto','manual')),
      CONSTRAINT tickets_close_reason_chk CHECK (close_reason IS NULL OR close_reason IN ('done','not_a_ticket'))
    );
  `);
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS ux_tickets_open_source
      ON tickets (session_id, chat_id, source_message_id) WHERE status = 'open';
    CREATE INDEX IF NOT EXISTS ix_tickets_status ON tickets (session_id, status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS ix_tickets_owner ON tickets (session_id, opened_by_user_id, status);
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ticket_events (
      id          BIGSERIAL PRIMARY KEY,
      ticket_id   INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      session_id  TEXT NOT NULL,
      user_id     INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      user_name   TEXT,
      kind        TEXT NOT NULL,
      message_id  TEXT,
      detail      JSONB,
      created_at  BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ix_ticket_events_ticket ON ticket_events (ticket_id, created_at);
    CREATE INDEX IF NOT EXISTS ix_ticket_events_message
      ON ticket_events (session_id, message_id) WHERE message_id IS NOT NULL;
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ticket_notes (
      id              SERIAL PRIMARY KEY,
      ticket_id       INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      author_user_id  INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      body            TEXT NOT NULL,
      created_at      BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ix_ticket_notes_ticket ON ticket_notes (ticket_id, created_at);
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ticket_keywords (
      kind    TEXT NOT NULL,
      phrase  TEXT NOT NULL,
      PRIMARY KEY (kind, phrase),
      CONSTRAINT ticket_keywords_kind_chk CHECK (kind IN ('open','close','ask'))
    );
    CREATE TABLE IF NOT EXISTS ticket_categories (
      name  TEXT PRIMARY KEY
    );
    CREATE TABLE IF NOT EXISTS ticket_engine_seen (
      session_id  TEXT NOT NULL,
      chat_id     TEXT NOT NULL,
      message_id  TEXT NOT NULL,
      seen_at     BIGINT NOT NULL,
      PRIMARY KEY (session_id, chat_id, message_id)
    );
    CREATE INDEX IF NOT EXISTS ix_ticket_engine_seen_at ON ticket_engine_seen (seen_at);
    CREATE TABLE IF NOT EXISTS ticket_engine_state (
      session_id  TEXT PRIMARY KEY,
      enabled_at  BIGINT NOT NULL
    );
  `);
  if (seedKeywords) {
    for (const kind of KEYWORD_KINDS) {
      await pool.query(
        `INSERT INTO ticket_keywords (kind, phrase) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING`,
        [kind, cleanPhrases(DEFAULT_KEYWORDS[kind])]
      );
    }
  }
  if (seedCategories) {
    await pool.query(`INSERT INTO ticket_categories (name) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING`, [
      DEFAULT_CATEGORIES,
    ]);
  }
}

export function clientError(status, message, extra = {}) {
  const e = new Error(message);
  e.status = status;
  Object.assign(e, extra);
  return e;
}

/** Runs fn(client) in one transaction. */
export async function withTx(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// HR name over the login username, as everywhere else in the portal.
const NAME = (u, e) => `COALESCE(NULLIF(${e}.name, ''), ${u}.username)`;

export async function userName(db, userId) {
  if (!userId) return null;
  const { rows } = await db.query(
    `SELECT ${NAME("u", "e")} AS name FROM auth_users u LEFT JOIN hr_employees e ON e.user_id = u.id WHERE u.id = $1`,
    [userId]
  );
  return rows[0]?.name ?? null;
}

/** Writes the one timeline row a ticket change needs (inside its transaction). */
export async function addEvent(db, { ticketId, sessionId, userId, kind, messageId = null, detail = null, at }) {
  await db.query(
    `INSERT INTO ticket_events (ticket_id, session_id, user_id, user_name, kind, message_id, detail, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [ticketId, sessionId, userId ?? null, await userName(db, userId), kind, messageId, detail, at]
  );
}

// The client's name as the inbox shows it (db.js getMessages): saved contact
// by JID, then by phone, then the WhatsApp pushName, then +phone. Old history
// rows whose sender is the group itself get no name rather than the group's.
const SENDER_NAME = `COALESCE(
  ct.custom_name, ct.push_name, ct.name, ct.verified_name, ct.notify,
  ctp.custom_name, ctp.push_name, ctp.name, ctp.verified_name, ctp.notify,
  m.push_name,
  CASE WHEN m.sender LIKE '%@s.whatsapp.net' AND m.sender <> m.chat_id THEN '+' || split_part(m.sender, '@', 1) END
)`;
const SENDER_JOINS = `
  LEFT JOIN contacts ct ON ct.session_id = m.session_id AND ct.jid = m.sender AND ct.jid <> m.chat_id
  LEFT JOIN LATERAL (
    SELECT custom_name, name, push_name, verified_name, notify FROM contacts c2
     WHERE c2.session_id = m.session_id AND c2.phone IS NOT NULL AND m.sender LIKE '%@%'
       AND c2.phone = split_part(m.sender, '@', 1) AND c2.jid <> m.chat_id AND c2.jid <> m.sender
     ORDER BY (c2.custom_name IS NOT NULL) DESC, (c2.name IS NOT NULL) DESC, (c2.verified_name IS NOT NULL) DESC
     LIMIT 1
  ) ctp ON TRUE`;

/** One message by id ($1 session, $2 chat, $3 id), with `sender_display`; what openTicket() takes. */
export const MESSAGE_BY_ID = `
  SELECT m.id, m.chat_id, m.sender, m.text, m.preview, m.ts, m.from_me, ${SENDER_NAME} AS sender_display
    FROM messages m ${SENDER_JOINS}
   WHERE m.session_id = $1 AND m.chat_id = $2 AND m.id = $3`;

const SELECT = `
  SELECT t.*,
         COALESCE(NULLIF(c.name, ''), NULLIF(gm.name, ''), t.chat_id) AS group_name,
         tg.name AS tag_name, tg.color AS tag_color,
         ${NAME("ou", "oe")} AS opened_by_name,
         ${NAME("cu", "ce")} AS closed_by_name
    FROM tickets t
    LEFT JOIN chats c ON c.session_id = t.session_id AND c.id = t.chat_id
    LEFT JOIN group_metadata gm ON gm.session_id = t.session_id AND gm.group_id = t.chat_id
    LEFT JOIN ticket_tags tg ON tg.id = t.tag_id
    LEFT JOIN auth_users ou ON ou.id = t.opened_by_user_id
    LEFT JOIN hr_employees oe ON oe.user_id = t.opened_by_user_id
    LEFT JOIN auth_users cu ON cu.id = t.closed_by_user_id
    LEFT JOIN hr_employees ce ON ce.user_id = t.closed_by_user_id
`;

function toTicket(r) {
  return {
    id: r.id,
    key: `TKT-${r.id}`,
    chatId: r.chat_id,
    groupName: r.group_name,
    tag: r.tag_id ? { id: r.tag_id, name: r.tag_name, color: r.tag_color } : null,
    sourceMessageId: r.source_message_id,
    sourceSender: r.source_sender,
    sourceSenderName: r.source_sender_name,
    sourceText: r.source_text,
    sourceTs: r.source_ts == null ? null : Number(r.source_ts),
    status: r.status,
    source: r.source,
    category: r.category,
    openedBy: r.opened_by_user_id ? { id: r.opened_by_user_id, name: r.opened_by_name } : null,
    openedAt: Number(r.opened_at),
    closedBy: r.closed_by_user_id ? { id: r.closed_by_user_id, name: r.closed_by_name } : null,
    closeReason: r.close_reason,
    closedAt: r.closed_at == null ? null : Number(r.closed_at),
    updatedAt: Number(r.updated_at),
  };
}

/**
 * Tickets for one tab, in an optional date range (`from` inclusive, `to`
 * exclusive, epoch ms; null = open-ended). Open tabs filter on when the ticket
 * opened, newest first (all, or only `mineUserId`'s); Done filters on when it
 * closed, latest first, capped.
 */
export async function listTickets(sessionId, { status, mineUserId = null, from = null, to = null }) {
  if (status === "closed") {
    const { rows } = await pool.query(
      `${SELECT} WHERE t.session_id = $1 AND t.status = 'closed'
         AND ($2::bigint IS NULL OR t.closed_at >= $2) AND ($3::bigint IS NULL OR t.closed_at < $3)
       ORDER BY t.closed_at DESC, t.id DESC LIMIT ${CLOSED_LIMIT}`,
      [sessionId, from, to]
    );
    return rows.map(toTicket);
  }
  const { rows } = await pool.query(
    `${SELECT} WHERE t.session_id = $1 AND t.status = 'open' AND ($2::int IS NULL OR t.opened_by_user_id = $2)
       AND ($3::bigint IS NULL OR t.opened_at >= $3) AND ($4::bigint IS NULL OR t.opened_at < $4)
     ORDER BY t.opened_at DESC, t.id DESC`,
    [sessionId, mineUserId, from, to]
  );
  return rows.map(toTicket);
}

/**
 * Tab counts for the same range: open / mine (opened in range, still open),
 * closed (closed in range), and openBefore — tickets still open that opened
 * before `from`, so a "Today" view can say older work is waiting.
 */
export async function ticketCounts(sessionId, userId, { from = null, to = null } = {}) {
  const { rows } = await pool.query(
    `SELECT COUNT(*) FILTER (WHERE status = 'open' AND in_open) AS open,
            COUNT(*) FILTER (WHERE status = 'open' AND in_open AND opened_by_user_id = $2) AS mine,
            COUNT(*) FILTER (WHERE status = 'closed' AND ($3::bigint IS NULL OR closed_at >= $3)
                                                     AND ($4::bigint IS NULL OR closed_at < $4)) AS closed,
            COUNT(*) FILTER (WHERE status = 'open' AND $3::bigint IS NOT NULL AND opened_at < $3) AS open_before
       FROM (
         SELECT status, opened_by_user_id, closed_at, opened_at,
                ($3::bigint IS NULL OR opened_at >= $3) AND ($4::bigint IS NULL OR opened_at < $4) AS in_open
           FROM tickets WHERE session_id = $1
       ) t`,
    [sessionId, userId, from, to]
  );
  const r = rows[0];
  return { open: Number(r.open), mine: Number(r.mine), closed: Number(r.closed), openBefore: Number(r.open_before) };
}

export async function getTicket(sessionId, id, db = pool) {
  const { rows } = await db.query(`${SELECT} WHERE t.session_id = $1 AND t.id = $2`, [sessionId, id]);
  return rows[0] ? toTicket(rows[0]) : null;
}

/** Ticket + its timeline (oldest first) + notes (oldest first). */
export async function ticketDetail(sessionId, id) {
  const ticket = await getTicket(sessionId, id);
  if (!ticket) return null;
  const [events, notes] = await Promise.all([
    pool.query(
      `SELECT id, user_id, user_name, kind, message_id, detail, created_at
         FROM ticket_events WHERE ticket_id = $1 ORDER BY created_at ASC, id ASC`,
      [id]
    ),
    pool.query(
      `SELECT n.id, n.body, n.created_at, n.author_user_id, ${NAME("u", "e")} AS author_name
         FROM ticket_notes n
         LEFT JOIN auth_users u ON u.id = n.author_user_id
         LEFT JOIN hr_employees e ON e.user_id = n.author_user_id
        WHERE n.ticket_id = $1 ORDER BY n.created_at ASC, n.id ASC`,
      [id]
    ),
  ]);
  return {
    ticket,
    events: events.rows.map((r) => ({
      id: Number(r.id),
      kind: r.kind,
      userId: r.user_id,
      userName: r.user_name,
      messageId: r.message_id,
      detail: r.detail,
      at: Number(r.created_at),
    })),
    notes: notes.rows.map((r) => ({
      id: r.id,
      body: r.body,
      authorId: r.author_user_id,
      authorName: r.author_name,
      at: Number(r.created_at),
    })),
  };
}

/**
 * Opens a ticket on a client message, inside the caller's transaction.
 * `msg` is the client's messages row. Returns { id, created } — created=false
 * when that message already has an open ticket (the unique index decides).
 */
export async function openTicket(db, { sessionId, tagId, msg, userId, source, openedMessageId = null, at }) {
  const { rows } = await db.query(
    `INSERT INTO tickets (session_id, tag_id, chat_id, source_message_id, source_sender, source_sender_name,
                          source_text, source_ts, status, source, opened_by_user_id, opened_message_id,
                          opened_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'open', $9, $10, $11, $12, $12)
     ON CONFLICT (session_id, chat_id, source_message_id) WHERE status = 'open' DO NOTHING
     RETURNING id`,
    [
      sessionId,
      tagId,
      msg.chat_id,
      msg.id,
      msg.sender || null,
      msg.sender_display || null,
      String(msg.text || msg.preview || "").slice(0, SOURCE_TEXT_MAX) || null,
      msg.ts == null ? null : Number(msg.ts),
      source,
      userId,
      openedMessageId,
      at,
    ]
  );
  if (rows[0]) {
    await addEvent(db, { ticketId: rows[0].id, sessionId, userId, kind: "opened", messageId: openedMessageId, detail: { source }, at });
    return { id: rows[0].id, created: true };
  }
  const existing = await db.query(
    `SELECT id FROM tickets WHERE session_id = $1 AND chat_id = $2 AND source_message_id = $3 AND status = 'open'`,
    [sessionId, msg.chat_id, msg.id]
  );
  return { id: existing.rows[0].id, created: false };
}

/** Closes an open ticket. false when it was not open. */
export async function closeTicket(db, { sessionId, id, userId, reason, messageId = null, at }) {
  const { rowCount } = await db.query(
    `UPDATE tickets SET status = 'closed', closed_by_user_id = $3, close_reason = $4, closed_message_id = $5,
                        closed_at = $6, updated_at = $6
      WHERE session_id = $1 AND id = $2 AND status = 'open'`,
    [sessionId, id, userId, reason, messageId, at]
  );
  if (!rowCount) return false;
  await addEvent(db, { ticketId: id, sessionId, userId, kind: "closed", messageId, detail: { reason }, at });
  return true;
}

/**
 * Only the employee who opened a ticket, or an admin, may close or reopen it.
 * Locks the row; false when the ticket doesn't exist; 403 `not_your_ticket`.
 */
async function lockForOwner(db, sessionId, id, user) {
  const { rows } = await db.query(
    `SELECT t.opened_by_user_id, ${NAME("u", "e")} AS owner_name
       FROM tickets t
       LEFT JOIN auth_users u ON u.id = t.opened_by_user_id
       LEFT JOIN hr_employees e ON e.user_id = t.opened_by_user_id
      WHERE t.session_id = $1 AND t.id = $2
      FOR UPDATE OF t`,
    [sessionId, id]
  );
  if (!rows[0]) return false;
  if (user.role !== "admin" && rows[0].opened_by_user_id !== user.id) {
    const owner = rows[0].owner_name ?? "the employee who opened it";
    throw clientError(403, `Only ${owner} or an admin can close or reopen this ticket.`, { code: "not_your_ticket" });
  }
  return true;
}

export async function reopenTicket(sessionId, id, user) {
  const at = Date.now();
  try {
    return await withTx(async (db) => {
      if (!(await lockForOwner(db, sessionId, id, user))) return false;
      const { rowCount } = await db.query(
        `UPDATE tickets SET status = 'open', closed_by_user_id = NULL, close_reason = NULL, closed_message_id = NULL,
                            closed_at = NULL, updated_at = $3
          WHERE session_id = $1 AND id = $2 AND status = 'closed'`,
        [sessionId, id, at]
      );
      if (!rowCount) return false;
      await addEvent(db, { ticketId: id, sessionId, userId: user.id, kind: "reopened", at });
      return true;
    });
  } catch (e) {
    if (e?.code === "23505" && e?.constraint === "ux_tickets_open_source") {
      throw clientError(409, "This client message already has another open ticket.", { code: "already_open" });
    }
    throw e;
  }
}

export async function closeTicketByHand(sessionId, id, user, rawReason) {
  const reason = rawReason == null || rawReason === "" ? "done" : String(rawReason);
  if (!CLOSE_REASONS.includes(reason)) throw clientError(400, "Unknown close reason.", { field: "reason" });
  return withTx(async (db) => {
    if (!(await lockForOwner(db, sessionId, id, user))) return false;
    return closeTicket(db, { sessionId, id, userId: user.id, reason, at: Date.now() });
  });
}

/** Sets or clears the category. null when the ticket doesn't exist. */
export async function setCategory(sessionId, id, userId, raw) {
  const category = raw == null || raw === "" ? null : String(raw).trim();
  if (category) {
    const { rowCount } = await pool.query(`SELECT 1 FROM ticket_categories WHERE name = $1`, [category]);
    if (!rowCount) throw clientError(400, "Pick one of the listed categories.", { field: "category" });
  }
  const at = Date.now();
  return withTx(async (db) => {
    const { rows } = await db.query(`SELECT category FROM tickets WHERE session_id = $1 AND id = $2 FOR UPDATE`, [
      sessionId,
      id,
    ]);
    if (!rows[0]) return null;
    if (rows[0].category !== category) {
      await db.query(`UPDATE tickets SET category = $3, updated_at = $4 WHERE session_id = $1 AND id = $2`, [
        sessionId,
        id,
        category,
        at,
      ]);
      await addEvent(db, { ticketId: id, sessionId, userId, kind: "category", detail: { category }, at });
    }
    return true;
  });
}

/** Adds an internal note. null when the ticket doesn't exist. */
export async function addNote(sessionId, id, userId, raw) {
  const body = String(raw ?? "").replace(/\r\n?/g, "\n").trim();
  if (!body) throw clientError(400, "Write the note first.", { field: "body" });
  if (body.length > NOTE_MAX) throw clientError(400, `A note must be ≤ ${NOTE_MAX} characters.`, { field: "body" });
  const at = Date.now();
  return withTx(async (db) => {
    const t = await db.query(`SELECT id FROM tickets WHERE session_id = $1 AND id = $2`, [sessionId, id]);
    if (!t.rowCount) return null;
    await db.query(`INSERT INTO ticket_notes (ticket_id, author_user_id, body, created_at) VALUES ($1, $2, $3, $4)`, [
      id,
      userId,
      body,
      at,
    ]);
    await db.query(`UPDATE tickets SET updated_at = $3 WHERE session_id = $1 AND id = $2`, [sessionId, id, at]);
    await addEvent(db, { ticketId: id, sessionId, userId, kind: "note", at });
    return true;
  });
}

/** The tagged group a chat belongs to: { tagId } or null. */
export async function taggedGroup(db, sessionId, chatId) {
  const { rows } = await db.query(
    `SELECT tag_id, added_at FROM ticket_tag_groups WHERE session_id = $1 AND chat_id = $2`,
    [sessionId, chatId]
  );
  return rows[0] ? { tagId: rows[0].tag_id, addedAt: Number(rows[0].added_at) } : null;
}

/** Opens a ticket by hand on a client message of a tagged group. */
export async function openTicketByHand(sessionId, userId, input) {
  const chatId = String(input?.chatId ?? "");
  const messageId = String(input?.messageId ?? "");
  if (!chatId || !messageId) throw clientError(400, "Pick a group and a client message.", { field: "messageId" });
  return withTx(async (db) => {
    const group = await taggedGroup(db, sessionId, chatId);
    if (!group) throw clientError(400, "That group is not in a Group tag.", { code: "group_not_tagged" });
    const { rows } = await db.query(MESSAGE_BY_ID, [sessionId, chatId, messageId]);
    const msg = rows[0];
    if (!msg) throw clientError(400, "That message is not in the chat history.", { code: "unknown_message" });
    if (msg.from_me) throw clientError(400, "Pick a message the client sent.", { code: "not_a_client_message" });
    const out = await openTicket(db, {
      sessionId,
      tagId: group.tagId,
      msg,
      userId,
      source: "manual",
      at: Date.now(),
    });
    if (!out.created) {
      throw clientError(409, "This client message already has an open ticket.", { code: "already_open" });
    }
    return out.id;
  });
}

/** Tagged groups for the New ticket picker. */
export async function pickerGroups(sessionId) {
  const { rows } = await pool.query(
    `SELECT g.chat_id, COALESCE(NULLIF(c.name, ''), NULLIF(gm.name, ''), g.chat_id) AS name,
            t.id AS tag_id, t.name AS tag_name, t.color AS tag_color
       FROM ticket_tag_groups g
       JOIN ticket_tags t ON t.id = g.tag_id
       LEFT JOIN chats c ON c.session_id = g.session_id AND c.id = g.chat_id
       LEFT JOIN group_metadata gm ON gm.session_id = g.session_id AND gm.group_id = g.chat_id
      WHERE g.session_id = $1
      ORDER BY lower(t.name), lower(COALESCE(NULLIF(c.name, ''), NULLIF(gm.name, ''), g.chat_id))`,
    [sessionId]
  );
  return rows.map((r) => ({
    chatId: r.chat_id,
    name: r.name,
    tag: { id: r.tag_id, name: r.tag_name, color: r.tag_color },
  }));
}

/** The latest client messages of a tagged group, newest first, for the picker. */
export async function pickerMessages(sessionId, chatId) {
  const { rows } = await pool.query(
    `SELECT m.id, COALESCE(NULLIF(m.text, ''), m.preview) AS text, m.ts, ${SENDER_NAME} AS sender_display,
            EXISTS (SELECT 1 FROM tickets t WHERE t.session_id = m.session_id AND t.chat_id = m.chat_id
                     AND t.source_message_id = m.id AND t.status = 'open') AS has_open_ticket
       FROM messages m ${SENDER_JOINS}
      WHERE m.session_id = $1 AND m.chat_id = $2 AND m.from_me = FALSE
        AND EXISTS (SELECT 1 FROM ticket_tag_groups g WHERE g.session_id = m.session_id AND g.chat_id = m.chat_id)
      ORDER BY m.ts DESC, m.id DESC
      LIMIT 40`,
    [sessionId, chatId]
  );
  return rows.map((r) => ({
    id: r.id,
    text: r.text || "",
    ts: Number(r.ts),
    senderName: r.sender_display || null,
    hasOpenTicket: r.has_open_ticket,
  }));
}

// ---------- settings ----------

export async function getSettings() {
  const [kw, cats] = await Promise.all([
    pool.query(`SELECT kind, phrase FROM ticket_keywords ORDER BY kind, phrase`),
    pool.query(`SELECT name FROM ticket_categories ORDER BY lower(name)`),
  ]);
  const lists = { open: [], close: [], ask: [] };
  for (const r of kw.rows) lists[r.kind].push(r.phrase);
  return { ...lists, categories: cats.rows.map((r) => r.name) };
}

function cleanCategories(raw) {
  const out = [];
  const seen = new Set();
  for (const c of Array.isArray(raw) ? raw : []) {
    const name = String(c ?? "").trim();
    if (!name) continue;
    if (name.length > CATEGORY_MAX) {
      throw clientError(400, `A category must be ≤ ${CATEGORY_MAX} characters.`, { field: "categories" });
    }
    if (!seen.has(name.toLowerCase())) {
      seen.add(name.toLowerCase());
      out.push(name);
    }
  }
  return out;
}

/** Replaces the lists given in `input` ({ open?, close?, ask?, categories? }). */
export async function saveSettings(input) {
  const lists = {};
  for (const kind of KEYWORD_KINDS) {
    if (input?.[kind] === undefined) continue;
    const phrases = cleanPhrases(input[kind]);
    if (phrases.length > LIST_MAX) throw clientError(400, `At most ${LIST_MAX} phrases per list.`, { field: kind });
    lists[kind] = phrases;
  }
  const categories = input?.categories === undefined ? undefined : cleanCategories(input.categories);
  if (categories && categories.length > LIST_MAX) {
    throw clientError(400, `At most ${LIST_MAX} categories.`, { field: "categories" });
  }
  await withTx(async (db) => {
    for (const [kind, phrases] of Object.entries(lists)) {
      await db.query(`DELETE FROM ticket_keywords WHERE kind = $1`, [kind]);
      await db.query(`INSERT INTO ticket_keywords (kind, phrase) SELECT $1, unnest($2::text[])`, [kind, phrases]);
    }
    if (categories) {
      await db.query(`DELETE FROM ticket_categories`);
      await db.query(`INSERT INTO ticket_categories (name) SELECT unnest($1::text[])`, [categories]);
    }
  });
  return getSettings();
}

/** The phrase lists as the engine needs them ({ open, close, ask }, normalised). */
export async function keywordLists(db = pool) {
  const { rows } = await db.query(`SELECT kind, phrase FROM ticket_keywords`);
  const lists = { open: [], close: [], ask: [] };
  for (const r of rows) lists[r.kind].push(r.phrase);
  return lists;
}
