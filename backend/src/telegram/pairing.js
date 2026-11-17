// Connecting the company Telegram account (docs/telegram-inbox-plan.md §2).
//
// QR: auth.exportLoginToken returns a token valid ≤30 s; the QR encodes
// tg://login?token=<base64url>. We re-export before it expires until the
// phone accepts it (UpdateLoginToken), then export once more to collect the
// authorization (or follow a DC migration). A cloud password (2FA) is asked
// for afterwards. Phone number + login code is the fallback.
//
// One pairing at a time; it stops on its own after 3 minutes without a scan.
// The QR, the login code and the 2FA password are never stored or logged, and
// pairing state (which carries the QR) goes to admins only.

import QRCode from "qrcode";
import { Api } from "telegram";

import { telegramConfig } from "./config.js";
import { createTelegramClient, rpcError, floodSeconds } from "./client.js";
import { saveConnectedAccount } from "./db.js";
import { displayName } from "./normalize.js";
import { emitAdmins } from "./realtime.js";
import { telegramService, TelegramHttpError } from "./service.js";
import { audit } from "../auth/audit.js";
import { logger } from "../util/logger.js";

const REFRESH_EARLY_MS = 2_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function maskPhone(phone) {
  const d = String(phone).replace(/[^\d+]/g, "");
  return d.length <= 4 ? d : `${d.slice(0, 3)}${"•".repeat(Math.max(0, d.length - 5))}${d.slice(-2)}`;
}

class Pairing {
  constructor() {
    this.reset();
  }

  reset() {
    this.view = { state: "idle" };
    this.client = null;
    this.run = 0; // generation: a stale loop stops when it no longer matches
    this.actor = null;
    this.phone = null;
    this.phoneCodeHash = null;
    this.deadline = 0;
    this._wake = null; // resolves the current wait when the phone accepts the QR
  }

  status() {
    // A finished pairing whose account was later disconnected shows as idle again.
    if (this.view.state === "connected" && !telegramService.connected()) return { state: "idle" };
    return { ...this.view };
  }

  _set(view) {
    this.view = view;
    emitAdmins("tg:pairing", this.status());
  }

  _active() {
    return ["starting", "qr", "code_sent", "password_needed"].includes(this.view.state);
  }

  async _newClient(actor) {
    const cfg = telegramConfig();
    if (!cfg.enabled) throw new TelegramHttpError(503, "telegram_disabled", "Telegram isn't turned on for this portal.");
    if (!cfg.appConfigured) {
      throw new TelegramHttpError(409, "app_not_configured", "Set up the portal's Telegram app (api_id and api_hash) first.");
    }
    if (telegramService.connected()) throw new TelegramHttpError(409, "already_connected", "Telegram is already connected. Disconnect it first.");
    await this._dispose();
    const run = ++this.run;
    this.actor = actor;
    this.deadline = Date.now() + telegramConfig().pairingTimeoutMs;
    this._set({ state: "starting" });
    const client = createTelegramClient("", { pairing: true });
    this.client = client;
    await client.connect();
    if (run !== this.run) throw new TelegramHttpError(409, "pairing_cancelled", "Pairing was cancelled.");
    await audit({
      eventType: "telegram.pairing_started",
      actorUserId: actor?.id ?? null,
      actorUsername: actor?.username ?? null,
      sourceIp: actor?.ip ?? null,
    });
    logger.info({ by: actor?.id ?? null }, "tg_pairing_started");
    return { client, run };
  }

  /** Starts a QR pairing, or returns the one already running. */
  async startQr(actor) {
    if (this._active()) return this.status();
    try {
      const { client, run } = await this._newClient(actor);
      client.addEventHandler((update) => {
        if (update instanceof Api.UpdateLoginToken) this._wake?.();
      });
      this._qrLoop(client, run).catch((e) => this._fail(e, run));
      // Return once the first code is ready (or the attempt failed).
      for (let i = 0; i < 100 && this.view.state === "starting" && run === this.run; i++) await sleep(100);
      return this.status();
    } catch (e) {
      // Refusals before any connection (not set up, already connected) go back as they are.
      if (e instanceof TelegramHttpError && e.code !== "pairing_cancelled") {
        this._set({ state: "idle" });
        throw e;
      }
      this._fail(e, this.run);
      return this.status();
    }
  }

  /**
   * Checks an api_id/api_hash with Telegram before they are saved, by asking
   * for a login token with them: the exact call the QR needs, and one that
   * takes the app explicitly. (help.getNearestDc does NOT check the app:
   * Telegram answered it for a made-up api_id on 2026-11-16.) The token is
   * thrown away. Throws a TelegramHttpError; resolves when Telegram accepts.
   */
  async verifyApp(apiId, apiHash) {
    const app = { apiId: Number(apiId), apiHash: String(apiHash) };
    const client = createTelegramClient("", { pairing: true, app });
    try {
      await client.connect();
      await client.invoke(new Api.auth.ExportLoginToken({ apiId: app.apiId, apiHash: app.apiHash, exceptIds: [] }));
    } catch (e) {
      const name = rpcError(e);
      if (name === "API_ID_INVALID" || name === "API_ID_PUBLISHED_FLOOD") {
        throw new TelegramHttpError(400, "app_rejected", "Telegram didn't accept this api_id and api_hash. Copy both again from my.telegram.org.");
      }
      logger.warn({ rpc: name || null, err: e?.message }, "tg_app_check_failed");
      throw new TelegramHttpError(502, "telegram_unreachable", "Couldn't reach Telegram to check them. Try again.");
    } finally {
      await client.destroy().catch(() => {});
    }
  }

  async _qrLoop(client, run) {
    const cfg = telegramConfig();
    while (run === this.run) {
      const res = await client.invoke(new Api.auth.ExportLoginToken({ apiId: cfg.apiId, apiHash: cfg.apiHash, exceptIds: [] }));
      if (run !== this.run) return;
      if (await this._handleToken(client, res, run)) return;
      const expiresAt = res.expires * 1000;
      const url = `tg://login?token=${Buffer.from(res.token).toString("base64url")}`;
      const qr = await QRCode.toDataURL(url, { margin: 1, width: 280, errorCorrectionLevel: "M" });
      this._set({ state: "qr", qr, expiresAt });
      logger.debug({ expiresAt }, "tg_qr_emitted");
      const wait = Math.max(1_000, Math.min(expiresAt - Date.now() - REFRESH_EARLY_MS, 30_000));
      const timeLeft = this.deadline - Date.now();
      if (timeLeft <= 0) {
        await this._expire(run);
        return;
      }
      const scannedSignal = new Promise((resolve) => (this._wake = resolve));
      const scanned = await Promise.race([scannedSignal.then(() => true), sleep(Math.min(wait, timeLeft)).then(() => false)]);
      if (run !== this.run) return;
      if (scanned) {
        const done = await client.invoke(new Api.auth.ExportLoginToken({ apiId: cfg.apiId, apiHash: cfg.apiHash, exceptIds: [] }));
        if (await this._handleToken(client, done, run)) return;
      }
      if (Date.now() >= this.deadline) {
        await this._expire(run);
        return;
      }
    }
  }

  /** True when the token result finished the login (success or migration). */
  async _handleToken(client, res, run) {
    if (res instanceof Api.auth.LoginTokenSuccess) {
      await this._finish(client, res.authorization.user, run);
      return true;
    }
    if (res instanceof Api.auth.LoginTokenMigrateTo) {
      await client._switchDC(res.dcId);
      const imported = await client.invoke(new Api.auth.ImportLoginToken({ token: res.token }));
      if (imported instanceof Api.auth.LoginTokenSuccess) {
        await this._finish(client, imported.authorization.user, run);
        return true;
      }
    }
    return false;
  }

  async _expire(run) {
    if (run !== this.run) return;
    await this._dispose();
    this._set({ state: "error", error: "The code expired. Show a new code to try again." });
  }

  /** Phone fallback, step 1: Telegram sends a login code to the account's Telegram app. */
  async startPhone(actor, phone) {
    const clean = String(phone || "").replace(/[\s()-]/g, "");
    if (!/^\+?\d{6,16}$/.test(clean)) throw new TelegramHttpError(400, "bad_phone", "Enter the phone number with its country code, e.g. +91 98765 43210.");
    const { client, run } = await this._newClient(actor);
    try {
      const cfg = telegramConfig();
      const sent = await client.sendCode({ apiId: cfg.apiId, apiHash: cfg.apiHash }, clean);
      if (run !== this.run) return this.status();
      this.phone = clean;
      this.phoneCodeHash = sent.phoneCodeHash;
      this._set({ state: "code_sent", phone: maskPhone(clean) });
      return this.status();
    } catch (e) {
      if (rpcError(e) === "PHONE_NUMBER_INVALID") {
        await this._dispose();
        this._set({ state: "idle" });
        throw new TelegramHttpError(400, "bad_phone", "Telegram doesn't know this phone number.");
      }
      this._fail(e, run);
      return this.status();
    }
  }

  /** Phone fallback, step 2. */
  async submitCode(code) {
    if (this.view.state !== "code_sent" || !this.client) throw new TelegramHttpError(409, "no_pairing", "Start again: no login code is pending.");
    const run = this.run;
    const client = this.client;
    try {
      const res = await client.invoke(
        new Api.auth.SignIn({ phoneNumber: this.phone, phoneCodeHash: this.phoneCodeHash, phoneCode: String(code || "").replace(/\D/g, "") })
      );
      if (res instanceof Api.auth.AuthorizationSignUpRequired) {
        await this._dispose();
        this._set({ state: "error", error: "This phone number has no Telegram account." });
        return this.status();
      }
      await this._finish(client, res.user, run);
      return this.status();
    } catch (e) {
      const name = rpcError(e);
      if (name === "PHONE_CODE_INVALID" || name === "PHONE_CODE_EMPTY") throw new TelegramHttpError(400, "bad_code", "Wrong code.");
      if (name === "SESSION_PASSWORD_NEEDED") return this._askPassword(client, run);
      this._fail(e, run);
      return this.status();
    }
  }

  async _askPassword(client, run) {
    const pw = await client.invoke(new Api.account.GetPassword());
    if (run !== this.run) return this.status();
    this._set({ state: "password_needed", passwordHint: pw.hint || null });
    return this.status();
  }

  /** 2FA step after a scan or a code. A wrong password keeps the step open. */
  async submitPassword(password, ip) {
    if (this.view.state !== "password_needed" || !this.client) throw new TelegramHttpError(409, "no_pairing", "No password is being asked for.");
    if (typeof password !== "string" || !password) throw new TelegramHttpError(400, "bad_password", "Enter the password.");
    const run = this.run;
    const client = this.client;
    // GramJS does the SRP math; onError stops its retry loop at the first
    // failure so a wrong password comes back here instead of being retried.
    let failure = null;
    try {
      const cfg = telegramConfig();
      const user = await client.signInWithPassword(
        { apiId: cfg.apiId, apiHash: cfg.apiHash },
        {
          password: async () => password,
          onError: async (e) => {
            failure = e;
            return true;
          },
        }
      );
      await this._finish(client, user, run);
      return this.status();
    } catch (caught) {
      const e = failure || caught;
      if (rpcError(e) === "PASSWORD_HASH_INVALID") {
        await audit({
          eventType: "telegram.password_failure",
          actorUserId: this.actor?.id ?? null,
          actorUsername: this.actor?.username ?? null,
          sourceIp: ip ?? null,
          outcome: "failure",
        });
        throw new TelegramHttpError(403, "bad_password", "Wrong password.");
      }
      this._fail(e, run);
      return this.status();
    }
  }

  async _finish(client, user, run) {
    if (run !== this.run) return;
    if (!(user instanceof Api.User)) {
      // A scan can also end in "password needed" instead of a user.
      throw Object.assign(new Error("SESSION_PASSWORD_NEEDED"), { errorMessage: "SESSION_PASSWORD_NEEDED" });
    }
    const session = client.session.save();
    const account = await saveConnectedAccount({
      tgUserId: user.id.toString(),
      name: displayName(user) || "Telegram",
      username: user.username || null,
      phone: user.phone ? `+${user.phone}` : null,
      session,
      byUserId: this.actor?.id ?? null,
    });
    await audit({
      eventType: "telegram.connected",
      actorUserId: this.actor?.id ?? null,
      actorUsername: this.actor?.username ?? null,
      sourceIp: this.actor?.ip ?? null,
      detail: { accountId: account.id, account: account.name },
    });
    // Hand the live client to the service; pairing no longer owns it.
    this.client = null;
    this.run++;
    this._set({ state: "connected" });
    await telegramService.adopt(account, client);
  }

  _fail(e, run) {
    if (run !== this.run) return;
    const name = rpcError(e);
    if (name === "SESSION_PASSWORD_NEEDED" && this.client) {
      this._askPassword(this.client, run).catch((err) => this._fail(err, run));
      return;
    }
    const flood = floodSeconds(e);
    const appRejected = name === "API_ID_INVALID" || name === "API_ID_PUBLISHED_FLOOD";
    const fromEnv = telegramConfig().appSource === "env";
    const error =
      flood != null
        ? `Telegram asks to wait ${flood} seconds before trying again.`
        : name === "PHONE_CODE_EXPIRED"
          ? "The code expired. Start again."
          : appRejected
            ? fromEnv
              ? "Telegram rejected this portal's api_id/api_hash. Check TELEGRAM_API_ID and TELEGRAM_API_HASH in backend/.env."
              : "Telegram rejected this portal's api_id/api_hash. Enter them again from my.telegram.org."
            : "Couldn't reach Telegram. Try again.";
    logger.warn({ rpc: name || null, err: e?.message }, "tg_pairing_failed");
    this._dispose().catch(() => {});
    this._set(appRejected ? { state: "error", error, code: "app_rejected" } : { state: "error", error });
  }

  async _dispose() {
    const c = this.client;
    this.client = null;
    this.run++;
    if (c) await c.destroy().catch(() => {});
  }

  async cancel() {
    await this._dispose();
    this._set({ state: "idle" });
  }
}

export const telegramPairing = new Pairing();
