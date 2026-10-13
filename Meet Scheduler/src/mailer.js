'use strict';
const config = require('./config');
const links = require('./links');
const google = require('./google');
const T = require('./time');
const { getSettings } = require('./db');

const MIN = 60000;
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const unesc = s => s.replace(/&(amp|lt|gt|quot|#39);/g, (m, k) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" }[k]));

function describeOffset(min) {
  if (min === 0) return 'at the start time';
  if (min % 1440 === 0) return `${min / 1440} day${min === 1440 ? '' : 's'} before`;
  if (min % 60 === 0) return `${min / 60} hour${min === 60 ? '' : 's'} before`;
  return `${min} minutes before`;
}

function layout({ heading, intro, rows = [], button, footer }) {
  const rowHtml = rows.map(([k, v]) => `
    <tr><td style="padding:6px 16px 6px 0;color:#4a4945;vertical-align:top;white-space:nowrap">${esc(k)}</td>
        <td style="padding:6px 0;color:#141414">${v}</td></tr>`).join('');
  const html = `<!doctype html><html><body style="margin:0;background:#f6f5f1;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.55;color:#141414">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 16px">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #e6e4dd;border-radius:18px">
    <tr><td style="padding:28px 28px 8px"><div style="font-size:13px;color:#4a4945">${esc(config.companyName)}</div>
      <h1 style="margin:6px 0 12px;font-size:24px;line-height:1.3;font-weight:400">${esc(heading)}</h1>
      <p style="margin:0 0 16px">${intro}</p>
      ${rows.length ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 20px">${rowHtml}</table>` : ''}
      ${button ? `<p style="margin:0 0 24px"><a href="${esc(button.href)}" style="display:inline-block;background:#161616;color:#e5c04a;text-decoration:none;padding:11px 24px;border-radius:10px;font-weight:500">${esc(button.label)}</a></p>` : ''}
    </td></tr>
    ${footer ? `<tr><td style="padding:16px 28px 24px;border-top:1px solid #e6e4dd;font-size:13px;color:#4a4945">${footer}</td></tr>` : ''}
  </table></td></tr></table></body></html>`;
  // The plain-text part is stripped from the escaped HTML, so entities are decoded back at the end.
  const text = unesc([
    config.companyName, '', heading, '', intro.replace(/<[^>]+>/g, ''), '',
    ...rows.map(([k, v]) => `${k}: ${String(v).replace(/<[^>]+>/g, '')}`),
    ...(button ? ['', `${button.label}: ${button.href}`] : []),
    ...(footer ? ['', footer.replace(/<a [^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/g, '$2: $1').replace(/<[^>]+>/g, '')] : []),
  ].join('\n'));
  return { html, text };
}

function meetingRows(b, tz, settings) {
  const rows = [
    ['Meeting', esc(b.title)],
    ['When', `${esc(T.formatForHuman(b.start_utc, tz))} (${esc(tz)})`],
    ['Length', `${Math.round((b.end_utc - b.start_utc) / MIN)} minutes`],
  ];
  if (tz !== settings.timezone) rows.push(['Our time', esc(`${T.formatForHuman(b.start_utc, settings.timezone)} (${settings.timezone})`)]);
  rows.push(['Google Meet', b.meet_link ? `<a href="${esc(b.meet_link)}" style="color:#7d6000">${esc(b.meet_link)}</a>` : 'The link will be sent before the meeting.']);
  return rows;
}

// Links in client emails use the clients' own address (src/links.js), never the portal's. The host's
// "Open bookings" goes to the portal page that holds the panel.
const cancelUrl = b => links.cancelUrl(b.cancel_token);
const panelUrl = () => `${new URL(config.publicBaseUrl).origin}${config.crm.returnPath}`;

// settings: those of the user the email belongs to (host_name is who clients meet).
function render(kind, b, settings, payload) {
  const ctz = b?.client_timezone;
  const host = settings.host_name || config.hostName;
  switch (kind) {
    case 'client_confirmation': return {
      subject: `Confirmed: ${b.title} on ${T.formatForHuman(b.start_utc, ctz)}`,
      ...layout({
        heading: 'Your meeting is booked',
        intro: `Hi ${esc(b.client_name)}, your Google Meet call with ${esc(host)} is confirmed.`,
        rows: meetingRows(b, ctz, settings),
        button: b.meet_link ? { href: b.meet_link, label: 'Open Google Meet' } : null,
        footer: `We will email you again ${settings.reminder_offsets.map(describeOffset).join(' and ')}. Can't make it? <a href="${esc(cancelUrl(b))}" style="color:#7d6000">Cancel this booking</a> and book a new time.`,
      }),
    };
    case 'client_reminder': {
      const offset = payload?.offset ?? 0;
      return {
        subject: offset === 0 ? `Starting now: ${b.title}` : `Reminder: ${b.title} ${describeOffset(offset).replace(' before', '')} from now`,
        ...layout({
          heading: offset === 0 ? 'Your meeting is starting' : `Your meeting starts ${describeOffset(offset).replace(' before', ' from now')}`,
          intro: `Hi ${esc(b.client_name)}, this is a reminder of your call with ${esc(host)}.`,
          rows: meetingRows(b, ctz, settings),
          button: b.meet_link ? { href: b.meet_link, label: 'Join Google Meet' } : null,
          footer: `Can't make it? <a href="${esc(cancelUrl(b))}" style="color:#7d6000">Cancel this booking</a>.`,
        }),
      };
    }
    case 'host_new_booking': return {
      subject: `New booking: ${b.client_name}, ${T.formatForHuman(b.start_utc, settings.timezone)}`,
      ...layout({
        heading: b.source === 'admin' ? 'Meeting scheduled from the panel' : 'New booking from your link',
        intro: `${esc(b.client_name)} (<a href="mailto:${esc(b.client_email)}" style="color:#7d6000">${esc(b.client_email)}</a>) booked ${esc(b.title)}.`,
        rows: [...meetingRows(b, settings.timezone, settings), ...(b.notes ? [['Reason', esc(b.notes).replace(/\n/g, '<br>')]] : []), ['Client time zone', esc(ctz)]],
        button: { href: panelUrl(), label: 'Open bookings' },
      }),
    };
    case 'client_cancelled': return {
      subject: `Cancelled: ${b.title} on ${T.formatForHuman(b.start_utc, ctz)}`,
      ...layout({
        heading: 'Your meeting is cancelled',
        intro: b.cancelled_by === 'admin'
          ? `Hi ${esc(b.client_name)}, ${esc(host)} cancelled this meeting. You can book a new time below.`
          : `Hi ${esc(b.client_name)}, your cancellation is confirmed.`,
        rows: meetingRows({ ...b, meet_link: null }, ctz, settings).slice(0, 3),
        button: { href: links.bookingUrl(b), label: 'Book a new time' },
      }),
    };
    case 'host_cancelled': return {
      subject: `Cancelled by client: ${b.client_name}, ${T.formatForHuman(b.start_utc, settings.timezone)}`,
      ...layout({
        heading: 'A client cancelled',
        intro: `${esc(b.client_name)} (${esc(b.client_email)}) cancelled ${esc(b.title)}. The time is open again.`,
        rows: meetingRows({ ...b, meet_link: null }, settings.timezone, settings).slice(0, 3),
      }),
    };
    case 'client_rescheduled': return {
      subject: `New time: ${b.title} on ${T.formatForHuman(b.start_utc, ctz)}`,
      ...layout({
        heading: 'Your meeting has a new time',
        intro: `Hi ${esc(b.client_name)}, ${esc(host)} moved your Google Meet call. The new time is below; the Meet link is the same.`,
        rows: [...meetingRows(b, ctz, settings), ...(payload?.from ? [['Was', `${esc(T.formatForHuman(payload.from, ctz))} (${esc(ctz)})`]] : [])],
        button: b.meet_link ? { href: b.meet_link, label: 'Open Google Meet' } : null,
        footer: `The new time doesn't suit you? <a href="${esc(cancelUrl(b))}" style="color:#7d6000">Cancel this booking</a> and book another time.`,
      }),
    };
    case 'invite_link': return {
      subject: payload.subject || `Book a time with ${host}`,
      ...layout({
        heading: `Choose a time for your ${payload.title.toLowerCase()}`,
        intro: `${payload.name ? `Hi ${esc(payload.name)}, ` : ''}${payload.message ? esc(payload.message).replace(/\n/g, '<br>') : `please pick a time that suits you. The call is ${payload.duration} minutes on Google Meet.`}`,
        button: { href: payload.url, label: 'See available times' },
        footer: `You will get a confirmation with the Google Meet link as soon as you book.`,
      }),
    };
    default: throw new Error(`Unknown email kind ${kind}`);
  }
}

function loadBooking(db, id) {
  return db.prepare(`SELECT b.*, t.title, t.slug, t.link_key FROM bookings b JOIN meeting_types t ON t.id = b.meeting_type_id WHERE b.id = ?`).get(id);
}

// userId: whose Gmail sends it (a booking's emails are always its user's).
function enqueue(db, { userId = null, bookingId = null, kind, to, sendAt = Date.now(), payload = null }) {
  const owner = bookingId ? db.prepare('SELECT user_id FROM bookings WHERE id = ?').get(bookingId)?.user_id : userId;
  const r = db.prepare(`INSERT INTO notifications (user_id, booking_id, kind, to_email, send_at, payload) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(owner ?? null, bookingId, kind, to, sendAt, payload ? JSON.stringify(payload) : null);
  return Number(r.lastInsertRowid);
}

// Queue every email a new booking needs: confirmation, host alert, and one reminder per offset.
function enqueueForNewBooking(db, booking, settings, now = Date.now()) {
  enqueue(db, { bookingId: booking.id, kind: 'client_confirmation', to: booking.client_email, sendAt: now });
  if (settings.notify_email) enqueue(db, { bookingId: booking.id, kind: 'host_new_booking', to: settings.notify_email, sendAt: now });
  for (const offset of settings.reminder_offsets) {
    const at = booking.start_utc - offset * MIN;
    if (at > now + MIN) enqueue(db, { bookingId: booking.id, kind: 'client_reminder', to: booking.client_email, sendAt: at, payload: { offset } });
  }
}

// The meeting moved: reminders for the old time are dropped, the client hears about the new time, and
// reminders are queued again for it. A confirmation still waiting renders the new time by itself.
function enqueueForReschedule(db, booking, settings, fromUtc, now = Date.now()) {
  db.prepare(`UPDATE notifications SET status = 'skipped', last_error = 'Meeting moved to another time'
              WHERE booking_id = ? AND kind = 'client_reminder' AND status = 'pending'`).run(booking.id);
  enqueue(db, { bookingId: booking.id, kind: 'client_rescheduled', to: booking.client_email, sendAt: now, payload: { from: fromUtc } });
  for (const offset of settings.reminder_offsets) {
    const at = booking.start_utc - offset * MIN;
    if (at > now + MIN) enqueue(db, { bookingId: booking.id, kind: 'client_reminder', to: booking.client_email, sendAt: at, payload: { offset } });
  }
}

function enqueueForCancellation(db, booking, settings, by) {
  db.prepare(`UPDATE notifications SET status = 'skipped', last_error = 'Booking cancelled'
              WHERE booking_id = ? AND status = 'pending'`).run(booking.id);
  enqueue(db, { bookingId: booking.id, kind: 'client_cancelled', to: booking.client_email });
  if (by === 'client' && settings.notify_email) enqueue(db, { bookingId: booking.id, kind: 'host_cancelled', to: settings.notify_email });
}

// Meet links Google was still creating when the booking was made. Reminders render at send time,
// so a pending reminder carries the link; with none left, the confirmation is sent again with it.
async function refreshMeetLinks(db, now) {
  const rows = db.prepare(`SELECT id, user_id, calendar_event_id, client_email FROM bookings
                           WHERE status = 'confirmed' AND meet_link IS NULL AND calendar_event_id IS NOT NULL AND end_utc > ? LIMIT 10`).all(now);
  for (const b of rows) {
    let link;
    try { link = await google.fetchMeetLink(b.user_id, b.calendar_event_id); }
    catch (e) { console.error(`[google] Meet link fetch for booking ${b.id} failed: ${e.message}`); continue; }
    if (!link || db.prepare('UPDATE bookings SET meet_link = ? WHERE id = ? AND meet_link IS NULL').run(link, b.id).changes !== 1) continue;
    const reminder = db.prepare(`SELECT 1 FROM notifications WHERE booking_id = ? AND kind = 'client_reminder' AND status = 'pending'`).get(b.id);
    if (!reminder) enqueue(db, { bookingId: b.id, kind: 'client_confirmation', to: b.client_email, sendAt: now });
  }
}

// One pass at a time. A caller arriving mid-pass waits for it, then runs its own pass, so an email
// queued just before the call is always attempted (send-link reports its real result).
let current = null;
async function processDue(db, now) {
  while (current) await current.catch(() => {});
  current = runDue(db, now ?? Date.now());
  try { return await current; } finally { current = null; }
}

async function runDue(db, now) {
  let sent = 0;
  await refreshMeetLinks(db, now);
  const settingsOf = new Map();
  const settingsFor = userId => { if (!settingsOf.has(userId)) settingsOf.set(userId, getSettings(db, userId)); return settingsOf.get(userId); };
  const due = db.prepare(`SELECT * FROM notifications WHERE status = 'pending' AND send_at <= ? ORDER BY send_at LIMIT 25`).all(now);
  for (const n of due) {
    const mark = (status, extra = {}) => db.prepare(
      `UPDATE notifications SET status = ?, attempts = ?, last_error = ?, sent_at = ?, subject = COALESCE(?, subject), simulated = ?, send_at = ? WHERE id = ?`)
      .run(status, extra.attempts ?? n.attempts, extra.error ?? null, extra.sentAt ?? null, extra.subject ?? null, extra.simulated ? 1 : 0, extra.sendAt ?? n.send_at, n.id);
    const payload = n.payload ? JSON.parse(n.payload) : null;
    const b = n.booking_id ? loadBooking(db, n.booking_id) : null;
    if (n.kind === 'client_reminder') {
      if (!b || b.status !== 'confirmed') { mark('skipped', { error: 'Booking no longer confirmed' }); continue; }
      if (now > b.start_utc + 15 * MIN) { mark('skipped', { error: 'Too late to send; the meeting already started' }); continue; }
    }
    let msg;
    try { msg = render(n.kind, b, settingsFor(n.user_id), payload); }
    catch (e) { mark('failed', { error: e.message }); continue; }
    try {
      const r = await google.sendEmail(n.user_id, { to: n.to_email, subject: msg.subject, text: msg.text, html: msg.html });
      mark('sent', { sentAt: Date.now(), subject: msg.subject, simulated: r.simulated, attempts: n.attempts + 1 });
      sent++;
    } catch (e) {
      const attempts = n.attempts + 1;
      if (attempts >= 5) mark('failed', { attempts, error: e.message, subject: msg.subject });
      else mark('pending', { attempts, error: e.message, subject: msg.subject, sendAt: Date.now() + 2 ** attempts * MIN });
      console.error(`[email] ${n.kind} to ${n.to_email} failed (attempt ${attempts}): ${e.message}`);
    }
  }
  return sent;
}

function startWorker(db) {
  const tick = () => processDue(db).catch(e => console.error('[email] worker error', e));
  const handle = setInterval(tick, config.reminderPollMs);
  handle.unref();
  tick();
  return handle;
}

module.exports = { render, enqueue, enqueueForNewBooking, enqueueForReschedule, enqueueForCancellation, processDue, startWorker, loadBooking, describeOffset };
