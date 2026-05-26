// Per-session health detector.
//
// The auto-resume path on boot starts every session whose creds.json exists.
// That can leave the portal in misleading states:
//
//   "credsless_connected"     — DB says connected, but creds.json is gone
//                                (file deleted out-of-band, mount missing).
//                                Phone shows no linked device. Re-pair required.
//
//   "logged_out_pending_repair" — creds.json exists but the WhatsApp account
//                                  was unlinked from the phone during the
//                                  backend outage. Baileys will reconnect, fail
//                                  with loggedOut, the existing wipe path will
//                                  fire — but the user sees green for 5-15s
//                                  while that happens. detectSessionHealth
//                                  flags it immediately for the admin banner.
//
//   "stale_event_loop"         — DB+memory say connected, but no Baileys event
//                                  in WA_WATCHDOG_STALE_MS. The watchdog will
//                                  force a reconnect soon; surfacing it sooner
//                                  lets the admin act if they want to.
//
//   "ok"                       — every signal aligns. Nothing to surface.
//
// Pure-read: never mutates state. Safe to call from polling endpoints.

import fs from "fs";
import path from "path";

import { getSession } from "./db.js";
import { sessionManager } from "./sessionManager.js";

const AUTH_DIR = process.env.AUTH_DIR
  ? path.resolve(process.env.AUTH_DIR)
  : path.resolve(process.cwd(), "auth");

const STALE_MS = Number(process.env.WA_WATCHDOG_STALE_MS) || 10 * 60_000;

export async function detectSessionHealth(sessionId) {
  if (!sessionId) return null;
  const row = await getSession(sessionId);
  if (!row) return null;

  const credsPath = path.join(AUTH_DIR, sessionId, "creds.json");
  const credsOnDisk = fs.existsSync(credsPath);

  const live = sessionManager.get(sessionId);
  const baileysConnected = !!live?.connected;
  const lastEventAt = live?.lastEventAt || null;
  const lastMessageAt = live?.lastMessageAt || null;
  const msSinceLastEvent = lastEventAt ? Date.now() - lastEventAt : null;
  const msSinceLastMessage = lastMessageAt ? Date.now() - lastMessageAt : null;

  let drift = "ok";

  // Drift 1: DB claims connected but creds are gone (or directory missing).
  // The reconnect attempt won't ever succeed without creds.
  if (row.status === "connected" && !credsOnDisk) {
    drift = "credsless_connected";
  }

  // Drift 2: creds exist but the row was just reset to pending by the
  // logged-out path (which wipes creds + resets to pending). If creds are
  // present AND row says pending → either a fresh QR is waiting or the user
  // was unlinked during downtime.
  if (drift === "ok" && row.status === "pending" && credsOnDisk) {
    // Could be the brief window during purge — the wipe rm is recursive and
    // the credsOnDisk check could see a stale file. Treat as a soft alert.
    drift = "logged_out_pending_repair";
  }

  // Drift 3: Baileys says connected but no event in STALE_MS — watchdog
  // is about to fire. Surfaces the half-open-socket case before the
  // user notices the inbox going quiet.
  if (
    drift === "ok" &&
    baileysConnected &&
    msSinceLastEvent !== null &&
    msSinceLastEvent > STALE_MS
  ) {
    drift = "stale_event_loop";
  }

  return {
    sessionId,
    credsOnDisk,
    dbStatus: row.status,
    baileysConnected,
    msSinceLastEvent,
    msSinceLastMessage,
    drift,
  };
}

export async function detectAllSessionHealth(sessionIds) {
  const out = {};
  await Promise.all(
    (sessionIds || []).map(async (id) => {
      const h = await detectSessionHealth(id);
      if (h) out[id] = h;
    })
  );
  return out;
}
