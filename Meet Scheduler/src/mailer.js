'use strict';
const config = require('./config');
const links = require('./links');
const google = require('./google');
const ics = require('./ics');
const T = require('./time');
const { getSettings } = require('./db');

const MIN = 60000;
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function describeOffset(min) {
  if (min === 0) return 'at the start time';
  if (min % 1440 === 0) return `${min / 1440} day${min === 1440 ? '' : 's'} before`;
  if (min % 60 === 0) return `${min / 60} hour${min === 60 ? '' : 's'} before`;
  return `${min} minutes before`;
}

// ---------- Wording ----------
// Every sentence the emails use, in one place. x is the email's context (see context() below). Values
// are plain text; layout() escapes them for the HTML part. An intro may mix text and links (a()).
const COPY = {
  greeting: name => (name ? `Hi ${name},` : 'Hi there,'),
  label: {
    meeting: 'Meeting', when: 'When', hostTime: "Host's time", clientTime: "Client's time", length: 'Length', meet: 'Google Meet', where: 'Where',
    was: 'Was', yourNotes: 'Your notes', agenda: 'Agenda', notes: 'Notes', client: 'Client', clientEmail: 'Client email', clientTz: 'Client time zone',
  },
  minutes: n => `${n} minutes`,
  meetPending: 'The link will be sent before the meeting.',
  directions: 'Get directions',
  // An in-person meeting without an address yet: the host sends it.
  addressToFollow: 'In person. The address will be emailed to you before the meeting.',
  addressForHost: 'In person. No address yet: send it to the client.',
  copyLink: 'Or copy this link: ',
  calendar: {
    title: 'Add to calendar', google: 'Add to Google Calendar', outlook: 'Add to Outlook',
    attached: 'The attached invite.ics adds it to any other calendar app.',
  },
  hostTitle: 'Your host',
  reminders: offsets => `We will email you again ${offsets.map(describeOffset).join(' and ')}.`,
  manage: (reschedule, cancel) => ['Need a different time? ', a(reschedule, 'Reschedule'), ' or ', a(cancel, 'cancel this booking'), '.'],
  support: email => ['Questions? Write to ', a(`mailto:${email}`, email), '.'],
  calendarEntry: x => `${x.title} with ${x.host}`,

  client_confirmation: {
    subject: x => `Confirmed: ${x.title} with ${x.company} – ${x.subjectWhen}`,
    preheader: x => `${x.title} · ${x.preWhen}`,
    heading: () => 'Your meeting is booked',
    intro: x => `${x.greeting} your ${x.call} with ${x.host} is confirmed.`,
    button: 'Open Google Meet',
  },
  client_reminder: {
    subject: x => (x.offset === 0 ? `Starting now: ${x.title}` : `Reminder: ${x.title} ${x.fromNow}`),
    preheader: x => `${x.title} · ${x.preWhen}`,
    heading: x => (x.offset === 0 ? 'Your meeting is starting' : `Your meeting starts ${x.fromNow}`),
    intro: x => `${x.greeting} this is a reminder of your ${x.call} with ${x.host}.`,
    button: 'Join Google Meet',
  },
  client_rescheduled: {
    subject: x => `New time: ${x.title} with ${x.company} – ${x.subjectWhen}`,
    preheader: x => `New time · ${x.title} · ${x.preWhen}`,
    heading: () => 'Your meeting has a new time',
    intro: x => (x.by === 'client'
      ? `${x.greeting} your ${x.call} with ${x.host} is moved to the new time below. ${x.same}`
      : `${x.greeting} ${x.host} moved your ${x.call}. The new time is below; ${x.same.charAt(0).toLowerCase()}${x.same.slice(1)}`),
    button: 'Open Google Meet',
  },
  client_cancelled: {
    subject: x => `Cancelled: ${x.title} with ${x.company} – ${x.subjectWhen}`,
    preheader: x => `${x.title} on ${x.preWhen} is cancelled`,
    heading: () => 'Your meeting is cancelled',
    intro: x => (x.by === 'admin'
      ? `${x.greeting} ${x.host} cancelled this meeting. You can book a new time below.`
      : `${x.greeting} your cancellation is confirmed.`),
    button: 'Book a new time',
  },
  host_new_booking: {
    subject: x => `New booking: ${x.client}, ${x.subjectWhen}`,
    preheader: x => `${x.client} · ${x.title} · ${x.preWhen}`,
    heading: x => (x.source === 'admin' ? 'Meeting scheduled from the panel' : 'New booking from your link'),
    intro: x => [...who(x), ` booked ${x.title}.`, x.clientEmail ? '' : ' No client email was given, so the client gets no emails.'],
    button: 'Open bookings',
  },
  host_cancelled: {
    subject: x => `Cancelled by client: ${x.client}, ${x.subjectWhen}`,
    preheader: x => `${x.client} cancelled ${x.title} · ${x.preWhen}`,
    heading: () => 'A client cancelled',
    intro: x => [...who(x), ` cancelled ${x.title}. The time is open again.`],
  },
  host_rescheduled: {
    subject: x => `Moved by client: ${x.client}, ${x.subjectWhen}`,
    preheader: x => `${x.client} moved ${x.title} to ${x.preWhen}`,
    heading: () => 'A client moved a meeting',
    intro: x => [...who(x), ` moved ${x.title} to a new time. ${x.same}`],
    button: 'Open bookings',
  },
  invite_link: {
    subject: x => x.payload.subject || `Book a time with ${x.hostName}`,
    preheader: x => `Pick a time for your ${x.payload.title.toLowerCase()}`,
    heading: x => `Choose a time for your ${x.payload.title.toLowerCase()}`,
    intro: x => `${x.payload.name ? `Hi ${x.payload.name}, ` : ''}${x.payload.message || `please pick a time that suits you. ${inviteWhere(x.payload)}`}`,
    button: 'See available times',
    footer: p => (p.format === 'in_person' ? 'You will get a confirmation with the time and the address as soon as you book.'
      : p.format === 'choice' ? 'You will get a confirmation with the details as soon as you book.'
      : 'You will get a confirmation with the Google Meet link as soon as you book.'),
  },
};
// Where an emailed booking link's meeting happens (payload.format is the link's; older rows are Meet). A
// link without an address meets at the client's, which they give when they book (src/bookings.js).
function inviteWhere(p) {
  if (p.format === 'in_person') return p.address ? `The meeting is ${p.duration} minutes, in person at ${p.address}.` : `The meeting is ${p.duration} minutes, in person at your address, which you add when you book.`;
  if (p.format === 'choice') return `The meeting is ${p.duration} minutes, on Google Meet or in person, as you prefer.`;
  return `The call is ${p.duration} minutes on Google Meet.`;
}
// An in-person meeting's place on Google Maps, for the Where row, Get directions and the Calendar event:
// the client's map pin ("lat,lng") when there is one, as it is exact, else a search for the address.
const mapsUrl = (address, geo = '') => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(geo || address)}`;

// ---------- Layout ----------
// Email colours: a copy of public/css/tokens.css (light, then dark), kept in step by hand. This is the
// one place with inline styles and hex colours, because email clients need them.
const C = { bg: '#f6f5f1', card: '#ffffff', sunk: '#f3f2ee', ink: '#141414', muted: '#4a4945', line: '#e6e4dd', btn: '#161616', btnInk: '#e5c04a', btnLine: '#a7820f', link: '#7d6000' };
const D = { bg: '#0f0f0e', card: '#1b1a18', sunk: '#23221f', ink: '#f2f0ea', muted: '#c4c1b7', line: '#2f2e2a', link: '#e8c75a' };
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const DARK_CSS = `.bg{background:${D.bg}!important}.card{background:${D.card}!important;border-color:${D.line}!important}.soft{background:${D.sunk}!important}`
  + `.ink{color:${D.ink}!important}.muted{color:${D.muted}!important}.lnk{color:${D.link}!important}.rule{border-color:${D.line}!important}`;

// A link inside text: html <a>, text "label (href)" (just the address when the label is the address).
// Line breaks in text (a host's message) are kept: escaped first, then <br>.
const a = (href, label = href) => ({ href, label });
// "Asha Rao (asha@example.com)", or just the name for a meeting scheduled without the client's email.
const who = x => (x.clientEmail ? [`${x.client} (`, a(`mailto:${x.clientEmail}`, x.clientEmail), ')'] : [x.client]);
function inline(parts) {
  const list = [].concat(parts).filter(p => p !== null && p !== undefined && p !== '');
  return {
    html: list.map(p => (typeof p === 'string' ? esc(p).replace(/\r?\n/g, '<br>')
      : `<a href="${esc(p.href)}" class="lnk" style="color:${C.link};text-decoration:underline">${esc(p.label)}</a>`)).join(''),
    text: list.map(p => (typeof p === 'string' ? p : p.label === p.href || p.href === `mailto:${p.label}` ? p.label : `${p.label} (${p.href})`)).join(''),
  };
}
// A row's value: text, a link, or { multiline } (notes: escaped first, then line breaks become <br>).
function cell(v) {
  if (v && typeof v === 'object' && 'multiline' in v) {
    const lines = String(v.multiline).split(/\r?\n/);
    return { html: lines.map(esc).join('<br>'), text: `\n${lines.map(l => `  ${l}`).join('\n')}` };
  }
  const r = inline(v);
  return { html: r.html, text: ` ${r.text}` };
}
const p = (cls, style, html) => `<p class="${cls}" style="margin:0;${style}">${html}</p>`;

/**
 * One email, as { html, text } with the same content. rows: [label, value]; button: { href, label };
 * copyUrl: shown under the button as a plain link; calendar: { google, outlook, attached }; host:
 * hostIdentity(); footer: lines of inline parts.
 */
function layout({ subject, preheader, heading, intro, rows = [], button, copyUrl, calendar, host, footer = [] }) {
  const introR = inline(intro);
  const cells = rows.map(([k, v]) => [k, cell(v)]);
  const footerR = footer.map(inline);
  const logo = config.emailLogoUrl || `${links.clientBase()}/img/logo.png`;

  const rowHtml = cells.map(([k, v]) => `<tr class="stack">
    <td class="muted lbl" valign="top" style="padding:8px 16px 8px 0;width:128px;color:${C.muted};font-size:14px;line-height:1.5">${esc(k)}</td>
    <td class="ink val" valign="top" style="padding:8px 0;color:${C.ink};font-size:15px;line-height:1.5;word-break:break-word">${v.html}</td></tr>`).join('');
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">
<title>${esc(subject)}</title>
<style>
body{margin:0;padding:0;-webkit-text-size-adjust:100%}
@media (max-width:620px){.pad{padding-left:20px!important;padding-right:20px!important}.stack td{display:block!important;width:auto!important}.stack .lbl{padding:10px 0 0!important}.stack .val{padding:2px 0 8px!important}}
@media (prefers-color-scheme:dark){${DARK_CSS}}
[data-ogsc] .ink{color:${D.ink}!important}[data-ogsc] .muted{color:${D.muted}!important}[data-ogsc] .lnk{color:${D.link}!important}
</style></head>
<body class="bg" style="margin:0;padding:0;background:${C.bg}">
<div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;mso-hide:all;font-size:1px;line-height:1px;color:${C.bg}">${esc(preheader)}${'&#8203;&nbsp;'.repeat(60)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="bg" style="background:${C.bg}"><tr><td align="center" style="padding:32px 12px">
<!--[if mso]><table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="card" style="max-width:600px;background:${C.card};border:1px solid ${C.line};border-radius:16px;font-family:${FONT}">
<tr><td class="pad" style="padding:32px 32px 8px">
  <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td style="background:#ffffff;border-radius:10px;padding:6px">
    <img src="${esc(logo)}" width="46" height="40" alt="${esc(config.companyName)}" style="display:block;border:0;outline:none;width:46px;height:40px">
  </td></tr></table>
  <h1 class="ink" style="margin:20px 0 12px;font-size:24px;line-height:1.3;font-weight:600;color:${C.ink}">${esc(heading)}</h1>
  ${p('ink', `padding:0 0 20px;font-size:15px;line-height:1.6;color:${C.ink}`, introR.html)}
  ${cells.length ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="soft" style="background:${C.sunk};border-radius:12px"><tr><td style="padding:8px 20px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rowHtml}</table></td></tr></table>` : ''}
  ${button ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0 ${copyUrl ? 10 : 24}px"><tr>
    <td bgcolor="${C.btn}" style="background:${C.btn};border:1px solid ${C.btnLine};border-radius:10px">
    <a href="${esc(button.href)}" target="_blank" style="display:inline-block;padding:13px 26px;font-family:${FONT};font-size:15px;font-weight:600;line-height:1.2;color:${C.btnInk};text-decoration:none;border-radius:10px">${esc(button.label)}</a></td></tr></table>` : '<div style="height:24px;line-height:24px">&nbsp;</div>'}
  ${copyUrl ? p('muted', `padding:0 0 24px;font-size:13px;line-height:1.5;color:${C.muted}`, `${esc(COPY.copyLink)}<a href="${esc(copyUrl)}" class="lnk" style="color:${C.link};word-break:break-all">${esc(copyUrl)}</a>`) : ''}
  ${calendar ? `${p('ink', `padding:0 0 6px;font-size:14px;font-weight:600;color:${C.ink}`, esc(COPY.calendar.title))}
    ${p('ink', `padding:0 0 ${calendar.attached ? 6 : 24}px;font-size:14px;line-height:1.6;color:${C.ink}`, `<a href="${esc(calendar.google)}" target="_blank" class="lnk" style="color:${C.link}">${esc(COPY.calendar.google)}</a>&nbsp;&nbsp;·&nbsp;&nbsp;<a href="${esc(calendar.outlook)}" target="_blank" class="lnk" style="color:${C.link}">${esc(COPY.calendar.outlook)}</a>`)}
    ${calendar.attached ? p('muted', `padding:0 0 24px;font-size:13px;color:${C.muted}`, esc(COPY.calendar.attached)) : ''}` : ''}
  ${host ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td class="rule" style="border-top:1px solid ${C.line};padding:20px 0 24px">
    ${p('muted', `padding:0 0 4px;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:${C.muted}`, esc(COPY.hostTitle))}
    ${p('ink', `font-size:15px;font-weight:600;color:${C.ink}`, esc(host.name))}
    ${host.name !== host.company ? p('muted', `font-size:14px;color:${C.muted}`, esc(host.company)) : ''}
    ${host.email ? p('ink', 'padding:4px 0 0;font-size:14px', `<a href="mailto:${esc(host.email)}" class="lnk" style="color:${C.link}">${esc(host.email)}</a>`) : ''}
  </td></tr></table>` : ''}
</td></tr>
${footerR.length ? `<tr><td class="pad rule" style="padding:20px 32px 28px;border-top:1px solid ${C.line}">
  ${footerR.map(f => p('muted', `padding:0 0 6px;font-size:13px;line-height:1.55;color:${C.muted}`, f.html)).join('\n  ')}
</td></tr>` : ''}
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table>
</body></html>`;

  const text = [
    config.companyName, '', heading, '', introR.text, '',
    ...cells.map(([k, v]) => `${k}:${v.text}`),
    ...(button ? ['', `${button.label}: ${button.href}`] : []),
    ...(calendar ? ['', `${COPY.calendar.title}`, `${COPY.calendar.google}: ${calendar.google}`, `${COPY.calendar.outlook}: ${calendar.outlook}`, ...(calendar.attached ? [COPY.calendar.attached] : [])] : []),
    ...(host ? ['', COPY.hostTitle, host.name !== host.company ? `${host.name}, ${host.company}` : host.name, ...(host.email ? [host.email] : [])] : []),
    ...(footerR.length ? ['', '--', ...footerR.map(f => f.text)] : []),
  ].join('\n');
  return { html, text };
}

// ---------- Content ----------
// Who clients meet and where their replies go. name: the dashboard's "Your name", else its Google
// account's name, else HOST_NAME; a value that looks like an email address, or is just the company's
// name, is never taken as the person (so "Your name: 4XBO" still shows "Akash Yadav (4XBO)").
// email: the connected Gmail (which sends the emails), else the alert address; never a placeholder.
function hostIdentity(userId, settings) {
  const account = google.account(userId);
  const company = config.companyName;
  const name = [settings.host_name, account?.name, config.hostName].map(s => String(s ?? '').trim())
    .find(s => s && !s.includes('@') && s.toLowerCase() !== company.toLowerCase()) || company;
  const email = [account?.email, settings.notify_email].map(s => String(s ?? '').trim()).find(e => e.includes('@') && !e.endsWith('@portal.local')) || '';
  return { name, company, email, label: name.toLowerCase() === company.toLowerCase() ? company : `${name} (${company})` };
}

const notesOf = b => String(b?.notes ?? '').trim();
const minutesOf = b => Math.round((b.end_utc - b.start_utc) / MIN);

// Meeting, When (in tz), the other side's time when it is another zone, Length, and the Meet link (or,
// for an in-person meeting, Where: the address, linked to Google Maps, or that it is still to come).
function meetingRows(b, tz, other, { meet = true, host = false } = {}) {
  const L = COPY.label;
  const rows = [[L.meeting, b.title], [L.when, T.formatRange(b.start_utc, b.end_utc, tz)]];
  if (other && other.tz && other.tz !== tz) rows.push([other.label, T.formatRange(b.start_utc, b.end_utc, other.tz)]);
  rows.push([L.length, COPY.minutes(minutesOf(b))]);
  const where = b.location ? a(mapsUrl(b.location, b.location_geo), b.location) : host ? COPY.addressForHost : COPY.addressToFollow;
  if (meet) rows.push(b.format === 'in_person' ? [L.where, where] : [L.meet, b.meet_link ? a(b.meet_link) : COPY.meetPending]);
  return rows;
}
const notesRow = (b, label) => (notesOf(b) ? [[label, { multiline: notesOf(b) }]] : []);

// The calendar entry the Add-to-calendar links and invite.ics describe.
function calendarEntry(b, host) {
  const details = [
    b.format === 'in_person' ? `${COPY.label.where}: ${b.location ? `${b.location}${b.location_geo ? ` (${mapsUrl(b.location, b.location_geo)})` : ''}` : COPY.addressToFollow}` : b.meet_link && `Google Meet: ${b.meet_link}`,
    notesOf(b) && `${COPY.label.notes}: ${notesOf(b)}`,
    `${COPY.hostTitle}: ${host.label}${host.email ? ` <${host.email}>` : ''}`,
    `Reschedule: ${links.rescheduleUrl(b.cancel_token)}`,
    `Cancel: ${links.cancelUrl(b.cancel_token)}`,
  ].filter(Boolean).join('\n\n');
  return { title: COPY.calendarEntry({ title: b.title, host: host.label }), startUtc: b.start_utc, endUtc: b.end_utc, details, location: b.format === 'in_person' ? b.location : (b.meet_link || '') };
}
// invite.ics, only while Google is not sending its own invitation (src/ics.js says why).
function inviteFile(b, host, method) {
  if (config.google.sendInvites || !host.email || !b.client_email) return [];
  const e = calendarEntry(b, host);
  const changed = method === 'CANCEL' ? b.cancelled_at : b.rescheduled_at;
  return [{
    filename: 'invite.ics', contentType: `text/calendar; method=${method}; charset=UTF-8`,
    content: ics.buildIcs({
      method, uid: `booking-${b.id}@${new URL(links.clientBase()).hostname}`,
      sequence: changed && b.created_at ? Math.max(0, Math.floor((changed - b.created_at) / 1000)) : 0,
      now: Date.now(), startUtc: b.start_utc, endUtc: b.end_utc, title: e.title, description: e.details, location: e.location, url: b.meet_link || '',
      organizer: { name: host.label, email: host.email }, attendee: { name: b.client_name, email: b.client_email },
    }),
  }];
}
function calendarFor(b, host, attachments) {
  const e = calendarEntry(b, host);
  return { google: ics.googleCalendarUrl(e), outlook: ics.outlookUrl(e), attached: attachments.length > 0 };
}

// Links in client emails use the clients' own address (src/links.js), never the portal's. The host's
// "Open bookings" goes to the portal page that holds the panel.
const panelUrl = () => `${new URL(config.publicBaseUrl).origin}${config.crm.returnPath}`;
const companyFooter = () => [
  [config.companyName],
  ...(config.supportEmail ? [COPY.support(config.supportEmail)] : []),
];

function context(kind, b, settings, payload, host) {
  const forHost = kind.startsWith('host_');
  const tz = forHost ? settings.timezone : (b?.client_timezone || settings.timezone);
  const offset = payload?.offset ?? 0;
  return {
    payload, offset, tz, by: kind === 'client_cancelled' ? b?.cancelled_by : payload?.by,
    title: b?.title, source: b?.source, company: config.companyName, host: host.label, hostName: host.name,
    call: b?.format === 'in_person' ? 'in-person meeting' : 'Google Meet call',
    same: b?.format === 'in_person' ? 'The place is the same.' : 'The Meet link is the same.',
    client: b?.client_name, clientEmail: b?.client_email, greeting: COPY.greeting(String(b?.client_name ?? '').trim()),
    fromNow: describeOffset(offset).replace(' before', ' from now'),
    subjectWhen: b ? `${T.shortDate(b.start_utc, tz, ', ')}, ${T.clockStr(b.start_utc, tz)} ${T.tzAbbr(b.start_utc, tz)}` : '',
    preWhen: b ? `${T.shortDate(b.start_utc, tz)}, ${T.timeRange(b.start_utc, b.end_utc, tz, '–')} ${T.tzAbbr(b.start_utc, tz)}` : '',
  };
}

/**
 * settings: those of the user the email belongs to. userId: that user (a booking's own, or the
 * notification row's for invite_link). Returns { subject, html, text, replyTo, attachments }.
 */
function render(kind, b, settings, payload, userId = b?.user_id ?? null) {
  const words = COPY[kind];
  if (!words?.subject) throw new Error(`Unknown email kind ${kind}`);
  const host = hostIdentity(userId, settings);
  const x = context(kind, b, settings, payload, host);
  const L = COPY.label;
  const ownNotes = b?.source === 'admin' ? L.agenda : L.yourNotes;
  const manage = b ? COPY.manage(links.rescheduleUrl(b.cancel_token), links.cancelUrl(b.cancel_token)) : null;
  const meetButton = b?.format === 'in_person' ? (b.location ? { href: mapsUrl(b.location, b.location_geo), label: COPY.directions } : null)
    : b?.meet_link ? { href: b.meet_link, label: words.button } : null;
  const clientSide = { tz: settings.timezone, label: L.hostTime };
  const hostSide = { tz: b?.client_timezone, label: L.clientTime };
  const forClient = { replyTo: host.email || undefined, host };
  const forHost = { replyTo: b?.client_email || undefined };
  let parts;
  switch (kind) {
    case 'client_confirmation': case 'client_rescheduled': {
      const attachments = inviteFile(b, host, 'REQUEST');
      const was = kind === 'client_rescheduled' && payload?.from ? [[L.was, T.formatRange(payload.from, payload.from + (b.end_utc - b.start_utc), x.tz)]] : [];
      parts = {
        ...forClient, attachments,
        rows: [...meetingRows(b, x.tz, clientSide), ...was, ...notesRow(b, ownNotes)],
        button: meetButton, copyUrl: b.meet_link,
        calendar: calendarFor(b, host, attachments),
        footer: [...(settings.reminder_offsets?.length ? [[COPY.reminders(settings.reminder_offsets)]] : []), manage, ...companyFooter()],
      };
      break;
    }
    case 'client_reminder':
      parts = { ...forClient, rows: [...meetingRows(b, x.tz, clientSide), ...notesRow(b, ownNotes)], button: meetButton, copyUrl: b.meet_link, footer: [manage, ...companyFooter()] };
      break;
    case 'client_cancelled':
      parts = {
        ...forClient, attachments: inviteFile(b, host, 'CANCEL'),
        rows: [...meetingRows(b, x.tz, clientSide, { meet: false }), ...notesRow(b, ownNotes)],
        button: { href: links.bookingUrl(b), label: words.button }, footer: companyFooter(),
      };
      break;
    case 'host_new_booking': case 'host_rescheduled': case 'host_cancelled': {
      const was = kind === 'host_rescheduled' && payload?.from ? [[L.was, T.formatRange(payload.from, payload.from + (b.end_utc - b.start_utc), x.tz)]] : [];
      parts = {
        ...forHost,
        rows: [...meetingRows(b, x.tz, hostSide, { meet: kind !== 'host_cancelled', host: true }), ...was,
          [L.client, b.client_name], ...(b.client_email ? [[L.clientEmail, a(`mailto:${b.client_email}`, b.client_email)]] : []),
          [L.clientTz, b.client_timezone], ...notesRow(b, L.notes)],
        button: words.button ? { href: panelUrl(), label: words.button } : null,
      };
      break;
    }
    case 'invite_link':
      parts = { ...forClient, button: { href: payload.url, label: words.button }, footer: [[words.footer(payload)], ...companyFooter()] };
      break;
  }
  const subject = words.subject(x);
  const { replyTo, attachments = [], ...shape } = parts;
  return { subject, ...layout({ subject, preheader: words.preheader(x), heading: words.heading(x), intro: words.intro(x), ...shape }), replyTo, attachments };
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

// Queue every email a new booking needs: confirmation, host alert, and one reminder per offset. A meeting
// scheduled from the panel without the client's email gets only the host alert.
function enqueueForNewBooking(db, booking, settings, now = Date.now()) {
  if (booking.client_email) enqueue(db, { bookingId: booking.id, kind: 'client_confirmation', to: booking.client_email, sendAt: now });
  if (settings.notify_email) enqueue(db, { bookingId: booking.id, kind: 'host_new_booking', to: settings.notify_email, sendAt: now });
  if (!booking.client_email) return;
  for (const offset of settings.reminder_offsets) {
    const at = booking.start_utc - offset * MIN;
    if (at > now + MIN) enqueue(db, { bookingId: booking.id, kind: 'client_reminder', to: booking.client_email, sendAt: at, payload: { offset } });
  }
}

// The meeting moved: reminders for the old time are dropped, the client hears about the new time, and
// reminders are queued again for it. A confirmation still waiting renders the new time by itself.
// by 'client' (the reschedule link): the host gets an alert too, as for a new booking.
function enqueueForReschedule(db, booking, settings, fromUtc, now = Date.now(), by = 'admin') {
  db.prepare(`UPDATE notifications SET status = 'skipped', last_error = 'Meeting moved to another time'
              WHERE booking_id = ? AND kind = 'client_reminder' AND status = 'pending'`).run(booking.id);
  if (booking.client_email) enqueue(db, { bookingId: booking.id, kind: 'client_rescheduled', to: booking.client_email, sendAt: now, payload: { from: fromUtc, by } });
  if (by === 'client' && settings.notify_email) enqueue(db, { bookingId: booking.id, kind: 'host_rescheduled', to: settings.notify_email, sendAt: now, payload: { from: fromUtc } });
  if (!booking.client_email) return;
  for (const offset of settings.reminder_offsets) {
    const at = booking.start_utc - offset * MIN;
    if (at > now + MIN) enqueue(db, { bookingId: booking.id, kind: 'client_reminder', to: booking.client_email, sendAt: at, payload: { offset } });
  }
}

function enqueueForCancellation(db, booking, settings, by) {
  db.prepare(`UPDATE notifications SET status = 'skipped', last_error = 'Booking cancelled'
              WHERE booking_id = ? AND status = 'pending'`).run(booking.id);
  if (booking.client_email) enqueue(db, { bookingId: booking.id, kind: 'client_cancelled', to: booking.client_email });
  if (by === 'client' && settings.notify_email) enqueue(db, { bookingId: booking.id, kind: 'host_cancelled', to: settings.notify_email });
}

// Meet links Google was still creating when the booking was made. Reminders render at send time,
// so a pending reminder carries the link; with none left, the confirmation is sent again with it.
// In-person meetings have no Meet link to wait for.
async function refreshMeetLinks(db, now) {
  const rows = db.prepare(`SELECT id, user_id, calendar_event_id, client_email FROM bookings
                           WHERE status = 'confirmed' AND format = 'meet' AND meet_link IS NULL AND calendar_event_id IS NOT NULL AND end_utc > ? LIMIT 10`).all(now);
  for (const b of rows) {
    let link;
    try { link = await google.fetchMeetLink(b.user_id, b.calendar_event_id); }
    catch (e) { console.error(`[google] Meet link fetch for booking ${b.id} failed: ${e.message}`); continue; }
    if (!link || db.prepare('UPDATE bookings SET meet_link = ? WHERE id = ? AND meet_link IS NULL').run(link, b.id).changes !== 1) continue;
    const reminder = db.prepare(`SELECT 1 FROM notifications WHERE booking_id = ? AND kind = 'client_reminder' AND status = 'pending'`).get(b.id);
    if (!reminder && b.client_email) enqueue(db, { bookingId: b.id, kind: 'client_confirmation', to: b.client_email, sendAt: now });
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
    try { msg = render(n.kind, b, settingsFor(n.user_id), payload, n.user_id); }
    catch (e) { mark('failed', { error: e.message }); continue; }
    try {
      const r = await google.sendEmail(n.user_id, { to: n.to_email, subject: msg.subject, text: msg.text, html: msg.html, replyTo: msg.replyTo, attachments: msg.attachments });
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

module.exports = { render, hostIdentity, COPY, enqueue, enqueueForNewBooking, enqueueForReschedule, enqueueForCancellation, processDue, startWorker, loadBooking, describeOffset, mapsUrl };
