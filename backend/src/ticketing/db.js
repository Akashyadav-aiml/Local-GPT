// Ticketing — group tags, the first part of docs/ticketing-plan.md.
//
// One client usually has several WhatsApp groups. An admin makes a tag per
// client (for example "CentFX") and puts that client's groups in it. A group
// belongs to one tag at most, so a client message can never land in two
// tags. Admin-only, and never shown in the chat UI.
//
//   ticket_tags        one row per tag: name (unique per session, any case),
//                      colour (the chat-tag palette), optional description
//   ticket_tag_groups  tag ↔ WhatsApp group; UNIQUE (session_id, chat_id)
//                      enforces one tag per group in Postgres, not only here
//
// Boundary (the plan's §1): sends nothing, only READS chats + group_metadata
// for group names, and imports nothing from sessionManager, Baileys or
// notifications/. Every query scopes by session_id (the company session).
// Tags are business data: a re-pair keeps them, like chat tags.

import { pool } from "../../db.js";
import { initTicketsTables } from "./schema.js";
import { clientError } from "./tickets.js";

const SKIP_DB = process.env.SKIP_DB === "1";

/** Same palette as chat tags (support-routes.js TAG_COLORS); app-validated, no DB CHECK. */
export const TAG_COLORS = ["gray", "red", "orange", "yellow", "green", "blue", "purple", "pink"];

const NAME_MAX = 60;
const DESCRIPTION_MAX = 200;
const ADD_MAX = 200;

export async function initTicketingSchema() {
  if (SKIP_DB) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ticket_tags (
      id                  SERIAL PRIMARY KEY,
      session_id          TEXT NOT NULL,
      name                TEXT NOT NULL,
      color               TEXT NOT NULL DEFAULT 'gray',
      description         TEXT,
      created_by_user_id  INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      created_at          BIGINT NOT NULL,
      updated_at          BIGINT NOT NULL
    );
  `);
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS ux_ticket_tags_name ON ticket_tags (session_id, lower(name))`
  );
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ticket_tag_groups (
      tag_id            INTEGER NOT NULL REFERENCES ticket_tags(id) ON DELETE CASCADE,
      session_id        TEXT NOT NULL,
      chat_id           TEXT NOT NULL,
      added_by_user_id  INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      added_at          BIGINT NOT NULL,
      PRIMARY KEY (tag_id, chat_id),
      CONSTRAINT ticket_tag_groups_one_tag UNIQUE (session_id, chat_id)
    );
  `);
  // The tickets themselves (./schema.js); ticket_tags must exist first.
  await initTicketsTables();
}

function cleanName(raw) {
  const name = String(raw ?? "").trim();
  if (!name) throw clientError(400, "Enter a tag name.", { field: "name" });
  if (name.length > NAME_MAX) throw clientError(400, `A tag name must be ≤ ${NAME_MAX} characters.`, { field: "name" });
  return name;
}

function cleanColor(raw) {
  const color = raw == null || raw === "" ? "gray" : String(raw);
  if (!TAG_COLORS.includes(color)) throw clientError(400, "Pick one of the listed colours.", { field: "color" });
  return color;
}

function cleanDescription(raw) {
  if (raw == null) return null;
  const d = String(raw).trim();
  if (d.length > DESCRIPTION_MAX) {
    throw clientError(400, `A description must be ≤ ${DESCRIPTION_MAX} characters.`, { field: "description" });
  }
  return d || null;
}

// A unique violation on the case-insensitive name index becomes a 409 the
// form can show next to the name; any other error passes through.
function nameTakenError(e) {
  if (e?.code !== "23505" || e?.constraint !== "ux_ticket_tags_name") return e;
  return clientError(409, "A tag with this name already exists.", { code: "tag_name_taken", field: "name" });
}

// A group's name as the inbox shows it, then the metadata subject, then the id.
const GROUP_NAME = `COALESCE(NULLIF(c.name, ''), NULLIF(gm.name, ''), g.chat_id)`;

/** Every tag of the session with its groups (alphabetical), tags by name. */
export async function listTags(sessionId, onlyId = null) {
  const { rows } = await pool.query(
    `SELECT t.id, t.name, t.color, t.description, t.created_at, t.updated_at,
            COALESCE(
              json_agg(
                json_build_object('chatId', g.chat_id, 'name', ${GROUP_NAME}, 'addedAt', g.added_at)
                ORDER BY lower(${GROUP_NAME})
              ) FILTER (WHERE g.chat_id IS NOT NULL),
              '[]'
            ) AS groups
       FROM ticket_tags t
       LEFT JOIN ticket_tag_groups g ON g.tag_id = t.id AND g.session_id = t.session_id
       LEFT JOIN chats c ON c.session_id = g.session_id AND c.id = g.chat_id
       LEFT JOIN group_metadata gm ON gm.session_id = g.session_id AND gm.group_id = g.chat_id
      WHERE t.session_id = $1 AND ($2::int IS NULL OR t.id = $2)
      GROUP BY t.id
      ORDER BY lower(t.name)`,
    [sessionId, onlyId]
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    color: r.color,
    description: r.description,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    groups: r.groups.map((g) => ({ chatId: g.chatId, name: g.name, addedAt: Number(g.addedAt) })),
  }));
}

async function getTag(sessionId, id) {
  return (await listTags(sessionId, id))[0] || null;
}

/** The company number's WhatsApp groups that are not in any tag yet. */
export async function listAvailableGroups(sessionId) {
  const { rows } = await pool.query(
    `SELECT c.id AS chat_id, COALESCE(NULLIF(c.name, ''), NULLIF(gm.name, ''), c.id) AS name
       FROM chats c
       LEFT JOIN group_metadata gm ON gm.session_id = c.session_id AND gm.group_id = c.id
      WHERE c.session_id = $1 AND c.id LIKE '%@g.us'
        AND NOT EXISTS (
          SELECT 1 FROM ticket_tag_groups g WHERE g.session_id = c.session_id AND g.chat_id = c.id
        )
      ORDER BY lower(COALESCE(NULLIF(c.name, ''), NULLIF(gm.name, ''), c.id))`,
    [sessionId]
  );
  return rows.map((r) => ({ chatId: r.chat_id, name: r.name }));
}

export async function createTag(sessionId, userId, input) {
  const name = cleanName(input?.name);
  const color = cleanColor(input?.color);
  const description = cleanDescription(input?.description);
  const now = Date.now();
  try {
    const { rows } = await pool.query(
      `INSERT INTO ticket_tags (session_id, name, color, description, created_by_user_id, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING id`,
      [sessionId, name, color, description, userId, now]
    );
    return getTag(sessionId, rows[0].id);
  } catch (e) {
    throw nameTakenError(e);
  }
}

/** Change any of name / colour / description. null when the tag doesn't exist. */
export async function updateTag(sessionId, id, patch) {
  const p = patch || {};
  const sets = [];
  const vals = [sessionId, id];
  const set = (col, v) => {
    vals.push(v);
    sets.push(`${col} = $${vals.length}`);
  };
  if (p.name !== undefined) set("name", cleanName(p.name));
  if (p.color !== undefined) set("color", cleanColor(p.color));
  if (p.description !== undefined) set("description", cleanDescription(p.description));
  if (!sets.length) throw clientError(400, "Nothing to change.");
  set("updated_at", Date.now());
  try {
    const { rowCount } = await pool.query(
      `UPDATE ticket_tags SET ${sets.join(", ")} WHERE session_id = $1 AND id = $2`,
      vals
    );
    return rowCount ? getTag(sessionId, id) : null;
  } catch (e) {
    throw nameTakenError(e);
  }
}

/** Deletes the tag; its groups become free (cascade). false when it didn't exist. */
export async function deleteTag(sessionId, id) {
  const { rowCount } = await pool.query(`DELETE FROM ticket_tags WHERE session_id = $1 AND id = $2`, [sessionId, id]);
  return rowCount > 0;
}

/**
 * Put groups in a tag. Each must be a WhatsApp group chat of this session;
 * one already in this tag is skipped. A group in another tag refuses the whole
 * request (409 group_in_other_tag, `conflicts` names them); nothing is moved
 * silently. Returns the tag, or null when the tag doesn't exist.
 */
export async function addGroups(sessionId, tagId, rawChatIds, userId) {
  if (!Array.isArray(rawChatIds) || rawChatIds.length === 0) {
    throw clientError(400, "Pick at least one group.", { field: "chatIds" });
  }
  const chatIds = [...new Set(rawChatIds.map((c) => String(c ?? "").trim()))];
  if (chatIds.length > ADD_MAX) throw clientError(400, `Add at most ${ADD_MAX} groups at a time.`, { field: "chatIds" });
  if (chatIds.some((c) => !c.endsWith("@g.us"))) {
    throw clientError(400, "Only WhatsApp groups can go in a tag.", { code: "not_a_group", field: "chatIds" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const tag = await client.query(
      `SELECT id FROM ticket_tags WHERE session_id = $1 AND id = $2 FOR UPDATE`,
      [sessionId, tagId]
    );
    if (!tag.rowCount) {
      await client.query("ROLLBACK");
      return null;
    }
    const known = await client.query(
      `SELECT id FROM chats WHERE session_id = $1 AND id = ANY($2::text[])`,
      [sessionId, chatIds]
    );
    if (known.rowCount !== chatIds.length) {
      throw clientError(400, "Some of these groups are not in the company chat list.", { code: "unknown_group", field: "chatIds" });
    }
    const taken = await client.query(
      `SELECT g.chat_id, ${GROUP_NAME} AS group_name, t.id AS tag_id, t.name AS tag_name
         FROM ticket_tag_groups g
         JOIN ticket_tags t ON t.id = g.tag_id
         LEFT JOIN chats c ON c.session_id = g.session_id AND c.id = g.chat_id
         LEFT JOIN group_metadata gm ON gm.session_id = g.session_id AND gm.group_id = g.chat_id
        WHERE g.session_id = $1 AND g.chat_id = ANY($2::text[]) AND g.tag_id <> $3`,
      [sessionId, chatIds, tagId]
    );
    if (taken.rowCount) throw inOtherTag(taken.rows);
    await client.query(
      `INSERT INTO ticket_tag_groups (tag_id, session_id, chat_id, added_by_user_id, added_at)
       SELECT $1, $2, unnest($3::text[]), $4, $5
       ON CONFLICT (tag_id, chat_id) DO NOTHING`,
      [tagId, sessionId, chatIds, userId, Date.now()]
    );
    await client.query(`UPDATE ticket_tags SET updated_at = $3 WHERE session_id = $1 AND id = $2`, [
      sessionId,
      tagId,
      Date.now(),
    ]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    // Another admin put the same group in another tag between our check and insert.
    if (e?.code === "23505" && e?.constraint === "ticket_tag_groups_one_tag") {
      throw clientError(409, "A group was just added to another tag. Reload and try again.", {
        code: "group_in_other_tag",
      });
    }
    throw e;
  } finally {
    client.release();
  }
  return getTag(sessionId, tagId);
}

function inOtherTag(rows) {
  const first = rows[0];
  const more = rows.length > 1 ? ` (and ${rows.length - 1} more)` : "";
  return clientError(409, `"${first.group_name}" is already in the tag "${first.tag_name}"${more}.`, {
    code: "group_in_other_tag",
  });
}

/** Take a group out of a tag. false when it wasn't in that tag. */
export async function removeGroup(sessionId, tagId, chatId) {
  const { rowCount } = await pool.query(
    `DELETE FROM ticket_tag_groups WHERE session_id = $1 AND tag_id = $2 AND chat_id = $3`,
    [sessionId, tagId, chatId]
  );
  if (rowCount) {
    await pool.query(`UPDATE ticket_tags SET updated_at = $3 WHERE session_id = $1 AND id = $2`, [
      sessionId,
      tagId,
      Date.now(),
    ]);
  }
  return rowCount > 0;
}
