// Ticketing — tickets (tables and their upgrade: ./schema.js).
//
// A ticket is a piece of client work one employee took on. It opens from a
// "checking" reply in a tagged group (./engine.js, source 'chat') or from the
// New ticket form / the chat menu (source 'manual'). The employee who opened
// it owns it for good (opened_by never changes); any writer may close it by
// hand when done (never a "done" chat reply; the ticket records who closed
// it), but only the opener, whoever closed it, or an admin may reopen it.
// Statuses: open → waiting_client / waiting_finance → done; a done ticket
// reopens as the same ticket (reopen_count + 1).
//
// Every change writes exactly one ticket_events row per changed field, in the
// same transaction as the change.
// Boundary: reads chats / messages / contacts / group_metadata, writes only
// ticket tables, sends nothing.

import { pool, resolveMentionsForText } from "../../db.js";
import { logger } from "../util/logger.js";
import { KEYWORD_KINDS, cleanPhrases } from "./rules.js";
import { CHANNELS, CLOSE_REASONS, PRIORITIES, SOURCES, STATUSES } from "./schema.js";

const SOURCE_TEXT_MAX = 2000;
const SUBJECT_MAX = 200;
const DESCRIPTION_MAX = 4000;
const CLIENT_NAME_MAX = 120;
const NOTE_MAX = 2000;
const CATEGORY_MAX = 40;
const LIST_MAX = 200;
const DONE_LIMIT = 200;
const SEARCH_MAX = 100;
const SLA_MAX_MINUTES = 43_200;
export const TABS = ["mine", "open", "waiting", "overdue", "done"];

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

/** Writes one timeline row (inside the caller's transaction). userId null = the system. */
export async function addEvent(
  db,
  { ticketId, sessionId, userId = null, type, fromValue = null, toValue = null, note = null, messageId = null, at }
) {
  await db.query(
    `INSERT INTO ticket_events (ticket_id, session_id, user_id, user_name, kind, from_value, to_value, note, message_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [ticketId, sessionId, userId, await userName(db, userId), type, fromValue, toValue, note, messageId, at]
  );
}

/** Puts a chat message on a ticket. false when it already belongs to one. */
export async function linkMessage(db, { sessionId, chatId, messageId, ticketId, role, at }) {
  const { rowCount } = await db.query(
    `INSERT INTO ticket_messages (session_id, chat_id, message_id, ticket_id, role, linked_at)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
    [sessionId, chatId, messageId, ticketId, role, at]
  );
  return rowCount > 0;
}

/**
 * Puts a client message on a NEW ticket. A message that was only linked to
 * another ticket (a follow-up the same client sent while that one was open)
 * moves here; the old ticket gets a `message_moved` event. Returns the ticket
 * it moved from, or null. 409 `message_busy` when another transaction linked
 * the message in the meantime (the caller's checks ran before that link
 * existed), so the whole change rolls back instead of leaving the ticket and
 * `ticket_messages` disagreeing about who holds it.
 */
export async function claimMessage(db, { sessionId, chatId, messageId, ticketId, userId = null, at, role = "client" }) {
  const prev = await db.query(
    `DELETE FROM ticket_messages
      WHERE session_id = $1 AND chat_id = $2 AND message_id = $3 AND ticket_id <> $4
      RETURNING ticket_id`,
    [sessionId, chatId, messageId, ticketId]
  );
  const from = prev.rows[0]?.ticket_id ?? null;
  if (from) {
    await addEvent(db, { ticketId: from, sessionId, userId, type: "message_moved", toValue: `TKT-${ticketId}`, messageId, at });
    await db.query(`UPDATE tickets SET updated_at = GREATEST(updated_at, $2) WHERE id = $1`, [from, at]);
  }
  if (!(await linkMessage(db, { sessionId, chatId, messageId, ticketId, role, at }))) {
    throw clientError(409, "This message was just added to another ticket. Refresh and try again.", { code: "message_busy" });
  }
  return from;
}

/**
 * The ticket a client message STARTED, or null. This blocks a second ticket
 * on the message, from anyone.
 */
export async function ticketStartedBy(db, sessionId, chatId, messageId) {
  const { rows } = await db.query(
    `SELECT id FROM tickets WHERE session_id = $1 AND chat_id = $2 AND source_message_id = $3`,
    [sessionId, chatId, messageId]
  );
  return rows[0]?.id ?? null;
}

/**
 * Another employee's NOT-DONE ticket that holds this client message (a
 * follow-up linked to it), or null: `{ id, ownerId }`. A query one employee
 * has taken stays theirs, so nobody else may open a ticket on it while it is
 * open; its owner may still split a follow-up into a ticket of its own.
 */
export async function heldByAnotherEmployee(db, sessionId, chatId, messageId, userId) {
  const { rows } = await db.query(
    `SELECT t.id, t.opened_by_user_id
       FROM ticket_messages tm JOIN tickets t ON t.id = tm.ticket_id
      WHERE tm.session_id = $1 AND tm.chat_id = $2 AND tm.message_id = $3
        AND t.status <> 'done' AND t.opened_by_user_id IS DISTINCT FROM $4`,
    [sessionId, chatId, messageId, userId]
  );
  return rows[0] ? { id: rows[0].id, ownerId: rows[0].opened_by_user_id } : null;
}

// ---------- SLA ----------

export async function slaMinutes(db = pool) {
  const { rows } = await db.query(`SELECT priority, minutes FROM ticket_sla`);
  const out = {};
  for (const r of rows) out[r.priority] = Number(r.minutes);
  return out;
}

/** The deadline for a ticket of `priority` whose client wrote at `clientAt`. */
export async function slaDue(db, priority, clientAt) {
  const minutes = (await slaMinutes(db))[priority];
  if (!minutes) throw new Error(`no SLA for priority ${priority}`);
  return Number(clientAt) + minutes * 60_000;
}

// ---------- reading ----------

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

/** One message by id ($1 session, $2 chat, $3 id), with `sender_display`. */
export const MESSAGE_BY_ID = `
  SELECT m.id, m.chat_id, m.sender, m.text, m.preview, m.ts, m.from_me, ${SENDER_NAME} AS sender_display
    FROM messages m ${SENDER_JOINS}
   WHERE m.session_id = $1 AND m.chat_id = $2 AND m.id = $3`;

// `added_*`: the client messages put on the ticket after the one it started
// from (Attach to ticket, or the same client's follow-ups), for the list's
// "+N more" line. Purged messages count, with no text. `team_count`: messages
// from the team's own groups tagged onto it (role 'internal').
const SELECT = `
  SELECT t.*,
         CASE WHEN t.chat_id IS NULL THEN NULL
              ELSE COALESCE(NULLIF(c.name, ''), NULLIF(gm.name, ''), t.chat_id) END AS group_name,
         tg.name AS tag_name, tg.color AS tag_color,
         ${NAME("ou", "oe")} AS opened_by_name,
         ${NAME("cu", "ce")} AS closed_by_name,
         added.n AS added_count, added.latest_text AS added_latest_text, added.latest_at AS added_latest_at,
         (SELECT COUNT(*)::int FROM ticket_messages ti WHERE ti.ticket_id = t.id AND ti.role = 'internal') AS team_count
    FROM tickets t
    LEFT JOIN chats c ON c.session_id = t.session_id AND c.id = t.chat_id
    LEFT JOIN group_metadata gm ON gm.session_id = t.session_id AND gm.group_id = t.chat_id
    LEFT JOIN ticket_tags tg ON tg.id = t.tag_id
    LEFT JOIN auth_users ou ON ou.id = t.opened_by_user_id
    LEFT JOIN hr_employees oe ON oe.user_id = t.opened_by_user_id
    LEFT JOIN auth_users cu ON cu.id = t.closed_by_user_id
    LEFT JOIN hr_employees ce ON ce.user_id = t.closed_by_user_id
    LEFT JOIN LATERAL (
      SELECT COUNT(*)::int AS n,
             (ARRAY_AGG(COALESCE(NULLIF(m.text, ''), m.preview, '')
                        ORDER BY COALESCE(m.ts, tm.linked_at) DESC, tm.message_id DESC))[1] AS latest_text,
             MAX(COALESCE(m.ts, tm.linked_at)) AS latest_at
        FROM ticket_messages tm
        LEFT JOIN messages m ON m.session_id = tm.session_id AND m.chat_id = tm.chat_id AND m.id = tm.message_id
       WHERE tm.ticket_id = t.id AND tm.role = 'client' AND tm.message_id IS DISTINCT FROM t.source_message_id
    ) added ON TRUE
`;

const num = (v) => (v == null ? null : Number(v));

function toTicket(r) {
  const openedAt = Number(r.opened_at);
  const clientAt = num(r.source_ts) ?? openedAt;
  return {
    id: r.id,
    key: r.ticket_no,
    source: r.source,
    channel: r.channel,
    chatId: r.chat_id,
    groupName: r.group_name,
    tag: r.tag_id ? { id: r.tag_id, name: r.tag_name, color: r.tag_color } : null,
    clientName: r.client_name,
    mt5Login: r.mt5_login,
    subject: r.subject,
    description: r.description,
    category: r.category,
    priority: r.priority,
    status: r.status,
    closeReason: r.close_reason,
    sourceMessageId: r.source_message_id,
    sourceSenderName: r.source_sender_name,
    sourceText: r.source_text,
    clientMessageAt: clientAt,
    openedBy: r.opened_by_user_id ? { id: r.opened_by_user_id, name: r.opened_by_name } : null,
    openedAt,
    closedBy: r.closed_by_user_id ? { id: r.closed_by_user_id, name: r.closed_by_name } : null,
    closedAt: num(r.closed_at),
    slaDueAt: Number(r.sla_due_at),
    reopenCount: r.reopen_count,
    replyMs: r.source === "chat" && r.source_ts != null ? Math.max(0, openedAt - clientAt) : null,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    // Client messages added after the first one (null when none): count, and the newest one's text.
    added: r.added_count
      ? { count: r.added_count, latestText: r.added_latest_text || "", latestAt: num(r.added_latest_at) }
      : null,
    // Messages from the team's own groups tagged onto it.
    teamCount: r.team_count ?? 0,
  };
}

// "@<digits>", as resolveMentionsForText (../../db.js) matches it.
const MENTION_TOKEN = /@\d{8,15}\b/;

/**
 * Gives each item a `mentions` list, so the UI can show a WhatsApp tag
 * ("@<digits>", often a LID) as "@Name" the way the chat bubble does. Same
 * resolver as the chat's live emits and alerts, one lookup per chat
 * (`item.chatId`; a group's member list resolves LID tags). `textsOf(item)`
 * lists the item's texts. A failed lookup leaves the digits (`mentions: []`).
 */
async function attachMentions(sessionId, items, textsOf) {
  const byChat = new Map();
  for (const item of items) {
    item.mentions = [];
    const texts = textsOf(item).filter((s) => s && MENTION_TOKEN.test(s));
    if (!texts.length) continue;
    const group = byChat.get(item.chatId ?? "") ?? { texts: [], items: [] };
    group.texts.push(...texts);
    group.items.push(item);
    byChat.set(item.chatId ?? "", group);
  }
  await Promise.all(
    [...byChat].map(async ([chatId, group]) => {
      try {
        const mentions = await resolveMentionsForText(sessionId, group.texts.join("\n"), chatId || null);
        for (const item of group.items) item.mentions = mentions;
      } catch (e) {
        logger.warn({ err: e?.message, chatId }, "ticket_mentions_resolve_failed");
      }
    })
  );
  return items;
}

const PRIORITY_RANK = `CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END`;

function oneOf(raw, allowed, field, label) {
  if (raw === undefined || raw === null || raw === "") return null;
  const v = String(raw);
  if (!allowed.includes(v)) throw clientError(400, `Unknown ${label}.`, { field });
  return v;
}

/**
 * Tickets for a tab. Open tabs (mine / open / waiting / overdue) ignore the
 * date range; `done` filters on when the ticket closed. Not-done tickets come
 * overdue first, then by priority, then by deadline.
 */
export async function listTickets(sessionId, userId, input = {}) {
  const tab = oneOf(input.tab ?? "open", TABS, "tab", "tab");
  const now = input.now ?? Date.now();
  const params = [sessionId];
  const p = (v) => {
    params.push(v);
    return `$${params.length}`;
  };
  const where = ["t.session_id = $1"];
  if (tab === "done") {
    where.push(`t.status = 'done'`);
    if (input.from != null) where.push(`t.closed_at >= ${p(input.from)}`);
    if (input.to != null) where.push(`t.closed_at < ${p(input.to)}`);
  } else {
    where.push(`t.status <> 'done'`);
    if (tab === "mine") where.push(`t.opened_by_user_id = ${p(userId)}`);
    if (tab === "waiting") where.push(`t.status IN ('waiting_client', 'waiting_finance')`);
    if (tab === "overdue") where.push(`t.sla_due_at < ${p(now)}`);
  }
  const q = String(input.q ?? "").trim().slice(0, SEARCH_MAX);
  if (q) {
    // Also the client's Group tag and the WhatsApp group's name, so "CentFX" finds CentFX's tickets.
    const like = p(`%${q.replace(/[\\%_]/g, "\\$&")}%`);
    where.push(
      `(t.ticket_no ILIKE ${like} OR t.client_name ILIKE ${like} OR t.mt5_login ILIKE ${like} OR t.subject ILIKE ${like}` +
        ` OR tg.name ILIKE ${like} OR c.name ILIKE ${like} OR gm.name ILIKE ${like})`
    );
  }
  const priority = oneOf(input.priority, PRIORITIES, "priority", "priority");
  if (priority) where.push(`t.priority = ${p(priority)}`);
  if (input.category) where.push(`t.category = ${p(String(input.category))}`);
  if (input.openedBy != null) where.push(`t.opened_by_user_id = ${p(input.openedBy)}`);
  if (input.closedBy != null) where.push(`t.closed_by_user_id = ${p(input.closedBy)}`);
  if (input.tagId != null) where.push(`t.tag_id = ${p(input.tagId)}`);
  const source = oneOf(input.source, SOURCES, "source", "source");
  if (source) where.push(`t.source = ${p(source)}`);

  // `doneLimit` (callers that show fewer, e.g. the attach picker) caps the Done query itself.
  const doneLimit = Math.min(Number(input.doneLimit) || DONE_LIMIT, DONE_LIMIT);
  const order =
    tab === "done"
      ? `t.closed_at DESC, t.id DESC LIMIT ${doneLimit + 1}`
      : `(t.sla_due_at < ${p(now)}) DESC, ${PRIORITY_RANK}, t.sla_due_at ASC, t.id ASC`;
  const { rows } = await pool.query(`${SELECT} WHERE ${where.join(" AND ")} ORDER BY ${order}`, params);
  const limited = tab === "done" && rows.length > doneLimit;
  const tickets = (limited ? rows.slice(0, doneLimit) : rows).map(toTicket);
  await attachMentions(sessionId, tickets, (t) => [t.subject, t.sourceText, t.added?.latestText]);
  return { tickets, limited };
}

/**
 * The stats row and tab counts. `dayStart` (the viewer's local midnight)
 * bounds "today"; `from`/`to` only bound the Done tab count.
 */
export async function ticketSummary(sessionId, userId, { now = Date.now(), dayStart, from = null, to = null }) {
  const { rows } = await pool.query(
    `SELECT COUNT(*) FILTER (WHERE status <> 'done') AS open_now,
            COUNT(*) FILTER (WHERE status <> 'done' AND sla_due_at < $3) AS past_sla,
            COUNT(*) FILTER (WHERE status IN ('waiting_client', 'waiting_finance')) AS waiting,
            COUNT(*) FILTER (WHERE status <> 'done' AND opened_by_user_id = $2) AS mine,
            COUNT(*) FILTER (WHERE status = 'done' AND closed_at >= $4) AS closed_today,
            COUNT(*) FILTER (WHERE status = 'done' AND ($5::bigint IS NULL OR closed_at >= $5)
                                                   AND ($6::bigint IS NULL OR closed_at < $6)) AS done,
            AVG(GREATEST(opened_at - source_ts, 0))
              FILTER (WHERE source = 'chat' AND source_ts IS NOT NULL AND opened_at >= $4) AS avg_reply
       FROM tickets WHERE session_id = $1`,
    [sessionId, userId, now, dayStart, from, to]
  );
  const r = rows[0];
  const n = (v) => Number(v);
  return {
    openNow: n(r.open_now),
    pastSla: n(r.past_sla),
    waiting: n(r.waiting),
    avgReplyMs: r.avg_reply == null ? null : Math.round(Number(r.avg_reply)),
    closedToday: n(r.closed_today),
    mine: n(r.mine),
    tabs: { mine: n(r.mine), open: n(r.open_now), waiting: n(r.waiting), overdue: n(r.past_sla), done: n(r.done) },
  };
}

/**
 * Per employee: tickets done = the ones they CLOSED (`closed_by_user_id`,
 * whoever opened them), by closed date in `from`..`to` (epoch ms, from
 * inclusive, to exclusive, either open); tickets pending = the ones they own
 * (`opened_by_user_id`) that are still open or waiting, any date. The
 * Employees page links done to the Done tab filtered by "Closed by" over the
 * same range, and pending to All open filtered by "Opened by".
 */
export async function employeeTicketCounts(sessionId, { from = null, to = null } = {}) {
  const { rows } = await pool.query(
    `SELECT user_id, SUM(done) AS done, SUM(pending) AS pending
       FROM (
         SELECT closed_by_user_id AS user_id, 1 AS done, 0 AS pending
           FROM tickets
          WHERE session_id = $1 AND status = 'done' AND closed_by_user_id IS NOT NULL
            AND ($2::bigint IS NULL OR closed_at >= $2)
            AND ($3::bigint IS NULL OR closed_at < $3)
         UNION ALL
         SELECT opened_by_user_id, 0, 1
           FROM tickets
          WHERE session_id = $1 AND status <> 'done' AND opened_by_user_id IS NOT NULL
       ) c
      GROUP BY user_id`,
    [sessionId, from, to]
  );
  return rows.map((r) => ({ userId: Number(r.user_id), done: Number(r.done), pending: Number(r.pending) }));
}

/**
 * Choices for the list filters: everyone who opened a ticket, everyone who
 * closed one, and the session's Group tags.
 */
export async function filterOptions(sessionId) {
  const people = (column) =>
    pool.query(
      `SELECT DISTINCT t.${column} AS id, ${NAME("u", "e")} AS name
         FROM tickets t
         JOIN auth_users u ON u.id = t.${column}
         LEFT JOIN hr_employees e ON e.user_id = t.${column}
        WHERE t.session_id = $1
        ORDER BY name`,
      [sessionId]
    );
  const [users, closers, tags] = await Promise.all([
    people("opened_by_user_id"),
    people("closed_by_user_id"),
    pool.query(`SELECT id, name, color FROM ticket_tags WHERE session_id = $1 ORDER BY lower(name)`, [sessionId]),
  ]);
  return {
    users: users.rows.map((r) => ({ id: r.id, name: r.name })),
    closers: closers.rows.map((r) => ({ id: r.id, name: r.name })),
    tags: tags.rows.map((r) => ({ id: r.id, name: r.name, color: r.color })),
  };
}

export async function getTicket(sessionId, id, db = pool) {
  const { rows } = await db.query(`${SELECT} WHERE t.session_id = $1 AND t.id = $2`, [sessionId, id]);
  return rows[0] ? toTicket(rows[0]) : null;
}

/** Ticket + timeline (newest first) + linked chat messages (oldest first) + notes (oldest first). */
export async function ticketDetail(sessionId, id) {
  const ticket = await getTicket(sessionId, id);
  if (!ticket) return null;
  const [events, messages, notes] = await Promise.all([
    pool.query(
      `SELECT ev.id, ev.user_id, COALESCE(ev.user_name, ${NAME("u", "e")}) AS actor_name, ev.kind,
              ev.from_value, ev.to_value, ev.note, ev.message_id, ev.created_at
         FROM ticket_events ev
         LEFT JOIN auth_users u ON u.id = ev.user_id
         LEFT JOIN hr_employees e ON e.user_id = ev.user_id
        WHERE ev.ticket_id = $1 ORDER BY ev.created_at DESC, ev.id DESC`,
      [id]
    ),
    pool.query(
      `SELECT tm.message_id, tm.chat_id, tm.role, tm.linked_at, m.ts, m.from_me, m.type,
              COALESCE(NULLIF(mc.name, ''), NULLIF(mg.name, ''), tm.chat_id) AS chat_name,
              COALESCE(NULLIF(m.text, ''), m.preview, '') AS text,
              ${SENDER_NAME} AS sender_display, ${NAME("ru", "re")} AS replied_by_name
         FROM ticket_messages tm
         LEFT JOIN messages m ON m.session_id = tm.session_id AND m.chat_id = tm.chat_id AND m.id = tm.message_id
         ${SENDER_JOINS}
         LEFT JOIN auth_users ru ON ru.id = m.replied_by_user_id
         LEFT JOIN hr_employees re ON re.user_id = m.replied_by_user_id
         LEFT JOIN chats mc ON mc.session_id = tm.session_id AND mc.id = tm.chat_id
         LEFT JOIN group_metadata mg ON mg.session_id = tm.session_id AND mg.group_id = tm.chat_id
        WHERE tm.ticket_id = $1
        ORDER BY COALESCE(m.ts, tm.linked_at), tm.message_id`,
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
  const linked = messages.rows.map((r) => {
    // A purged message still shows the ticket's copy of the client's text.
    const purged = r.ts == null;
    const fromMe = purged ? r.role === "reply" : r.from_me;
    return {
      id: r.message_id,
      chatId: r.chat_id,
      // The group it was sent in (team-chat messages come from a group other than the ticket's).
      chatName: r.chat_name,
      text: purged && r.message_id === ticket.sourceMessageId ? ticket.sourceText || "" : r.text || "",
      ts: Number(purged ? r.linked_at : r.ts),
      fromMe,
      senderName: fromMe ? r.replied_by_name : r.sender_display || (purged ? ticket.sourceSenderName : null),
      role: r.role,
      // "text", "image", "video", "sticker", … (null once the message is purged).
      type: purged ? null : r.type,
    };
  });
  await attachMentions(sessionId, [ticket, ...linked], (x) => [x.subject, x.sourceText, x.text]);
  return {
    ticket,
    events: events.rows.map((r) => ({
      id: Number(r.id),
      type: r.kind,
      actorId: r.user_id,
      actorName: r.user_id ? r.actor_name : null,
      fromValue: r.from_value,
      toValue: r.to_value,
      note: r.note,
      messageId: r.message_id,
      at: Number(r.created_at),
    })),
    messages: linked,
    notes: notes.rows.map((r) => ({
      id: r.id,
      body: r.body,
      authorId: r.author_user_id,
      authorName: r.author_name,
      at: Number(r.created_at),
    })),
  };
}

// ---------- opening ----------

/** First line of a message, as a ticket subject. */
export function subjectFrom(text) {
  const line = String(text ?? "")
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  return line ? line.slice(0, SUBJECT_MAX) : "(no text)";
}

/**
 * Inserts a ticket (status open) and its 'opened' event, inside the caller's
 * transaction. `msg` is the client's messages row or null. Returns the id, or
 * null when that message already has a ticket (the unique index decides).
 */
export async function insertTicket(
  db,
  { sessionId, tagId = null, chatId = null, msg = null, source, channel = null, clientName = null, mt5Login = null,
    subject, description = null, category = null, priority = "normal", userId, openedMessageId = null, at }
) {
  const clientAt = msg?.ts != null ? Number(msg.ts) : at;
  const { rows } = await db.query(
    `INSERT INTO tickets (session_id, tag_id, chat_id, source_message_id, source_sender, source_sender_name,
                          source_text, source_ts, status, source, channel, client_name, mt5_login, subject,
                          description, category, priority, opened_by_user_id, opened_message_id, opened_at,
                          sla_due_at, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'open', $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $19, $19)
     ON CONFLICT (session_id, chat_id, source_message_id) WHERE source_message_id IS NOT NULL DO NOTHING
     RETURNING id`,
    [
      sessionId,
      tagId,
      chatId,
      msg?.id ?? null,
      msg?.sender || null,
      msg?.sender_display || null,
      msg ? String(msg.text || msg.preview || "").slice(0, SOURCE_TEXT_MAX) || null : null,
      clientAt,
      source,
      channel,
      clientName,
      mt5Login,
      subject,
      description,
      category,
      priority,
      userId,
      openedMessageId,
      at,
      await slaDue(db, priority, clientAt),
    ]
  );
  const id = rows[0]?.id;
  if (!id) return null;
  await addEvent(db, { ticketId: id, sessionId, userId, type: "opened", toValue: "open", note: source, at });
  if (msg && chatId) {
    await claimMessage(db, { sessionId, chatId, messageId: msg.id, ticketId: id, userId, at });
  }
  return id;
}

/** The tagged group a chat belongs to: { tagId, tagName, addedAt } or null. */
export async function taggedGroup(db, sessionId, chatId) {
  const { rows } = await db.query(
    `SELECT g.tag_id, g.added_at, t.name AS tag_name
       FROM ticket_tag_groups g JOIN ticket_tags t ON t.id = g.tag_id
      WHERE g.session_id = $1 AND g.chat_id = $2`,
    [sessionId, chatId]
  );
  return rows[0] ? { tagId: rows[0].tag_id, tagName: rows[0].tag_name, addedAt: Number(rows[0].added_at) } : null;
}

const trimmed = (raw) => (raw == null ? "" : String(raw).trim());

async function validCategory(db, raw) {
  const category = trimmed(raw) || null;
  if (!category) return null;
  const { rowCount } = await db.query(`SELECT 1 FROM ticket_categories WHERE name = $1`, [category]);
  if (!rowCount) throw clientError(400, "Pick one of the listed categories.", { field: "category" });
  return category;
}

/**
 * New ticket by hand (opened_by = the signed-in user, never the body). The
 * chat menu's `{ chatId, messageId }` is a Tagged group ticket on that message.
 */
export async function createTicketByHand(sessionId, userId, input = {}) {
  const legacy = input.channel === undefined && input.subject === undefined;
  const channel = legacy ? "tagged_group" : oneOf(input.channel, CHANNELS, "channel", "source channel");
  if (!channel) throw clientError(400, "Pick where the request came from.", { field: "channel" });
  const chatId = channel === "tagged_group" ? trimmed(input.chatId) : "";
  const messageId = channel === "tagged_group" ? trimmed(input.messageId) : "";
  if (channel === "tagged_group" && !chatId) throw clientError(400, "Pick the tagged group.", { field: "chatId" });
  if (legacy && !messageId) throw clientError(400, "Pick a group and a client message.", { field: "messageId" });

  const description = trimmed(input.description) || null;
  if (description && description.length > DESCRIPTION_MAX) {
    throw clientError(400, `Details must be ≤ ${DESCRIPTION_MAX} characters.`, { field: "description" });
  }
  const mt5Login = trimmed(input.mt5Login) || null;
  if (mt5Login && !/^\d{1,20}$/.test(mt5Login)) {
    throw clientError(400, "An MT5 login is digits only.", { field: "mt5Login" });
  }
  let clientName = trimmed(input.clientName) || null;
  if (clientName && clientName.length > CLIENT_NAME_MAX) {
    throw clientError(400, `A client name must be ≤ ${CLIENT_NAME_MAX} characters.`, { field: "clientName" });
  }
  const priority = oneOf(input.priority, PRIORITIES, "priority", "priority") ?? "normal";
  let subject = trimmed(input.subject);
  if (!legacy && !subject) throw clientError(400, "Write a subject.", { field: "subject" });
  if (subject.length > SUBJECT_MAX) {
    throw clientError(400, `A subject must be ≤ ${SUBJECT_MAX} characters.`, { field: "subject" });
  }

  return withTx(async (db) => {
    const category = await validCategory(db, input.category);
    let group = null;
    let msg = null;
    if (chatId) {
      group = await taggedGroup(db, sessionId, chatId);
      if (!group) throw clientError(400, "That group is not in a Group tag.", { code: "group_not_tagged", field: "chatId" });
    }
    if (messageId) {
      msg = (await db.query(MESSAGE_BY_ID, [sessionId, chatId, messageId])).rows[0];
      if (!msg) throw clientError(400, "That message is not in the chat history.", { code: "unknown_message", field: "messageId" });
      if (msg.from_me) throw clientError(400, "Pick a message the client sent.", { code: "not_a_client_message", field: "messageId" });
      const existing = await ticketStartedBy(db, sessionId, chatId, messageId);
      if (existing) {
        throw clientError(409, `TKT-${existing} was opened on this client message.`, { code: "already_open", ticketId: existing });
      }
      const held = await heldByAnotherEmployee(db, sessionId, chatId, messageId, userId);
      if (held) {
        const owner = (await userName(db, held.ownerId)) ?? "another employee";
        throw clientError(409, `This message is part of TKT-${held.id}, which ${owner} is working on.`, {
          code: "taken_by_other",
          field: "messageId",
        });
      }
    }
    if (!subject) subject = subjectFrom(msg?.text || msg?.preview);
    if (!clientName) clientName = group?.tagName ?? null;
    const id = await insertTicket(db, {
      sessionId,
      tagId: group?.tagId ?? null,
      chatId: chatId || null,
      msg,
      source: "manual",
      channel,
      clientName,
      mt5Login,
      subject,
      description,
      category,
      priority,
      userId,
      at: Date.now(),
    });
    if (!id) throw clientError(409, "This client message already has a ticket.", { code: "already_open" });
    return id;
  });
}

// ---------- changing ----------

/**
 * Closes a ticket (→ done) by hand: the Tickets page, any writer. Inside the
 * caller's transaction; `t` is the locked row. Chat replies such as "done"
 * never close tickets.
 */
export async function closeTicket(db, t, { userId, reason = "done", at }) {
  await db.query(
    `UPDATE tickets SET status = 'done', closed_by_user_id = $2, close_reason = $3, closed_at = $4, updated_at = $4
      WHERE id = $1`,
    [t.id, userId, reason, at]
  );
  await addEvent(db, {
    ticketId: t.id,
    sessionId: t.session_id,
    userId,
    type: "closed",
    fromValue: t.status,
    toValue: "done",
    note: reason,
    at,
  });
}

/** The reopen rule: the employee who opened it, whoever closed it (undoing their own close), or an admin. */
function mayReopen(openedById, closedById, user) {
  return user.role === "admin" || openedById === user.id || (closedById != null && closedById === user.id);
}

async function assertCanReopen(db, t, user) {
  if (mayReopen(t.opened_by_user_id, t.closed_by_user_id, user)) return;
  const owner = (await userName(db, t.opened_by_user_id)) ?? "the employee who opened it";
  const closer =
    t.closed_by_user_id != null && t.closed_by_user_id !== t.opened_by_user_id
      ? await userName(db, t.closed_by_user_id)
      : null;
  const who = closer ? `${owner}, ${closer}` : owner;
  throw clientError(403, `Only ${who} or an admin can reopen this ticket.`, { code: "not_your_ticket" });
}

/**
 * done → `status`, as the same ticket (reopen_count + 1, the close cleared).
 * Inside the caller's transaction; `t` is the locked row. 403 unless `user`
 * may reopen it.
 */
async function reopenTicket(db, t, user, status, at) {
  await assertCanReopen(db, t, user);
  await db.query(
    `UPDATE tickets SET status = $2, closed_by_user_id = NULL, close_reason = NULL, closed_message_id = NULL,
                        closed_at = NULL, reopen_count = reopen_count + 1, updated_at = $3
      WHERE id = $1`,
    [t.id, status, at]
  );
  await addEvent(db, { ticketId: t.id, sessionId: t.session_id, userId: user.id, type: "reopened", fromValue: "done", toValue: status, at });
}

/**
 * Changes any of status / priority / category; each changed field writes one
 * event. Closing (→ done) is allowed for any writer and records who closed it;
 * reopening (done → open) needs the owner, whoever closed it, or an admin. A priority change
 * moves the SLA deadline unless the ticket is done. null when not found.
 */
export async function updateTicket(sessionId, id, user, patch = {}) {
  const has = (k) => Object.prototype.hasOwnProperty.call(patch, k);
  if (!has("status") && !has("priority") && !has("category")) {
    throw clientError(400, "Nothing to change.", { field: "status" });
  }
  const status = has("status") ? oneOf(patch.status, STATUSES, "status", "status") : null;
  if (has("status") && !status) throw clientError(400, "Unknown status.", { field: "status" });
  const reason = oneOf(patch.closeReason, CLOSE_REASONS, "closeReason", "close reason") ?? "done";
  const priority = has("priority") ? oneOf(patch.priority, PRIORITIES, "priority", "priority") : null;
  if (has("priority") && !priority) throw clientError(400, "Unknown priority.", { field: "priority" });

  return withTx(async (db) => {
    const { rows } = await db.query(`SELECT * FROM tickets WHERE session_id = $1 AND id = $2 FOR UPDATE`, [sessionId, id]);
    const t = rows[0];
    if (!t) return null;
    const at = Date.now();
    const ev = (type, fromValue, toValue, note = null) =>
      addEvent(db, { ticketId: id, sessionId, userId: user.id, type, fromValue, toValue, note, at });

    if (has("category")) {
      const category = await validCategory(db, patch.category);
      if (category !== t.category) {
        await db.query(`UPDATE tickets SET category = $2, updated_at = $3 WHERE id = $1`, [id, category, at]);
        await ev("category_changed", t.category, category);
      }
    }
    if (priority && priority !== t.priority) {
      const clientAt = num(t.source_ts) ?? Number(t.opened_at);
      const due = t.status === "done" ? Number(t.sla_due_at) : await slaDue(db, priority, clientAt);
      await db.query(`UPDATE tickets SET priority = $2, sla_due_at = $3, updated_at = $4 WHERE id = $1`, [id, priority, due, at]);
      await ev("priority_changed", t.priority, priority);
    }
    if (status && status !== t.status) {
      if (status === "done") {
        // Any writer may close a ticket when it's done; closeTicket records
        // closed_by_user_id so the UI and the event log show who closed it.
        await closeTicket(db, t, { userId: user.id, reason, at });
      } else if (t.status === "done") {
        // Only an explicit Reopen (→ open) reopens. A "waiting" click from a
        // panel that still showed the ticket open must not undo someone's close.
        if (status !== "open") {
          throw clientError(409, `${t.ticket_no} was closed. Reopen it first.`, { code: "ticket_closed" });
        }
        await reopenTicket(db, t, user, status, at);
      } else {
        await db.query(`UPDATE tickets SET status = $2, updated_at = $3 WHERE id = $1`, [id, status, at]);
        await ev("status_changed", t.status, status);
      }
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
    const t = await db.query(`SELECT id FROM tickets WHERE session_id = $1 AND id = $2 FOR UPDATE`, [sessionId, id]);
    if (!t.rowCount) return null;
    await db.query(`INSERT INTO ticket_notes (ticket_id, author_user_id, body, created_at) VALUES ($1, $2, $3, $4)`, [
      id,
      userId,
      body,
      at,
    ]);
    await db.query(`UPDATE tickets SET updated_at = $2 WHERE id = $1`, [id, at]);
    await addEvent(db, { ticketId: id, sessionId, userId, type: "note_added", at });
    return true;
  });
}

// ---------- attaching a chat message ----------

const PICKER_DONE_MAX = 30;

/** The ticket a chat message is linked to now (as a client message or a reply), or null. */
async function ticketHolding(db, sessionId, chatId, messageId) {
  const { rows } = await db.query(
    `SELECT ticket_id FROM ticket_messages WHERE session_id = $1 AND chat_id = $2 AND message_id = $3`,
    [sessionId, chatId, messageId]
  );
  return rows[0]?.ticket_id ?? null;
}

/**
 * "Attach to ticket" (chat menu). Two cases, by the chat the message is in:
 *  - a group in a Group tag (a client's group): puts a CLIENT message on an
 *    existing ticket, open or done: usually the same client's, but any
 *    client's when the employee picks one (the picker's client chips and
 *    search). A message only linked to another ticket moves here
 *    (`message_moved` there); one that OPENED a ticket never moves (409).
 *    With `reopen: true` a done ticket also reopens, by the reopen rule (403
 *    otherwise, and nothing changes).
 *  - any other group (the team's own group): puts ANY message, an employee's
 *    included, on an OPEN ticket of any client, as role 'internal', so the
 *    team's discussion of the case sits on the ticket. Done tickets refuse
 *    (409 `ticket_closed`); one-to-one chats refuse (400 `not_a_group`).
 * Writes `message_linked` with the actor (note 'internal' for team chat).
 * null when the ticket doesn't exist.
 */
export async function attachMessage(sessionId, id, user, input = {}) {
  const chatId = trimmed(input.chatId);
  const messageId = trimmed(input.messageId);
  if (!chatId) throw clientError(400, "Pick the group.", { field: "chatId" });
  if (!messageId) throw clientError(400, "Pick a message.", { field: "messageId" });
  const reopen = input.reopen === true;

  return withTx(async (db) => {
    const { rows } = await db.query(`SELECT * FROM tickets WHERE session_id = $1 AND id = $2 FOR UPDATE`, [sessionId, id]);
    const t = rows[0];
    if (!t) return null;
    const group = await taggedGroup(db, sessionId, chatId);
    const team = !group;
    if (team) {
      if (!chatId.endsWith("@g.us")) {
        throw clientError(400, "Only messages in a group can be added to a ticket from here.", { code: "not_a_group", field: "chatId" });
      }
      if (t.status === "done") throw clientError(409, `${t.ticket_no} is closed. Reopen it first.`, { code: "ticket_closed" });
    }
    const msg = (await db.query(MESSAGE_BY_ID, [sessionId, chatId, messageId])).rows[0];
    if (!msg) throw clientError(400, "That message is not in the chat history.", { code: "unknown_message", field: "messageId" });
    if (!team) {
      if (msg.from_me) throw clientError(400, "Pick a message the client sent.", { code: "not_a_client_message", field: "messageId" });
      const started = await ticketStartedBy(db, sessionId, chatId, messageId);
      if (started === id) throw clientError(409, `This message opened ${t.ticket_no}.`, { code: "already_attached" });
      if (started) {
        throw clientError(409, `TKT-${started} was opened on this message, so it stays there.`, { code: "message_has_ticket" });
      }
    }
    if ((await ticketHolding(db, sessionId, chatId, messageId)) === id) {
      throw clientError(409, `This message is already on ${t.ticket_no}.`, { code: "already_attached" });
    }

    const at = Date.now();
    if (!team && reopen && t.status === "done") await reopenTicket(db, t, user, "open", at);
    const movedFrom = await claimMessage(db, {
      sessionId,
      chatId,
      messageId,
      ticketId: id,
      userId: user.id,
      at,
      role: team ? "internal" : "client",
    });
    await addEvent(db, {
      ticketId: id,
      sessionId,
      userId: user.id,
      type: "message_linked",
      note: team ? "internal" : null,
      messageId,
      at,
    });
    await db.query(`UPDATE tickets SET updated_at = GREATEST(updated_at, $2) WHERE id = $1`, [id, at]);
    return { movedFrom };
  });
}

/**
 * Choices for "Attach to ticket", in one client scope: `scope` = a Group tag
 * id, "all", or "" (automatic: the chat's own client, or every client once
 * `q` is set, so typing "CentFX" finds CentFX's tickets; a team group always
 * starts on every client). Not-done tickets first in list order, then (client
 * groups only) the latest done ones, each with `canReopen` for `user`; a team
 * message can't go on a done ticket. Also `tags` (every Group tag, for the
 * client chips), `scopeTagId` (the scope used; null = every client), and
 * where the message is now (`startedTicketId` = the ticket it opened, which it
 * can't leave; `onTicketId` = the ticket holding it). `q` searches like the
 * Tickets page (ticket no., subject, MT5 login, client, tag and group name).
 */
export async function pickerTickets(sessionId, user, { chatId, messageId = "", q = "", scope = "" }) {
  const group = await taggedGroup(pool, sessionId, chatId);
  if (!group && !chatId.endsWith("@g.us")) {
    throw clientError(400, "Only messages in a group can be added to a ticket from here.", { code: "not_a_group", field: "chatId" });
  }
  let scopeTagId;
  if (scope === "all") scopeTagId = null;
  else if (scope) {
    scopeTagId = Number(scope);
    if (!Number.isInteger(scopeTagId) || scopeTagId <= 0) throw clientError(400, "Unknown client.", { field: "scope" });
  } else scopeTagId = group && !q.trim() ? group.tagId : null;

  const [open, done, tags, startedTicketId, onTicketId] = await Promise.all([
    listTickets(sessionId, user.id, { tab: "open", tagId: scopeTagId, q }),
    group
      ? listTickets(sessionId, user.id, { tab: "done", tagId: scopeTagId, q, doneLimit: PICKER_DONE_MAX })
      : { tickets: [] },
    pool.query(`SELECT id, name, color FROM ticket_tags WHERE session_id = $1 ORDER BY lower(name)`, [sessionId]),
    group && messageId ? ticketStartedBy(pool, sessionId, chatId, messageId) : null,
    messageId ? ticketHolding(pool, sessionId, chatId, messageId) : null,
  ]);
  const tickets = [...open.tickets, ...done.tickets].map((t) => ({
    ...t,
    canReopen: t.status === "done" && mayReopen(t.openedBy?.id ?? null, t.closedBy?.id ?? null, user),
  }));
  return {
    tag: group ? { id: group.tagId, name: group.tagName } : null,
    team: !group,
    tags: tags.rows.map((r) => ({ id: r.id, name: r.name, color: r.color })),
    scopeTagId,
    startedTicketId,
    onTicketId,
    tickets,
  };
}

// ---------- New ticket pickers ----------

/** Tagged groups for the New ticket form. */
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

/** The latest client messages of a tagged group, newest first, for the form. */
export async function pickerMessages(sessionId, chatId) {
  const { rows } = await pool.query(
    `SELECT m.id, COALESCE(NULLIF(m.text, ''), m.preview) AS text, m.ts, ${SENDER_NAME} AS sender_display,
            EXISTS (SELECT 1 FROM tickets t WHERE t.session_id = m.session_id AND t.chat_id = m.chat_id
                     AND t.source_message_id = m.id) AS has_ticket
       FROM messages m ${SENDER_JOINS}
      WHERE m.session_id = $1 AND m.chat_id = $2 AND m.from_me = FALSE
        AND EXISTS (SELECT 1 FROM ticket_tag_groups g WHERE g.session_id = m.session_id AND g.chat_id = m.chat_id)
      ORDER BY m.ts DESC, m.id DESC
      LIMIT 40`,
    [sessionId, chatId]
  );
  const messages = rows.map((r) => ({
    id: r.id,
    chatId,
    text: r.text || "",
    ts: Number(r.ts),
    senderName: r.sender_display || null,
    hasTicket: r.has_ticket,
  }));
  return attachMentions(sessionId, messages, (m) => [m.text]);
}

// ---------- settings ----------

export async function getSettings() {
  const [kw, cats, sla] = await Promise.all([
    pool.query(`SELECT kind, phrase FROM ticket_keywords ORDER BY kind, phrase`),
    pool.query(`SELECT name FROM ticket_categories ORDER BY lower(name)`),
    slaMinutes(),
  ]);
  const lists = { open: [], close: [], ask: [] };
  for (const r of kw.rows) lists[r.kind].push(r.phrase);
  return { ...lists, categories: cats.rows.map((r) => r.name), sla };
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

function cleanSla(raw) {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    throw clientError(400, "SLA times must be minutes per priority.", { field: "sla" });
  }
  const out = {};
  for (const [priority, value] of Object.entries(raw)) {
    if (!PRIORITIES.includes(priority)) throw clientError(400, "Unknown priority.", { field: "sla" });
    const minutes = Number(value);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > SLA_MAX_MINUTES) {
      throw clientError(400, `SLA times are whole minutes from 1 to ${SLA_MAX_MINUTES} (30 days).`, {
        field: `sla.${priority}`,
      });
    }
    out[priority] = minutes;
  }
  return out;
}

/** Replaces the lists given in `input` ({ open?, close?, ask?, categories?, sla? }). */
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
  const sla = input?.sla === undefined ? undefined : cleanSla(input.sla);
  await withTx(async (db) => {
    for (const [kind, phrases] of Object.entries(lists)) {
      await db.query(`DELETE FROM ticket_keywords WHERE kind = $1`, [kind]);
      await db.query(`INSERT INTO ticket_keywords (kind, phrase) SELECT $1, unnest($2::text[])`, [kind, phrases]);
    }
    if (categories) {
      await db.query(`DELETE FROM ticket_categories`);
      await db.query(`INSERT INTO ticket_categories (name) SELECT unnest($1::text[])`, [categories]);
    }
    for (const [priority, minutes] of Object.entries(sla ?? {})) {
      await db.query(`UPDATE ticket_sla SET minutes = $2 WHERE priority = $1`, [priority, minutes]);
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
