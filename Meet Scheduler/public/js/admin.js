'use strict';
(() => {
  const { esc } = MS;
  const app = document.getElementById('app');
  // Every admin request goes through here: one that takes longer than 150 ms shows the thin progress
  // bar under the top edge (body.is-loading, .top-progress in admin.css). Fast requests show nothing.
  let inflight = 0, progressTimer;
  async function api(...args) {
    if (inflight++ === 0) progressTimer = setTimeout(() => document.body.classList.add('is-loading'), 150);
    try { return await MS.api(...args); }
    finally { if (--inflight === 0) { clearTimeout(progressTimer); document.body.classList.remove('is-loading'); } }
  }
  const DAYS = [[1, 'Monday'], [2, 'Tuesday'], [3, 'Wednesday'], [4, 'Thursday'], [5, 'Friday'], [6, 'Saturday'], [0, 'Sunday']];
  // The founder works from one page: the Dashboard holds booking links, manual scheduling and
  // availability. Bookings keeps the full history. The single-purpose views still open by address
  // (/admin#schedule, #availability, #links, #activity, #emails). Settings sits at the bottom of the menu.
  const SECTIONS = [['home', 'Dashboard'], ['bookings', 'Bookings']];
  const MENU_BOTTOM = [['settings', 'Settings']];
  // Inline SVG icons drawn for this app (24 px grid, 1.8 px stroke). No icon library: the CSP and docs/DESIGN.md.
  const svg = (body, extra = '') => `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"${extra}>${body}</svg>`;
  const ICON = {
    home: svg('<rect x="3.5" y="3.5" width="7" height="7" rx="2"/><rect x="13.5" y="3.5" width="7" height="7" rx="2"/><rect x="3.5" y="13.5" width="7" height="7" rx="2"/><rect x="13.5" y="13.5" width="7" height="7" rx="2"/>'),
    bookings: svg('<rect x="3.5" y="5" width="17" height="15.5" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4M7.5 14h3M7.5 17h6"/>'),
    settings: svg('<path d="M4 7h9M17 7h3M4 12h3M11 12h9M4 17h11M19 17h1"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="17" r="2"/>'),
    clock: svg('<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>'),
    copy: svg('<rect x="8.5" y="8.5" width="11" height="11" rx="2.5"/><path d="M15.5 8.5V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7.5a2 2 0 0 0 2 2h2.5"/>'),
    open: svg('<path d="M13.5 4.5h6v6M19.5 4.5 11 13M17 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h4"/>'),
    mail: svg('<rect x="3.5" y="5.5" width="17" height="13" rx="2.5"/><path d="m4.5 7.5 7.5 5.5 7.5-5.5"/>'),
    edit: svg('<path d="M14.5 5.5l4 4M4.5 19.5l1-4.5L15.8 4.7a1.4 1.4 0 0 1 2 0l1.5 1.5a1.4 1.4 0 0 1 0 2L9 18.5z"/>'),
    trash: svg('<path d="M4.5 7h15M10 11v6M14 11v6M6.5 7l1 12a1.5 1.5 0 0 0 1.5 1.5h6a1.5 1.5 0 0 0 1.5-1.5l1-12M9.5 7V4.5h5V7"/>'),
  };
  const navLink = ([id, label], cls = '') => `<a${cls ? ` class="${cls}"` : ''} href="#${id}" data-sec="${id}">${ICON[id]}<span>${label}</span></a>`;
  let overview = null;
  const hostTz = () => overview.settings.timezone;

  // ---------- Small UI helpers ----------
  // The snackbar slides up, stays 3.5 s (or ms), then slides away (.toast.leaving in admin.css). An error
  // one is red-edged, stays longer and is announced at once (toastError takes any caught error).
  let toastTimer, toastHide;
  function toast(msg, ms = 3500, error = false) {
    const t = document.getElementById('toast');
    clearTimeout(toastTimer); clearTimeout(toastHide);
    t.classList.remove('leaving'); t.classList.toggle('is-error', error);
    t.setAttribute('role', error ? 'alert' : 'status'); t.setAttribute('aria-live', error ? 'assertive' : 'polite');
    t.textContent = msg; t.hidden = false;
    toastTimer = setTimeout(() => { t.classList.add('leaving'); toastHide = setTimeout(() => { t.hidden = true; t.classList.remove('leaving'); }, 160); }, ms);
  }
  const toastError = e => toast(MS.errorMessage(e), 6000, true);

  // danger: a red "yes" for destructive actions (cancelling a meeting); a plain filled button otherwise.
  function confirmDialog({ title, body, yes, no = 'Keep it', danger = true }) {
    const d = document.getElementById('confirm');
    document.getElementById('confirm-title').textContent = title;
    document.getElementById('confirm-body').textContent = body;
    document.getElementById('confirm-no').textContent = no;
    const y = document.getElementById('confirm-yes'); y.textContent = yes;
    y.className = danger ? 'btn btn-danger' : 'btn';
    return new Promise(resolve => {
      const done = v => { d.close(); y.onclick = null; document.getElementById('confirm-no').onclick = null; resolve(v); };
      y.onclick = () => done(true);
      document.getElementById('confirm-no').onclick = () => done(false);
      d.oncancel = () => resolve(false);
      d.showModal();
      document.getElementById('confirm-no').focus();
    });
  }

  // aria-busy also draws the small spinner before the text (.btn[aria-busy=true] in site.css).
  function busy(btn, text) {
    const old = btn.textContent; btn.disabled = true; btn.textContent = text; btn.setAttribute('aria-busy', 'true');
    return () => { btn.disabled = false; btn.textContent = old; btn.removeAttribute('aria-busy'); };
  }

  // Loading skeletons shaped like the section being opened. They stay invisible for a moment and then
  // fade in (.sk-page in admin.css), so a fast load never flashes grey blocks.
  function skeleton(sec) {
    const rep = (html, n) => html.repeat(n);
    const glanceSk = '<div class="sk-glance-row"><div class="sk sk-glance"></div><div class="sk sk-stat"></div><div class="sk sk-stat"></div></div>';
    const body = {
      home: `${glanceSk}<div class="sk sk-sub"></div>${rep('<div class="sk sk-link"></div>', 2)}`,
      bookings: `${glanceSk}<div class="sk-tabs">${rep('<div class="sk sk-tab"></div>', 4)}</div>${rep('<div class="sk sk-row"></div>', 5)}`,
      activity: rep('<div class="sk sk-row"></div>', 6),
      emails: rep('<div class="sk sk-row"></div>', 6),
      settings: rep('<div class="sk sk-label"></div><div class="sk sk-field"></div>', 4),
    }[sec] || rep('<div class="sk sk-card"></div>', 3);
    return `<div class="sk-page" aria-hidden="true"><div class="sk sk-title"></div>${body}</div><p class="sr-only" role="status">Loading</p>`;
  }

  // Hours rows use the time pickers (public/js/pickers.js); readRanges reads their hidden inputs.
  function rangeRow(start = '10:00', end = '18:00') {
    return `<div class="range">
      ${Pickers.timeField({ k: 'start', value: start, label: 'From' })}
      <span class="to">to</span>
      ${Pickers.timeField({ k: 'end', value: end, label: 'Until' })}
      <button type="button" class="btn btn-quiet btn-small" data-act="rm-range">Remove</button></div>`;
  }
  const readRanges = el => [...el.querySelectorAll('.range')].map(r => ({ start: r.querySelector('[data-k=start]').value, end: r.querySelector('[data-k=end]').value }));

  function fmtHost(iso, opts) { return MS.fmtTime(iso, hostTz(), opts); }
  const dateKeyHost = iso => new Intl.DateTimeFormat('en-CA', { timeZone: hostTz(), year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));

  // ---------- Message for WhatsApp ----------
  // A ready-to-paste message for a meeting, shown after it is made so the host can copy it into a
  // WhatsApp group. It copies Google's own wording: a booking reads like Google Calendar's joining
  // info without its title line (the founder's call: the meeting type's name, e.g. "Introductory call",
  // stays out), so "Friday, November 13 · 2:00 – 2:30pm", "Time zone: Asia/Kolkata", "Google Meet
  // joining info", "Google Meet link: …" (Google says "Video call link"; the founder asked for this);
  // an instant meeting like Google Meet's "To join the video meeting, click this link: …". Times are
  // the host's. Notes stay out: they can be internal.
  // "2:00 – 2:30pm", or "11:30am – 12:30pm" when the half of the day changes, as Google writes it.
  function googleRange(startIso, endIso, tz) {
    const parts = iso => {
      const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', hour12: true })
        .formatToParts(new Date(iso)).map(x => [x.type, x.value]));
      return { time: `${p.hour}:${p.minute}`, half: (p.dayPeriod || '').toLowerCase() };
    };
    const a = parts(startIso), b = parts(endIso);
    return a.half === b.half ? `${a.time} – ${b.time}${b.half}` : `${a.time}${a.half} – ${b.time}${b.half}`;
  }
  function waMessage(m) {
    if (m.kind === 'instant') return `To join the video meeting, click this link: ${m.meetLink}`;
    const tz = hostTz();
    const sameYear = new Date(m.start).getFullYear() === new Date().getFullYear();
    const day = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long', month: 'long', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) })
      .format(new Date(m.start));
    const lines = [`${day} · ${googleRange(m.start, m.end, tz)}`, `Time zone: ${tz}`];
    if (m.format === 'in_person') lines.push(`Location: ${m.location || 'address to follow'}`);
    else if (m.meetLink) lines.push('Google Meet joining info', `Google Meet link: ${m.meetLink}`);
    return lines.join('\n');
  }
  function waBlock(m) {
    const text = waMessage(m);
    const noLink = m.format !== 'in_person' && !m.meetLink;
    return `<div class="wa-share">
      <div class="wa-share-head"><span class="label" id="wa-label">Message for WhatsApp</span>
        <button type="button" class="btn btn-small" data-copy-wa>Copy message</button></div>
      <textarea class="wa-share-text" readonly rows="${text.split('\n').length}" aria-labelledby="wa-label">${esc(text)}</textarea>
      <p class="hint">${noLink ? 'There is no Meet link in it yet: copy the link from Bookings once it shows, or paste the message without it.'
        : 'Paste it in the client\'s WhatsApp group.'}</p>
    </div>`;
  }
  // One handler for every Copy message button: copies the text beside it.
  document.addEventListener('click', async e => {
    const btn = e.target.closest('[data-copy-wa]');
    if (!btn) return;
    const box = btn.closest('.wa-share').querySelector('textarea');
    try {
      await navigator.clipboard.writeText(box.value);
      toast('Message copied. Paste it in WhatsApp.');
      btn.textContent = 'Copied'; btn.classList.add('is-done');
      setTimeout(() => { btn.textContent = 'Copy message'; btn.classList.remove('is-done'); }, 1600);
    } catch { box.select(); toast('Press Ctrl+C to copy the selected message.'); }
  });

  // ---------- Signed out ----------
  // /admin decides on the server which page to send (the panel, or the page pointing to the 4XBO Portal
  // sign-in), so leaving the panel is a reload: replace() to the same address with a #section would only
  // scroll, not reload.
  const toSignIn = () => location.reload();

  // ---------- Shell & routing ----------
  function renderGoogleStatus() {
    const g = overview.google;
    document.getElementById('google-status').innerHTML = !overview.googleConnected
      ? `<span class="dot" aria-hidden="true"></span>${g.account ? 'Google needs reconnecting' : 'Simulation mode: Google not connected'}`
      : g.authError ? '<span class="dot" aria-hidden="true"></span>Google needs reconnecting'
      : '<span class="dot ok" aria-hidden="true"></span>Google connected';
  }

  function renderShell() {
    renderGoogleStatus();
    document.getElementById('who').textContent = overview.me.email;
    document.getElementById('top-status').hidden = false;
    // There is no public home page (booking is by link only), so open the first active link.
    api('GET', '/api/admin/types').then(types => {
      const first = types.find(t => t.active);
      const a = document.getElementById('view-booking');
      if (first) { a.href = first.url; a.target = '_blank'; }
      else { a.href = '#links'; a.removeAttribute('target'); }
    }).catch(() => {});
    app.innerHTML = `
      <div class="admin-shell">
        <nav class="side-nav" aria-label="Menu">${SECTIONS.map(s => navLink(s)).join('')}${MENU_BOTTOM.map(s => navLink(s, 'nav-bottom portal-dup')).join('')}</nav>
        <main id="main" class="panel" tabindex="-1"></main>
      </div>`;
  }

  // One render at a time. A route() call while one is running (typing a new search, a second tab
  // click, a quick menu change) only asks for one more pass, which reads the hash and filters then,
  // so an older, slower response can never be drawn over a newer one. The promise settles when the
  // last pass is done.
  let routing = null, routeAgain = false;
  function route() {
    if (routing) { routeAgain = true; return routing; }
    routing = (async () => {
      try { do { routeAgain = false; } while (await renderRoute() && routeAgain); }
      finally { routing = null; }
    })();
    return routing;
  }

  // Draws the section in the hash. Returns false when the session ended and the page reloads.
  // "#settings/google" opens Settings at its "google" block.
  async function renderRoute() {
    const [id, part] = (location.hash.slice(1) || 'home').split('/');
    const sec = Object.hasOwn(VIEWS, id) ? id : 'home';
    document.querySelectorAll('.side-nav a').forEach(a => { if (a.dataset.sec === sec) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
    const main = document.getElementById('main');
    // Re-rendering the same section after a save keeps the scroll position on the long dashboard.
    const keepY = main.dataset.sec === sec ? window.scrollY : null;
    main.dataset.sec = sec;
    main.classList.remove('enter');
    if (keepY === null) main.innerHTML = skeleton(sec);
    else {
      // Refreshing the open section (after a save, a tab or a search): keep the current content on
      // screen, dimmed if it takes a moment (.panel.refreshing), and hold its height so nothing jumps.
      // The view swaps in the new content in one go when its data is ready.
      main.style.minHeight = `${main.offsetHeight}px`;
      main.classList.add('refreshing'); main.setAttribute('aria-busy', 'true');
    }
    try {
      await VIEWS[sec](main);
      // A newly opened section rises in; a refreshed one stays still.
      if (keepY !== null) window.scrollTo(0, keepY);
      else { void main.offsetWidth; main.classList.add('enter'); }
      const block = part && document.getElementById(part);
      if (block) { block.scrollIntoView({ block: 'start' }); block.querySelector('input:not([type=hidden]):not([hidden])')?.focus({ preventScroll: true }); }
    }
    catch (e) {
      if (e.status === 401) { toSignIn(); return false; }
      // Google was disconnected meanwhile (another tab): the reload shows the Connect Google step.
      if (e.code === 'google_required') { location.reload(); return false; }
      main.innerHTML = MS.errorState(e);
      main.querySelector('[data-act=retry]')?.addEventListener('click', () => route());
    }
    finally { main.classList.remove('refreshing'); main.removeAttribute('aria-busy'); main.style.minHeight = ''; }
    return true;
  }

  // ---------- Dashboard ----------
  async function homeView(main) {
    // Load everything the three parts need first, then draw the whole page at once, so a refresh
    // after a save never shows half-empty sections.
    const [upcoming, types, hours, overrides] = await Promise.all([
      loadMeetings('upcoming'), api('GET', '/api/admin/types'),
      api('GET', '/api/admin/weekly-hours'), api('GET', '/api/admin/overrides'),
    ]);
    main.innerHTML = `
      <div class="page-head">
        <h1>Dashboard</h1>
        <a class="btn btn-quiet portal-dup" href="#bookings">All bookings</a>
      </div>
      ${glance(upcoming)}
      <section class="dash-sec" id="dash-links" aria-label="Booking links"></section>
      <section class="dash-sec" id="dash-schedule" aria-label="Schedule a meeting"></section>
      <section class="dash-sec" id="dash-hours" aria-label="Availability"></section>`;
    const sub = { h: 'h2' };
    await Promise.all([
      linksView(document.getElementById('dash-links'), { ...sub, types }),
      scheduleView(document.getElementById('dash-schedule'), { ...sub, types }),
      availabilityView(document.getElementById('dash-hours'), { ...sub, hours, overrides }),
    ]);
  }

  // ---------- Bookings ----------
  let bookingView = 'upcoming';
  let bookingQuery = '';
  // "Tue 22 Sep 2026, 14:05" in the host time zone.
  const stamp = iso => `${MS.fmtDate(iso, hostTz(), { weekday: 'short', month: 'short', year: 'numeric' })}, ${fmtHost(iso)}`;
  const addDays = (dateStr, n) => new Date(Date.parse(dateStr + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
  // "Today", "Tomorrow" or "Friday 25 September" for a host-zone date.
  function dayName(dateStr) {
    const today = MS.todayIn(hostTz());
    if (dateStr === today) return 'Today';
    if (dateStr === addDays(today, 1)) return 'Tomorrow';
    return MS.fmtDateStr(dateStr);
  }
  const FORMAT_LABEL = { meet: 'Google Meet', in_person: 'In person', choice: 'Google Meet or in person' };
  // An in-person meeting has no Meet link: a map button instead of Join Meet (a tag while it has no
  // address yet), and never "pending".
  const joinButton = b => (b.format === 'in_person'
    ? (b.location ? `<a class="btn btn-quiet btn-small" href="${esc(MS.mapsUrl(b.location, b.locationGeo))}" target="_blank" rel="noopener" title="${esc(b.location)}">${MS.pin()}In person</a>`
      : `<span class="tag">In person</span>`)
    : b.meetLink
      ? `<a class="btn btn-small" href="${esc(b.meetLink)}" target="_blank" rel="noopener">${MS.videocam()}Join Meet</a>`
      : `<span class="tag warn">${overview.googleConnected ? 'Meet link pending' : 'No Meet link in simulation mode'}</span>`);
  // Instant meetings (the portal's Instant meeting button) are listed with the bookings: no client, no
  // emails, a Meet link from the start. Bookings and instant meetings in one list, in the view's order.
  const isInstant = b => b.kind === 'instant';
  async function loadMeetings(view, q = '') {
    const qs = `view=${view}&q=${encodeURIComponent(q)}`;
    const [bookings, instant] = await Promise.all([api('GET', `/api/admin/bookings?${qs}`), api('GET', `/api/admin/instant-meetings?${qs}`)]);
    const key = view === 'cancelled' ? b => Date.parse(b.cancelledAt) : b => Date.parse(b.start);
    const dir = view === 'upcoming' ? 1 : -1;
    return [...bookings, ...instant].sort((a, b) => dir * (key(a) - key(b)));
  }

  function glance(upcoming) {
    const now = Date.now();
    const today = MS.todayIn(hostTz());
    const todayCount = upcoming.filter(b => dateKeyHost(b.start) === today).length;
    const weekCount = upcoming.filter(b => Date.parse(b.start) < now + 7 * 864e5).length;
    const next = upcoming[0];
    // One black card for the next meeting, then two stat cards (Soft UI: white cards, an icon tile, a big number).
    const stat = (n, label, icon) => `<div class="box stat"><span class="stat-icon" aria-hidden="true">${icon}</span><p><strong class="tnum">${n}</strong><span>${label}</span></p></div>`;
    const counts = stat(todayCount, 'today', ICON.clock) + stat(weekCount, 'in the next 7 days', ICON.bookings);
    if (!next) return `<section class="glance-grid block" aria-label="Next meeting"><div class="box glance"><p class="kicker">Next meeting</p><p class="glance-when">Nothing booked yet</p></div>${counts}</section>`;
    const live = Date.parse(next.start) <= now;
    return `<section class="glance-grid block" aria-label="Next meeting">
      <div class="box glance"><p class="kicker">${live ? 'Happening now' : 'Next meeting'}</p>
        <p class="glance-when">${esc(dayName(dateKeyHost(next.start)))}, ${esc(fmtHost(next.start))} to ${esc(fmtHost(next.end))}</p>
        <p class="glance-who">${isInstant(next) ? '<strong>Instant meeting</strong> <span>No client</span>' : `<strong>${esc(next.clientName)}</strong> <span>${esc(next.title)}</span>`}</p>
        <div class="glance-actions">${joinButton(next)}</div></div>
      ${counts}</section>`;
  }

  async function bookingsView(main) {
    const q = encodeURIComponent(bookingQuery);
    const showingUpcoming = bookingView === 'upcoming' && !bookingQuery;
    const [list, upcomingAll] = await Promise.all([
      loadMeetings(bookingView, bookingQuery),
      showingUpcoming ? null : loadMeetings('upcoming'),
    ]);
    const upcoming = upcomingAll || list;
    const groups = new Map();
    for (const b of list) { const k = dateKeyHost(b.start); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(b); }
    const emptyText = bookingQuery ? [`Nothing matches "${bookingQuery}".`, 'Search looks at client name, email and reason.'] : {
      upcoming: ['No upcoming meetings.', 'Schedule one yourself, or send a booking link from the Dashboard.'],
      past: ['No past meetings yet.', 'Meetings move here once they end.'],
      cancelled: ['Nothing cancelled.', 'Meetings cancelled by you or a client appear here.'],
      all: ['No bookings yet.', 'Every meeting ever booked or scheduled appears here.'],
    }[bookingView];
    const csv = MS.url(`/api/admin/bookings.csv?view=${bookingView}&q=${q}`);
    const dayHeading = day => { const n = dayName(day); return n === MS.fmtDateStr(day) ? n : `${n}, ${MS.fmtDateStr(day)}`; };
    main.innerHTML = `
      <div class="page-head">
        <h1>Bookings</h1>
        <a class="btn portal-dup" href="#home">Schedule a meeting</a>
      </div>
      ${glance(upcoming)}
      <div class="list-tools block">
        <div class="seg" role="group" aria-label="Show">
          ${['upcoming', 'past', 'cancelled', 'all'].map(v => `<button type="button" data-view="${v}" aria-pressed="${v === bookingView}">${v[0].toUpperCase() + v.slice(1)}</button>`).join('')}
        </div>
        <form class="list-search" id="bk-search" role="search">
          <label class="sr-only" for="bk-q">Search bookings</label>
          <input id="bk-q" type="search" placeholder="Search name, email or reason" value="${esc(bookingQuery)}" maxlength="100">
          <button type="submit" class="btn btn-quiet btn-small">Search</button>
        </form>
        <a class="btn btn-quiet btn-small" href="${esc(csv)}" download>Download CSV</a>
      </div>
      <p class="row-meta gap-top">${list.length} ${list.length === 1 ? 'meeting' : 'meetings'}${list.length >= 500 ? ' (showing the first 500; the CSV has all)' : ''}</p>
      ${list.length ? [...groups.entries()].map(([day, items]) => `
        <section class="day-group"><h3>${esc(dayHeading(day))}</h3>
          <ul class="rows bookings">${items.map(b => {
            const open = b.status === 'confirmed' && Date.parse(b.end) >= Date.now();
            if (isInstant(b)) return `
            <li>
              <div class="row-time">${esc(fmtHost(b.start))}<span>to ${esc(fmtHost(b.end))}</span></div>
              <div class="row-main">
                <p class="row-who"><strong>Instant meeting</strong><span class="tag">Google Meet</span>${b.status === 'cancelled' ? '<span class="tag bad">Cancelled by admin</span>' : ''}</p>
                <p class="row-meta">No client.${open ? ' Share the Meet link with anyone you want in the meeting.' : ''}</p>
                <p class="row-meta">Started from the Instant meeting button on ${esc(stamp(b.createdAt))}${b.cancelledAt ? `. Cancelled on ${esc(stamp(b.cancelledAt))}` : ''}</p>
              </div>
              <div class="row-actions">${open ? `${joinButton(b)}<button type="button" class="btn btn-quiet btn-small" data-copy="${esc(b.meetLink)}">Copy link</button><button type="button" class="btn btn-quiet btn-small" data-cancel-instant="${b.id}">Cancel</button>` : ''}</div>
            </li>`;
            return `
            <li>
              <div class="row-time">${esc(fmtHost(b.start))}<span>to ${esc(fmtHost(b.end))}</span></div>
              <div class="row-main">
                <p class="row-who"><strong>${esc(b.clientName)}</strong><span class="tag">${esc(b.title)}</span>${b.cohosted ? '<span class="tag accent">Co-host</span>' : ''}${b.status === 'cancelled' ? `<span class="tag bad">Cancelled by ${b.cancelledBy === 'client' ? 'client' : 'admin'}</span>` : ''}</p>
                ${b.cohosted ? `<p class="row-meta">Host: ${esc(b.host.name)}${b.host.email ? ` (<a href="mailto:${esc(b.host.email)}">${esc(b.host.email)}</a>)` : ''}. You were invited as a co-host; only the host can move or cancel it.</p>` : ''}
                <p class="row-meta">${b.clientEmail ? `<a href="mailto:${esc(b.clientEmail)}">${esc(b.clientEmail)}</a>` : 'No email'}${b.clientTimezone !== hostTz() ? `<span class="sep">${esc(MS.fmtTime(b.start, b.clientTimezone))} for them (${esc(b.clientTimezone.replace(/_/g, ' '))})</span>` : ''}</p>
                ${b.format === 'in_person' ? `<p class="row-meta">In person: ${esc(b.location || 'no address yet, send it to the client')}</p>` : ''}
                ${b.cohosts.length ? `<p class="row-meta">Co-hosts: ${b.cohosts.map(e => `<a href="mailto:${esc(e)}">${esc(e)}</a>`).join(', ')}</p>` : ''}
                ${b.notes ? `<p class="row-reason"><span class="row-meta">Reason:</span> ${esc(b.notes)}</p>` : ''}
                <p class="row-meta">${b.source === 'link' ? 'Booked from a link' : 'Scheduled by admin'} on ${esc(stamp(b.createdAt))}${b.rescheduledAt ? `. Moved from ${esc(stamp(b.previousStart))} on ${esc(stamp(b.rescheduledAt))}` : ''}${b.cancelledAt ? `. Cancelled on ${esc(stamp(b.cancelledAt))}` : ''}</p>
              </div>
              <div class="row-actions">${!open ? '' : b.cohosted ? joinButton(b) : `${joinButton(b)}<button type="button" class="btn btn-quiet btn-small" data-move="${b.id}">Reschedule</button><button type="button" class="btn btn-quiet btn-small" data-cancel="${b.id}" data-name="${esc(b.clientName)}" data-emailed="${b.clientEmail ? '1' : ''}">Cancel</button>`}</div>
            </li>`; }).join('')}
          </ul></section>`).join('') : `<div class="empty"><strong>${esc(emptyText[0])}</strong>${esc(emptyText[1])}</div>`}`;
    main.querySelector('.seg').addEventListener('click', e => {
      const b = e.target.closest('button[data-view]'); if (!b || b.getAttribute('aria-pressed') === 'true') return;
      // Move the selection at once; the list refreshes in place (route() keeps it on screen while loading).
      main.querySelectorAll('.seg button').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
      bookingView = b.dataset.view; route();
    });
    document.getElementById('bk-search').addEventListener('submit', e => {
      e.preventDefault(); bookingQuery = document.getElementById('bk-q').value.trim();
      e.target.querySelector('button[type=submit]').setAttribute('aria-busy', 'true');
      route();
    });
    main.querySelectorAll('[data-cancel]').forEach(btn => btn.addEventListener('click', async () => {
      const emailed = Boolean(btn.dataset.emailed);
      const ok = await confirmDialog({ title: `Cancel the meeting with ${btn.dataset.name}?`, body: emailed
        ? 'The Google Calendar event is removed and the client gets a cancellation email with a link to book again.'
        : 'The Google Calendar event is removed. This meeting has no client email, so nobody is emailed.', yes: 'Cancel meeting' });
      if (!ok) return;
      const done = busy(btn, 'Cancelling…');
      try { await api('POST', `/api/admin/bookings/${btn.dataset.cancel}/cancel`); toast(emailed ? 'Meeting cancelled. The client has been emailed.' : 'Meeting cancelled.'); route(); }
      catch (e) { done(); toastError(e); }
    }));
    main.querySelectorAll('[data-move]').forEach(btn => btn.addEventListener('click', () => {
      rescheduleDialog(list.find(b => !isInstant(b) && b.id === +btn.dataset.move));
    }));
    main.querySelectorAll('[data-copy]').forEach(btn => btn.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(btn.dataset.copy); toast('Meet link copied.'); }
      catch { toast('Copy did not work. Open the meeting and copy the link from Google Meet.'); }
    }));
    main.querySelectorAll('[data-cancel-instant]').forEach(btn => btn.addEventListener('click', async () => {
      const ok = await confirmDialog({ title: 'Cancel this instant meeting?', body: 'The Google Calendar event and its Meet link are removed, which frees the hour for your booking links. Nobody is emailed.', yes: 'Cancel meeting' });
      if (!ok) return;
      const done = busy(btn, 'Cancelling…');
      try { await api('POST', `/api/admin/instant-meetings/${btn.dataset.cancelInstant}/cancel`); toast('Instant meeting cancelled.'); route(); }
      catch (e) { done(); toastError(e); }
    }));
  }

  // ---------- Reschedule ----------
  // A dialog to move a booking earlier or later: a date field, the open times for this booking (its own
  // time does not block it), then the other free times of that day, outside published hours (shown
  // at once when the day has no open times, else behind a button), then Move meeting. Built once,
  // refilled for each booking.
  function rescheduleDialog(b) {
    let d = document.getElementById('move');
    if (!d) {
      d = document.createElement('dialog');
      d.id = 'move'; d.className = 'move-dialog'; d.setAttribute('aria-labelledby', 'move-title');
      document.body.appendChild(d);
    }
    const today = MS.todayIn(hostTz());
    const startDay = dateKeyHost(b.start) < today ? today : dateKeyHost(b.start);
    const durationMin = Math.round((Date.parse(b.end) - Date.parse(b.start)) / 60000);
    d.innerHTML = `
      <h2 id="move-title">Reschedule the meeting with ${esc(b.clientName)}</h2>
      <p>Now: <strong>${esc(stamp(b.start))}</strong> to ${esc(fmtHost(b.end))}, ${esc(b.title)}. Pick an earlier or later time; the ${b.format === 'in_person' ? 'place' : 'Meet link'} stays the same${b.clientEmail ? ` and ${esc(b.clientName)} gets an email with the new time` : ''}.</p>
      <form id="move-form" novalidate>
        <div class="field gap-top"><span class="label" id="mv-date-label">Day</span>
          ${Pickers.dateField({ id: 'mv-date', name: 'date', value: startDay, min: today, labelId: 'mv-date-label' })}</div>
        <div class="field"><span class="label" id="mv-slots-label">Times (${esc(hostTz().replace(/_/g, ' '))}), ${durationMin} minutes</span>
          <div id="mv-slots" aria-labelledby="mv-slots-label"></div>
          <span class="field-error" data-error-for="start"></span></div>
        <div class="notice notice-error gap-top" role="alert" id="mv-err"></div>
        <div class="form-actions">
          <button type="submit" class="btn" id="mv-yes" disabled>Move meeting</button>
          <button type="button" class="btn btn-quiet" id="mv-no">Keep the time</button>
        </div>
      </form>`;
    const f = d.querySelector('#move-form');
    let chosen = null;
    const yes = d.querySelector('#mv-yes');
    async function loadSlots() {
      chosen = null; yes.disabled = true; yes.textContent = 'Move meeting';
      const box = d.querySelector('#mv-slots');
      const date = f.date.value;
      if (!date) { box.innerHTML = '<p class="hint">Choose a day.</p>'; return; }
      box.innerHTML = `<div class="slot-pick sk-soft" aria-hidden="true">${'<div class="sk sk-time"></div>'.repeat(8)}</div>`;
      try {
        const r = await api('GET', `/api/admin/bookings/${b.id}/availability?from=${date}&to=${date}&tz=${encodeURIComponent(hostTz())}`);
        const future = list => (list || []).filter(s => Date.parse(s) > Date.now());
        const open = future(r.days[date]), other = future(r.outside?.[date]);
        const grid = (list, labelId) => `<div class="slot-pick" role="group" aria-labelledby="${labelId}">${list.map(s => `<button type="button" class="time-btn${s === b.start ? ' is-current' : ''}" data-time="${s}" aria-pressed="false"${s === b.start ? ' disabled title="Current time"' : ''}>${esc(fmtHost(s))}</button>`).join('')}</div>`;
        box.innerHTML = !open.length && !other.length
          ? '<p class="hint">No free times on this day. Try another day.</p>'
          : `<p class="slot-group" id="mv-open-label">Your open times${open.length ? '' : ': none on this day'}</p>${open.length ? grid(open, 'mv-open-label') : ''}
             ${!other.length ? '' : `${open.length ? '<button type="button" class="linklike slot-more" id="mv-more">Show other free times (outside your hours)</button>' : ''}
               <div id="mv-other"${open.length ? ' hidden' : ''}><p class="slot-group" id="mv-other-label">Other free times (outside your hours)</p>${grid(other, 'mv-other-label')}</div>`}`;
        if (other.length && !open.length) fromMorning(box.querySelector('#mv-other'));
      } catch (e) { box.innerHTML = `<p class="field-error">${esc(MS.errorMessage(e))}</p>`; }
    }
    // A whole day of times opens at 8 AM rather than midnight; earlier ones are a scroll up.
    const hostHour = iso => +new Intl.DateTimeFormat('en-GB', { timeZone: hostTz(), hour: '2-digit', hourCycle: 'h23' }).format(new Date(iso));
    function fromMorning(group) {
      const list = group.querySelector('.slot-pick');
      const first = [...list.querySelectorAll('.time-btn:not(:disabled)')].find(x => hostHour(x.dataset.time) >= 8);
      if (first) list.scrollTop += first.getBoundingClientRect().top - list.getBoundingClientRect().top;
      return first;
    }
    d.querySelector('#mv-slots').addEventListener('click', e => {
      if (e.target.closest('#mv-more')) {
        const more = d.querySelector('#mv-other');
        more.hidden = false; e.target.closest('#mv-more').remove();
        (fromMorning(more) || more.querySelector('.time-btn:not(:disabled)'))?.focus({ preventScroll: true });
        return;
      }
      const t = e.target.closest('.time-btn'); if (!t || t.disabled) return;
      chosen = t.dataset.time;
      d.querySelectorAll('#mv-slots .time-btn').forEach(x => x.setAttribute('aria-pressed', String(x === t)));
      const later = Date.parse(chosen) > Date.parse(b.start);
      yes.disabled = false;
      yes.textContent = `Move ${later ? 'later' : 'earlier'} to ${dayName(dateKeyHost(chosen))}, ${fmtHost(chosen)}`;
    });
    f.date.addEventListener('change', loadSlots);
    d.querySelector('#mv-no').onclick = () => d.close();
    f.addEventListener('submit', async e => {
      e.preventDefault();
      if (!chosen) return;
      d.querySelector('#mv-err').textContent = '';
      const done = busy(yes, 'Moving…');
      try {
        await api('POST', `/api/admin/bookings/${b.id}/reschedule`, { start: chosen });
        d.close(); toast(`Meeting moved to ${dayName(dateKeyHost(chosen))}, ${fmtHost(chosen)}.${b.clientEmail ? ` ${b.clientName} has been emailed.` : ''}`); route();
      } catch (x) { done(); d.querySelector('#mv-err').textContent = MS.errorMessage(x); if (x.code === 'slot_taken') loadSlots(); }
    });
    d.showModal();
    loadSlots();
  }

  // ---------- Instant meeting ----------
  // Opened by "#instant" (the portal header's Instant meeting button): makes a Google Meet that starts
  // now and shows its link to join or copy. Each opening makes a new meeting.
  function instantDialog() {
    let d = document.getElementById('instant');
    if (!d) {
      d = document.createElement('dialog');
      d.id = 'instant'; d.setAttribute('aria-labelledby', 'instant-title');
      document.body.appendChild(d);
      d.addEventListener('click', async e => {
        const act = e.target.closest('[data-act]')?.dataset.act;
        if (act === 'close') d.close();
        if (act === 'retry') start();
        if (act === 'copy') {
          const input = d.querySelector('input[readonly]'), b = e.target.closest('button');
          try {
            await navigator.clipboard.writeText(input.value); toast('Meet link copied.');
            b.textContent = 'Copied'; b.classList.add('is-done');
            setTimeout(() => { b.textContent = 'Copy'; b.classList.remove('is-done'); }, 1600);
          } catch { input.select(); toast('Press Ctrl+C to copy the selected link.'); }
        }
      });
    }
    async function start() {
      d.innerHTML = `<h2 id="instant-title">Instant meeting</h2>
        <p role="status">Creating a Google Meet…</p>`;
      try {
        const m = await api('POST', '/api/admin/instant-meeting');
        d.innerHTML = `<h2 id="instant-title">Your meeting is ready</h2>
          <p>Join it now and send the link to anyone you want in the meeting. It is on your Google Calendar from ${esc(fmtHost(m.start))} to ${esc(fmtHost(m.end))}, and in Bookings with your other meetings.</p>
          <div class="link-row"><label class="sr-only" for="instant-url">Meet link</label><input id="instant-url" type="text" readonly value="${esc(m.meetLink)}"><button type="button" class="btn btn-quiet btn-small" data-act="copy">Copy</button></div>
          ${waBlock({ ...m, kind: 'instant' })}
          <div class="form-actions">
            <a class="btn" href="${esc(m.meetLink)}" target="_blank" rel="noopener" data-act="close">Join now</a>
            <button type="button" class="btn btn-quiet" data-act="close">Close</button>
          </div>`;
        d.querySelector('[data-act=copy]').focus();
        // The Dashboard and Bookings list it now: refresh the one behind the dialog.
        if (['home', 'bookings'].includes(document.getElementById('main')?.dataset.sec)) route();
      } catch (e) {
        if (e.status === 401) return toSignIn();
        d.innerHTML = `<h2 id="instant-title">Instant meeting</h2>
          <div class="notice notice-error gap-top" role="alert">${esc(MS.errorMessage(e))}</div>
          <div class="form-actions">
            <button type="button" class="btn" data-act="retry">Try again</button>
            <button type="button" class="btn btn-quiet" data-act="close">Close</button>
          </div>`;
      }
    }
    if (!d.open) d.showModal();
    start();
  }

  // ---------- Activity ----------
  async function activityView(main) {
    const rows = await api('GET', '/api/admin/activity');
    const what = r => r.kind === 'booked'
      ? (r.by === 'link' ? '<span class="tag good">Booked</span> from a booking link' : '<span class="tag">Scheduled</span> by the admin')
      : r.kind === 'cancelled'
        ? `<span class="tag bad">Cancelled</span> by ${r.by === 'client' ? 'the client' : 'the admin'}`
        : r.kind === 'rescheduled' ? `<span class="tag">Rescheduled</span> by ${r.by === 'client' ? 'the client' : 'the admin'}`
        : '<span class="tag">Link sent</span> by email';
    const meeting = r => r.start
      ? `${esc(MS.fmtDate(r.start, hostTz(), { weekday: 'short', month: 'short', year: 'numeric' }))}<br>${esc(fmtHost(r.start))} to ${esc(fmtHost(r.end))}`
      : '<span class="row-meta">Not booked yet</span>';
    main.innerHTML = `
      <h1>Activity</h1>
      <p class="sub">Everything that happened, newest first: who booked, who cancelled, and which booking links were emailed. Times in ${esc(hostTz().replace(/_/g, ' '))}.</p>
      <p class="gap-top"><button type="button" class="btn btn-quiet btn-small" id="refresh">Refresh</button></p>
      ${rows.length ? `<div class="table-wrap"><table class="data">
        <thead><tr><th scope="col">When</th><th scope="col">Who</th><th scope="col">What happened</th><th scope="col">Meeting</th><th scope="col">Meeting date and time</th><th scope="col">Reason</th></tr></thead>
        <tbody>${rows.map(r => `<tr>
          <td class="tnum">${esc(stamp(r.at))}</td>
          <td>${r.name ? `<strong>${esc(r.name)}</strong><br>` : ''}<a href="mailto:${esc(r.email)}">${esc(r.email)}</a></td>
          <td>${what(r)}</td>
          <td>${esc(r.title || '')}</td>
          <td class="tnum">${meeting(r)}</td>
          <td>${r.reason ? esc(r.reason) : '<span class="row-meta">None</span>'}</td></tr>`).join('')}
        </tbody></table></div>` : '<div class="empty"><strong>No activity yet.</strong>Bookings, cancellations and emailed links appear here as they happen.</div>'}`;
    document.getElementById('refresh').onclick = route;
  }

  // ---------- Schedule ----------
  const STRIP_DAYS = 14;
  // Mirrors MAX_COHOSTS in src/bookings.js.
  const MAX_COHOSTS = 10;
  const EMAIL_OK = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const X_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
  const CHEVRON_DOWN = '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 6l4.5 4.5L12.5 6"/></svg>';
  async function scheduleView(main, { h = 'h1', types: preloaded } = {}) {
    const types = (preloaded || await api('GET', '/api/admin/types')).filter(t => t.active);
    if (!types.length) {
      main.innerHTML = `<${h}>Schedule a meeting</${h}><div class="empty"><strong>No active meeting types.</strong>Create or turn on one under <a href="#home">Booking links</a> on the Dashboard first.</div>`;
      return;
    }
    const today = MS.todayIn(hostTz());
    const tzName = esc(hostTz().replace(/_/g, ' '));
    main.innerHTML = `
      <${h}>Schedule a meeting</${h}>
      <form class="box block sched" id="sched" novalidate>
        <section class="sched-part" aria-labelledby="sw-title">
          <h2 class="step" id="sw-title"><span aria-hidden="true">1</span>When</h2>
          <div class="field"><label for="s-type">Meeting</label>
            <select id="s-type" name="typeId">${types.map(t => `<option value="${t.id}"${t.isDefault ? ' selected' : ''}>${esc(t.title)}, ${t.durationMin} minutes${t.isDefault ? ' (default)' : ''}</option>`).join('')}</select></div>
          <div class="field"><span class="label" id="s-days-label">Day</span>
            <div class="day-strip" id="s-days" role="group" aria-labelledby="s-days-label"></div>
            <div class="other-date"><span class="label" id="s-date-label">Or pick any date</span>
              ${Pickers.dateField({ id: 's-date', name: 'date', value: today, min: today, labelId: 's-date-label' })}</div>
            <span class="field-error" data-error-for="date"></span></div>
          <div class="field">
            <span class="label" id="s-slots-label">Open times (<span id="s-tz-name">${tzName}</span>)</span>
            <div id="s-slots" aria-labelledby="s-slots-label"></div>
            <span class="field-error" data-error-for="start"></span>
          </div>
        </section>
        <section class="sched-part" aria-labelledby="sc-title">
          <h2 class="step" id="sc-title"><span aria-hidden="true">2</span>Client</h2>
          <div class="field"><label for="s-name">Client name</label><input id="s-name" name="name" type="text" required maxlength="100" autocomplete="off"><span class="field-error" data-error-for="name"></span></div>
          <div class="field"><label for="s-email">Client email <span class="hint">(optional)</span></label><input id="s-email" name="email" type="email" maxlength="200" autocomplete="off"><span class="field-error" data-error-for="email"></span></div>
          <div class="field"><span class="label" id="s-format-label">Meeting type</span>
            <div class="radio-row" role="radiogroup" aria-labelledby="s-format-label">
              <label><input type="radio" name="format" value="meet"> Google Meet</label>
              <label><input type="radio" name="format" value="in_person"> In person</label></div>
            <span class="field-error" data-error-for="format"></span></div>
          <div class="field" id="s-location-field" hidden><label for="s-location">Address <span class="hint">(optional)</span></label>
            <input id="s-location" name="location" type="text" maxlength="300" autocomplete="off" placeholder="Leave blank to send it to the client yourself">
            <span class="field-error" data-error-for="location"></span></div>
          <div class="field"><label for="s-cohost">Co-hosts <span class="hint">(optional)</span></label>
            <div class="cohost-combo" id="s-cohost-combo">
              <div class="chips-input" id="s-cohosts"><ul class="chips" id="s-cohost-list" aria-label="Co-hosts added"></ul>
                <input id="s-cohost" name="cohosts" type="text" maxlength="200" autocomplete="off" spellcheck="false" placeholder="Type a name or email"
                  role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="s-cohost-options">
                <button type="button" class="btn btn-quiet btn-small cohost-add" id="s-cohost-add" disabled>Add</button>
                <button type="button" class="icon-btn cohost-toggle" id="s-cohost-toggle" aria-label="Show co-host suggestions" title="Suggestions"
                  aria-controls="s-cohost-options" aria-expanded="false" hidden>${CHEVRON_DOWN}</button></div>
              <div class="picker-pop cohost-menu" id="s-cohost-menu" hidden>
                <ul class="picker-list" role="listbox" id="s-cohost-options" aria-label="Co-host suggestions"></ul></div>
            </div>
            <span class="field-error" data-error-for="cohosts"></span></div>
          <div class="field"><label for="s-tz">Client time zone</label><select id="s-tz" name="timezone">${MS.timeZoneOptions(hostTz())}</select></div>
          <div class="field"><label for="s-notes">Notes <span class="hint">(optional)</span></label><textarea id="s-notes" name="notes" maxlength="1000"></textarea></div>
          <div class="summary" id="s-summary" aria-live="polite"></div>
          <div class="notice notice-error gap-top" role="alert" id="s-err"></div>
          <div class="form-actions"><button class="btn" type="submit" id="s-submit">Schedule meeting</button></div>
        </section>
      </form>
      <div id="s-result"></div>`;
    const f = document.getElementById('sched');
    const notesCount = MS.charCount(f.notes);
    // The client email is optional here: without one the meeting is made, and only the host is emailed.
    const submitLabel = () => { document.getElementById('s-submit').textContent = f.email.value.trim() ? 'Schedule and email client' : 'Schedule meeting'; };
    f.email.addEventListener('input', () => { submitLabel(); sync(); });
    // Co-hosts as chips, like guests in Google Calendar. Add (or Enter, comma, space) adds the typed email,
    // pasting a list adds each address in it, and Backspace in the empty field removes the last chip.
    // Suggestions open from the toggle right of Add, or by typing, which narrows them: Recent co-hosts
    // (GET /api/admin/cohosts), then Team, the 4XBO Portal's Employees (GET /api/admin/people, matched by
    // name, email or role on the portal), so typing "akash" offers Akash by name. Focusing the field
    // alone opens nothing. A combobox: arrows move (Down also opens), Enter picks, Escape closes.
    const cohosts = [];
    let recent = [], team = [], active = -1, teamReq = 0, teamTimer;
    // email -> employee name, from every Team answer, so chips and recent entries can show the name.
    const names = new Map();
    // Typing before the list arrives shows the matches as soon as it does; the toggle appears then.
    api('GET', '/api/admin/cohosts').then(r => { recent = r; sync(); }).catch(e => console.warn('[cohosts] no suggestions:', e.message));
    // Team for what is typed (the whole team, alphabetical, for an empty field). Only the newest answer
    // counts; a portal that cannot be reached leaves Team empty (typing an email still works).
    function loadTeam(q) {
      const req = ++teamReq;
      api('GET', `/api/admin/people?q=${encodeURIComponent(q)}`)
        .then(r => {
          if (req !== teamReq) return;
          team = r;
          for (const p of r) if (p.name) names.set(p.email, p.name);
          drawCohosts(); sync();
        })
        .catch(e => console.warn('[cohosts] no team list:', e.message));
    }
    loadTeam('');
    const coInput = f.cohosts, coList = document.getElementById('s-cohost-list');
    const coMenu = document.getElementById('s-cohost-menu'), coOptions = document.getElementById('s-cohost-options');
    const coAdd = document.getElementById('s-cohost-add'), coToggle = document.getElementById('s-cohost-toggle');
    const coErr = f.querySelector('[data-error-for="cohosts"]');
    const coError = (msg = '') => {
      coErr.textContent = msg;
      if (msg) coInput.setAttribute('aria-invalid', 'true'); else coInput.removeAttribute('aria-invalid');
    };
    // A chip shows the person's name when Team knows it, the email otherwise (and always on hover).
    const drawCohosts = () => {
      coList.innerHTML = cohosts.map((e, i) => `<li class="chip"><span title="${esc(e)}">${esc(names.get(e) || e)}</span><button type="button" class="chip-x" data-remove="${i}" aria-label="Remove ${esc(names.get(e) || e)}">${X_ICON}</button></li>`).join('');
    };
    // What the list offers for text q: recent co-hosts (by email or known name), then teammates the
    // portal matched, minus anyone already added, the client, and repeats.
    function suggestionsFor(q) {
      if (cohosts.length >= MAX_COHOSTS) return { recentItems: [], teamItems: [] };
      const client = f.email.value.trim().toLowerCase();
      const free = e => !cohosts.includes(e) && e !== client;
      const hit = (e, name) => !q || e.includes(q) || name.toLowerCase().includes(q);
      const recentItems = recent.filter(e => free(e) && hit(e, names.get(e) || '')).map(e => ({ email: e, name: names.get(e) || '', recent: true }));
      const seen = new Set(recentItems.map(x => x.email));
      const teamItems = team.filter(p => free(p.email) && !seen.has(p.email) && hit(p.email, p.name)).map(p => ({ ...p, recent: false }));
      return { recentItems, teamItems };
    }
    const optionEls = () => coOptions.querySelectorAll('[role=option]');
    function drawMenu(open = true) {
      const { recentItems, teamItems } = open ? suggestionsFor(coInput.value.trim().toLowerCase()) : { recentItems: [], teamItems: [] };
      const total = recentItems.length + teamItems.length;
      active = Math.min(active, total - 1);
      coMenu.hidden = !total;
      coInput.setAttribute('aria-expanded', String(total > 0));
      coToggle.setAttribute('aria-expanded', String(total > 0));
      let i = 0;
      const option = s => {
        const n = i++;
        return `<li role="option" id="s-cohost-opt-${n}" data-email="${esc(s.email)}" aria-selected="${n === active}">`
          + `<span class="cohost-opt">${s.name ? `<span class="cohost-name">${esc(s.name)}</span><span class="cohost-email">${esc(s.email)}</span>` : esc(s.email)}</span>`
          + (s.recent ? `<button type="button" class="cohost-forget" data-forget="${esc(s.email)}" tabindex="-1" aria-label="Remove ${esc(s.email)} from recent co-hosts" title="Remove from recent co-hosts">${X_ICON}</button>` : '')
          + '</li>';
      };
      const group = (label, items) => (items.length ? `<li role="presentation" class="cohost-menu-label">${label}</li>${items.map(option).join('')}` : '');
      coOptions.innerHTML = group('Recent co-hosts', recentItems) + group('Team', teamItems);
      if (active < 0) { coInput.removeAttribute('aria-activedescendant'); return; }
      coInput.setAttribute('aria-activedescendant', `s-cohost-opt-${active}`);
      document.getElementById(`s-cohost-opt-${active}`).scrollIntoView({ block: 'nearest' });
    }
    const closeMenu = () => { active = -1; drawMenu(false); };
    // After any change: Add needs something typed; the toggle shows once there is anyone to suggest and
    // is off when nobody is left to pick; an open list (or typed text) follows the field.
    const sync = () => {
      coAdd.disabled = !coInput.value.trim();
      coToggle.hidden = !recent.length && !team.length;
      const { recentItems, teamItems } = suggestionsFor('');
      coToggle.disabled = !recentItems.length && !teamItems.length;
      if (document.activeElement === coInput && (coInput.value.trim() || !coMenu.hidden)) drawMenu();
    };
    // An email added by hand goes into Recent co-hosts at once (POST /api/admin/cohosts), so it can be
    // picked again before any meeting has invited it. A failed save keeps the chip and says so.
    function saveCohost(email) {
      if (recent.includes(email)) return;
      recent = [email, ...recent];
      api('POST', '/api/admin/cohosts', { email })
        .then(r => { recent = r; sync(); })
        .catch(x => { recent = recent.filter(e => e !== email); sync(); toastError(x); });
    }
    // Adds every email in text. On the first bad one it stops, leaves it (and the rest) in the field to
    // fix and returns false.
    function addCohosts(text) {
      const parts = String(text).split(/[\s,;]+/).map(x => x.toLowerCase()).filter(Boolean);
      for (let i = 0; i < parts.length; i++) {
        const e = parts[i];
        const msg = !EMAIL_OK.test(e) ? `"${e}" is not an email address like name@company.com.`
          : e === f.email.value.trim().toLowerCase() ? 'That is the client\'s email. The client is already invited.'
          : !cohosts.includes(e) && cohosts.length >= MAX_COHOSTS ? `Add up to ${MAX_COHOSTS} co-hosts.` : '';
        if (msg) { coInput.value = parts.slice(i).join(', '); coError(msg); drawCohosts(); sync(); return false; }
        if (!cohosts.includes(e)) cohosts.push(e);
        saveCohost(e);
      }
      coInput.value = ''; active = -1; coError(); drawCohosts(); sync();
      // The field is empty again: the whole team, not the last search, is what the toggle should offer.
      clearTimeout(teamTimer); loadTeam('');
      return true;
    }
    coInput.addEventListener('keydown', e => {
      const opts = optionEls(), n = opts.length;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        // Down from the field opens the list on its first entry; Up from the first goes back to the field.
        active = coMenu.hidden ? 0 : e.key === 'ArrowDown' ? Math.min(active + 1, n - 1) : Math.max(active - 1, -1);
        drawMenu();
      } else if (e.key === 'Enter') {
        // Enter here adds; it never submits the form. A highlighted entry wins; a whole email adds as
        // typed; a part of one ("ravi") takes the first entry it matches, as Google Calendar does.
        e.preventDefault();
        const typed = coInput.value.trim();
        if (!coMenu.hidden && active >= 0) addCohosts(opts[active].dataset.email);
        else if (typed && !EMAIL_OK.test(typed) && !coMenu.hidden && n) addCohosts(opts[0].dataset.email);
        else if (typed) addCohosts(typed);
      } else if (e.key === 'Escape' && !coMenu.hidden) { e.preventDefault(); e.stopPropagation(); closeMenu(); }
      else if (e.key === 'Tab') closeMenu();
      // Delete on a highlighted entry removes it from the list, after asking, like its x button.
      else if (e.key === 'Delete' && !coMenu.hidden && active >= 0 && opts[active].querySelector('[data-forget]')) { e.preventDefault(); forgetCohost(opts[active].dataset.email); }
      // Comma and semicolon add what is typed; a space does too once it is an email, not while a name
      // ("akash yadav") is being typed.
      else if (e.key === ',' || e.key === ';' || (e.key === ' ' && coInput.value.includes('@'))) { e.preventDefault(); if (coInput.value.trim()) addCohosts(coInput.value); }
      else if (e.key === 'Backspace' && !coInput.value && cohosts.length) { cohosts.pop(); coError(); drawCohosts(); sync(); }
    });
    // The toggle opens or closes the list. It handles its own focus: the box's click handler below would
    // otherwise redraw (and so reopen) a list the toggle just closed while text is typed.
    coToggle.addEventListener('click', e => {
      e.stopPropagation();
      const open = coMenu.hidden;
      coInput.focus();
      if (open) { active = -1; drawMenu(); } else closeMenu();
    });
    coInput.addEventListener('input', () => {
      if (coErr.textContent) coError();
      active = -1;
      sync();
      // Ask the portal for the team matching what is typed, once typing pauses.
      clearTimeout(teamTimer);
      const q = coInput.value.trim();
      teamTimer = setTimeout(() => loadTeam(q), 200);
    });
    // Leaving the field and its list closes the list; a typed email stays in the field until Add (or Schedule).
    document.getElementById('s-cohost-combo').addEventListener('focusout', e => {
      if (!e.currentTarget.contains(e.relatedTarget)) closeMenu();
    });
    // A pasted list ("Asha <asha@x.com>, ravi@y.com") adds each address; one plain address pastes as text.
    coInput.addEventListener('paste', e => {
      const text = e.clipboardData?.getData('text') || '';
      const found = text.match(/[^\s<>,;"'()]+@[^\s<>,;"'()]+/g);
      if (!found || (found.length === 1 && found[0] === text.trim())) return;
      e.preventDefault();
      addCohosts(found.join(' '));
    });
    coAdd.addEventListener('click', () => { if (coInput.value.trim()) addCohosts(coInput.value); });
    document.getElementById('s-cohosts').addEventListener('click', e => {
      const x = e.target.closest('[data-remove]');
      if (x) { cohosts.splice(+x.dataset.remove, 1); coError(); drawCohosts(); }
      coInput.focus();
      sync();
    });
    // Pressing an entry must not take focus from the field (that would close the list before the click).
    coMenu.addEventListener('mousedown', e => e.preventDefault());
    coMenu.addEventListener('click', e => {
      const x = e.target.closest('[data-forget]');
      if (x) { forgetCohost(x.dataset.forget); return; }
      const o = e.target.closest('[role=option]');
      if (o) addCohosts(o.dataset.email);
    });
    // Remove an address from Recent co-hosts, after asking (DELETE /api/admin/cohosts/:email). Meetings it
    // was invited to keep it, and inviting it to a new meeting suggests it again.
    async function forgetCohost(email) {
      const ok = await confirmDialog({ title: `Remove ${email} from recent co-hosts?`,
        body: 'It is no longer suggested here. Meetings it was invited to are not changed, and adding it again or inviting it to a new meeting brings it back.', yes: 'Remove', no: 'Keep it' });
      coInput.focus();
      if (ok) {
        try { recent = await api('DELETE', `/api/admin/cohosts/${encodeURIComponent(email)}`); toast(`${email} removed from recent co-hosts.`); }
        catch (x) { toastError(x); }
      }
      active = -1;
      drawMenu();
      sync();
    }
    let chosen = null;
    // Until the founder picks a day, the first day with open times is chosen for them (today is often
    // already over or closed). slotsReq drops answers for a day that is no longer the chosen one.
    let pickedDay = false, slotsReq = 0;
    const typeOf = () => types.find(t => t.id === +f.typeId.value);
    // Days and times show in the Client time zone chosen below (your own zone until it is changed), so the
    // time clicked is the time the client gets. The summary also gives your own time when it differs.
    const viewTz = () => f.timezone.value || hostTz();
    const todayView = () => MS.todayIn(viewTz());
    const fmtView = iso => MS.fmtTime(iso, viewTz());
    const dateKeyView = iso => new Intl.DateTimeFormat('en-CA', { timeZone: viewTz(), year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
    const dayNameView = d => (d === todayView() ? 'Today' : d === addDays(todayView(), 1) ? 'Tomorrow' : MS.fmtDateStr(d));
    const zone = tz => tz.replace(/_/g, ' ');

    function summary() {
      const box = document.getElementById('s-summary');
      const start = chosen;
      if (!start) { box.innerHTML = ''; return; }
      const end = new Date(Date.parse(start) + typeOf().durationMin * 60000).toISOString();
      const d = dateKeyView(start), name = dayNameView(d), other = viewTz() !== hostTz();
      box.innerHTML = `<p class="kicker">You are booking</p><p><strong>${esc(typeOf().title)}</strong></p>
        <p>${esc(name)}${name === MS.fmtDateStr(d) ? '' : `, ${esc(MS.fmtDateStr(d))}`}, ${esc(fmtView(start))} to ${esc(fmtView(end))}${other ? ` (${esc(zone(viewTz()))})` : ''}</p>
        ${other ? `<p class="hint">Your time: ${esc(MS.fmtDate(start, hostTz()))}, ${esc(fmtHost(start))} to ${esc(fmtHost(end))} (${esc(zone(hostTz()))})</p>` : ''}`;
    }

    // Two weeks of days with their number of open times, so the founder can see at a glance where there is room.
    async function loadDays() {
      const strip = document.getElementById('s-days');
      // Day-shaped placeholders; .sk-soft keeps them invisible for a moment so quick loads do not flash.
      strip.innerHTML = `<div class="sk-soft day-skel" aria-hidden="true">${'<div class="sk sk-day-btn"></div>'.repeat(STRIP_DAYS)}</div>`;
      try {
        const first = todayView();
        const r = await api('GET', `/api/admin/availability?typeId=${f.typeId.value}&from=${first}&to=${addDays(first, STRIP_DAYS - 1)}&tz=${encodeURIComponent(viewTz())}`);
        const now = Date.now();
        strip.innerHTML = Array.from({ length: STRIP_DAYS }, (_, i) => {
          const d = addDays(first, i);
          const open = (r.days[d] || []).filter(s => Date.parse(s) > now).length;
          const dt = new Date(d + 'T12:00:00Z');
          return `<button type="button" class="day-btn${open ? '' : ' is-closed'}" data-date="${d}" aria-pressed="${d === f.date.value}">
            <span class="day-dow">${i === 0 ? 'Today' : esc(new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'short' }).format(dt))}</span>
            <span class="day-num tnum">${dt.getUTCDate()}</span>
            <span class="day-open">${open ? `${open} open` : 'Closed'}</span></button>`;
        }).join('');
        if (!pickedDay && strip.querySelector(`.day-btn[data-date="${f.date.value}"]`)?.classList.contains('is-closed')) {
          const first = strip.querySelector('.day-btn:not(.is-closed)');
          if (first) { f.date.value = first.dataset.date; Pickers.refresh(f.date); markDay(); loadSlots(); }
        }
      } catch (e) { strip.innerHTML = `<p class="field-error">${esc(MS.errorMessage(e))}</p>`; }
    }
    const markDay = () => document.querySelectorAll('#s-days .day-btn').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.date === f.date.value)));

    // keep: a time already chosen, picked again when it is still open (after the time zone changes).
    async function loadSlots(keep = null) {
      chosen = null; summary();
      const req = ++slotsReq;
      const box = document.getElementById('s-slots');
      const date = f.date.value;
      if (!date) { box.innerHTML = '<p class="hint">Choose a date.</p>'; return; }
      box.innerHTML = `<div class="slot-pick sk-soft" aria-hidden="true">${'<div class="sk sk-time"></div>'.repeat(8)}</div>`;
      try {
        const r = await api('GET', `/api/admin/availability?typeId=${f.typeId.value}&from=${date}&to=${date}&tz=${encodeURIComponent(viewTz())}`);
        if (req !== slotsReq) return;
        const slots = (r.days[date] || []).filter(s => Date.parse(s) > Date.now());
        box.innerHTML = slots.length
          ? `<div class="slot-pick" role="group">${slots.map(s => `<button type="button" class="time-btn" data-time="${s}" aria-pressed="${s === keep}">${esc(fmtView(s))}</button>`).join('')}</div>`
          : '<p class="hint">No open times on this day.</p>';
        if (keep && slots.includes(keep)) { chosen = keep; summary(); }
      } catch (e) { if (req === slotsReq) box.innerHTML = `<p class="field-error">${esc(MS.errorMessage(e))}</p>`; }
    }
    document.getElementById('s-days').addEventListener('click', e => {
      const b = e.target.closest('.day-btn'); if (!b) return;
      pickedDay = true;
      f.date.value = b.dataset.date; Pickers.refresh(f.date); markDay(); loadSlots();
    });
    document.getElementById('s-slots').addEventListener('click', e => {
      const b = e.target.closest('.time-btn'); if (!b) return;
      chosen = b.dataset.time;
      f.querySelectorAll('#s-slots .time-btn').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
      summary();
    });
    f.date.addEventListener('change', () => { pickedDay = true; markDay(); loadSlots(); });
    // Meeting type: the link's own to start with (Google Meet for a "Client chooses" link). In person shows
    // the address, the link's to start with, editable for this one meeting.
    const locField = document.getElementById('s-location-field');
    const formatOf = () => f.querySelector('input[name=format]:checked')?.value || 'meet';
    const showLocation = () => { locField.hidden = formatOf() !== 'in_person'; };
    function applyTypeFormat() {
      const t = typeOf();
      f.querySelector(`input[name=format][value="${t.format === 'in_person' ? 'in_person' : 'meet'}"]`).checked = true;
      f.location.value = t.address || '';
      showLocation();
    }
    f.querySelectorAll('input[name=format]').forEach(r => r.addEventListener('change', () => { showLocation(); if (formatOf() === 'in_person' && !f.location.value) f.location.focus(); }));
    applyTypeFormat();
    f.typeId.addEventListener('change', () => { applyTypeFormat(); loadDays(); loadSlots(); });
    // Another client time zone: days and times again in that zone. A time already picked stays picked,
    // on the day it falls on there.
    f.timezone.addEventListener('change', () => {
      const keep = chosen;
      document.getElementById('s-tz-name').textContent = zone(viewTz());
      f.date.dataset.min = todayView();
      if (keep) f.date.value = dateKeyView(keep);
      else if (f.date.value < todayView()) f.date.value = todayView();
      Pickers.refresh(f.date);
      loadDays(); loadSlots(keep);
    });
    loadDays(); loadSlots();
    f.addEventListener('submit', async e => {
      e.preventDefault();
      document.getElementById('s-err').textContent = '';
      const start = chosen;
      const errs = {};
      if (!f.date.value) errs.date = 'Choose a date.';
      if (!start) errs.start = 'Choose an open time.';
      if (!f.name.value.trim()) errs.name = 'Enter the client name.';
      if (f.email.value.trim() && !EMAIL_OK.test(f.email.value.trim())) errs.email = 'Enter a valid email address, or leave it blank.';
      // An email still typed in Co-hosts counts, as Google Calendar does with a typed guest.
      if (coInput.value.trim() && !addCohosts(coInput.value)) errs.cohosts = coErr.textContent;
      if (Object.keys(errs).length) return MS.showFieldErrors(f, errs);
      MS.showFieldErrors(f, {});
      const done = busy(f.querySelector('button[type=submit]'), 'Scheduling…');
      try {
        const b = await api('POST', '/api/admin/bookings', { typeId: +f.typeId.value, start, name: f.name.value, email: f.email.value, notes: f.notes.value, timezone: f.timezone.value, cohosts,
          format: formatOf(), location: formatOf() === 'in_person' ? f.location.value : undefined });
        const coText = esc(b.cohosts.join(', '));
        done();
        document.getElementById('s-result').innerHTML = `<div class="notice notice-ok block reveal" role="status">
          Scheduled ${esc(b.title)} with ${esc(b.clientName)} on ${esc(MS.fmtDate(b.start, hostTz()))} at ${esc(fmtHost(b.start))}${b.clientTimezone !== hostTz() ? ` your time (${esc(MS.fmtTime(b.start, b.clientTimezone))} for the client, ${esc(zone(b.clientTimezone))})` : ''}.
          ${b.format === 'in_person' ? (b.location ? `In person at ${esc(b.location)}.` : 'In person, with no address yet: send it to the client.')
            : b.meetLink ? `Meet link: <a href="${esc(b.meetLink)}" target="_blank" rel="noopener">${esc(b.meetLink)}</a>.` : 'Simulation mode: no Meet link was created.'}
          ${b.clientEmail ? `The confirmation email is on its way to ${esc(b.clientEmail)}.` : 'No client email was given, so the client was not emailed.'}
          ${!b.cohosts.length ? '' : !overview.googleConnected ? `Co-hosts saved (${coText}); simulation mode sends them no invitation.`
            : overview.sendInvites ? `Google is sending the invitation to ${coText}.` : `Co-hosts added to the Calendar event, not emailed: ${coText}.`}
          <a href="#bookings">See it in Bookings</a>.</div>
          ${waBlock(b)}`;
        f.name.value = ''; f.email.value = ''; f.notes.value = ''; notesCount(); submitLabel();
        // The co-hosts just invited head the suggestions, as GET /api/admin/cohosts would now list them.
        recent = [...new Set([...b.cohosts, ...recent])];
        cohosts.length = 0; coInput.value = ''; drawCohosts(); sync(); applyTypeFormat();
        loadDays(); loadSlots();
      } catch (err) {
        done();
        if (err.fields) return MS.showFieldErrors(f, err.fields);
        document.getElementById('s-err').textContent = MS.errorMessage(err);
        if (err.status === 409) { loadDays(); loadSlots(); }
      }
    });
  }

  // ---------- Availability ----------
  async function availabilityView(main, { h = 'h1', hours: preHours, overrides: preOverrides } = {}) {
    const h2 = h === 'h1' ? 'h2' : 'h3';
    const [hours, overrides] = preHours && preOverrides ? [preHours, preOverrides]
      : await Promise.all([api('GET', '/api/admin/weekly-hours'), api('GET', '/api/admin/overrides')]);
    main.innerHTML = `
      <${h}>Availability</${h}>

      <section class="block" aria-labelledby="wk-title">
        <${h2} id="wk-title">Weekly hours</${h2}>
        <form class="box week-box" id="week" novalidate>
          <ul class="week">${DAYS.map(([n, name]) => {
            const r = hours.filter(h => h.weekday === n);
            const cap = (overview.settings.daily_limits || {})[n];
            return `<li data-day="${n}">
              <label class="check"><input type="checkbox" ${r.length ? 'checked' : ''} data-act="toggle-day"> ${name}</label>
              <div><div class="ranges">${r.length ? r.map(x => rangeRow(x.start, x.end)).join('') : '<p class="closed">Unavailable</p>'}</div>
                <button type="button" class="linklike gap-top" data-act="add-range" ${r.length ? '' : 'hidden'}>Add hours</button></div>
              <div class="day-limit" ${r.length ? '' : 'hidden'}><label for="lim-${n}">Meetings per day</label>
                <input id="lim-${n}" type="number" inputmode="numeric" min="1" max="100" step="1" placeholder="No limit" value="${cap ?? ''}" data-k="limit" aria-describedby="lim-hint"></div>
            </li>`; }).join('')}</ul>
          <p class="week-hint" id="lim-hint">Meetings per day: once a day has that many bookings, clients see no more times on it. Blank means no limit.</p>
          <p class="gap-top"><button type="button" class="linklike" data-act="copy-monday">Copy Monday's hours to Tuesday to Friday</button></p>
          <div class="notice notice-error gap-top" role="alert" id="wk-err"></div>
          <div class="form-actions"><button class="btn" type="submit">Save weekly hours</button></div>
        </form>
      </section>

      <section class="block" aria-labelledby="ov-title">
        <${h2} id="ov-title">Specific dates</${h2}>
        <div class="ov-grid">
        <form class="box narrow" id="ov" novalidate>
          <div class="field"><span class="label" id="ov-date-label">Date</span>${Pickers.dateField({ id: 'ov-date', name: 'date', min: MS.todayIn(hostTz()), labelId: 'ov-date-label' })}<span class="field-error" data-error-for="date"></span></div>
          <fieldset class="field plain-fieldset"><legend class="label">On this date</legend>
            <div class="radio-row">
              <label><input type="radio" name="mode" value="hours" checked> Available at these hours</label>
              <label><input type="radio" name="mode" value="blocked"> Unavailable all day</label>
            </div>
            <div id="ov-ranges"><div class="ranges">${rangeRow()}</div><button type="button" class="linklike gap-top" data-act="add-range">Add hours</button></div>
          </fieldset>
          <div class="notice notice-error gap-top" role="alert" id="ov-err"></div>
          <div class="form-actions"><button class="btn" type="submit">Save date</button></div>
        </form>
        ${overrides.length ? `<ul class="rows list-card">${overrides.map(o => `
          <li><div class="range spread">
            <div><strong>${esc(MS.fmtDateStr(o.date, { year: 'numeric' }))}</strong>
              <p class="row-meta tnum">${o.blocked ? 'Unavailable all day' : esc(o.ranges.map(r => `${Pickers.timeLabel(r.start)} to ${Pickers.timeLabel(r.end)}`).join(', '))}</p></div>
            <button type="button" class="btn btn-quiet btn-small" data-rm-date="${o.date}">Remove</button></div></li>`).join('')}</ul>`
          : '<div class="empty">No specific dates.</div>'}
        </div>
      </section>`;

    const week = document.getElementById('week');
    week.addEventListener('click', e => {
      if (e.target.dataset.act === 'copy-monday') {
        const mon = readRanges(week.querySelector('li[data-day="1"]'));
        const monCap = week.querySelector('#lim-1').value;
        for (const n of [2, 3, 4, 5]) {
          const li = week.querySelector(`li[data-day="${n}"]`);
          li.querySelector('[data-act=toggle-day]').checked = mon.length > 0;
          li.querySelector('.ranges').innerHTML = mon.length ? mon.map(r => rangeRow(r.start, r.end)).join('') : '<p class="closed">Unavailable</p>';
          li.querySelector('[data-act=add-range]').hidden = !mon.length;
          li.querySelector('.day-limit').hidden = !mon.length;
          li.querySelector('[data-k=limit]').value = monCap;
        }
        toast('Copied. Save weekly hours to keep it.');
        return;
      }
      const li = e.target.closest('li[data-day]');
      if (e.target.dataset.act === 'add-range') { li.querySelector('.ranges').insertAdjacentHTML('beforeend', rangeRow('13:00', '17:00')); li.querySelector('.range:last-child .picker-btn').focus(); }
      if (e.target.dataset.act === 'rm-range') {
        const ranges = li.querySelector('.ranges');
        e.target.closest('.range').remove();
        if (!ranges.querySelector('.range')) { ranges.innerHTML = '<p class="closed">Unavailable</p>'; li.querySelector('[data-act=toggle-day]').checked = false; li.querySelector('[data-act=add-range]').hidden = true; li.querySelector('.day-limit').hidden = true; }
      }
    });
    week.addEventListener('change', e => {
      if (e.target.dataset.act !== 'toggle-day') return;
      const li = e.target.closest('li');
      li.querySelector('.ranges').innerHTML = e.target.checked ? rangeRow() : '<p class="closed">Unavailable</p>';
      li.querySelector('[data-act=add-range]').hidden = !e.target.checked;
      li.querySelector('.day-limit').hidden = !e.target.checked;
    });
    week.addEventListener('submit', async e => {
      e.preventDefault();
      const hoursOut = [], limits = {};
      const err = document.getElementById('wk-err'); err.textContent = '';
      for (const li of week.querySelectorAll('li[data-day]')) {
        const ranges = readRanges(li), input = li.querySelector('[data-k=limit]'), v = input.value.trim();
        for (const r of ranges) hoursOut.push({ weekday: +li.dataset.day, ...r });
        const bad = ranges.length > 0 && v !== '' && !(Number.isInteger(+v) && +v >= 1 && +v <= 100);
        input.setAttribute('aria-invalid', String(bad));
        if (bad) { err.textContent = 'Meetings per day must be a whole number from 1 to 100, or left blank for no limit.'; input.focus(); return; }
        limits[li.dataset.day] = ranges.length && v !== '' ? +v : null;
      }
      const done = busy(week.querySelector('button[type=submit]'), 'Saving…');
      try {
        const r = await api('PUT', '/api/admin/weekly-hours', { hours: hoursOut, limits });
        overview.settings.daily_limits = r.limits;
        done(); toast('Weekly hours saved.');
      } catch (x) { done(); err.textContent = MS.errorMessage(x); }
    });

    const ov = document.getElementById('ov');
    ov.addEventListener('change', e => { if (e.target.name === 'mode') document.getElementById('ov-ranges').hidden = e.target.value === 'blocked'; });
    ov.addEventListener('click', e => {
      if (e.target.dataset.act === 'add-range') ov.querySelector('.ranges').insertAdjacentHTML('beforeend', rangeRow('13:00', '17:00'));
      if (e.target.dataset.act === 'rm-range' && ov.querySelectorAll('.range').length > 1) e.target.closest('.range').remove();
    });
    ov.addEventListener('submit', async e => {
      e.preventDefault();
      const err = document.getElementById('ov-err'); err.textContent = '';
      if (!ov.date.value) return MS.showFieldErrors(ov, { date: 'Choose a date.' });
      MS.showFieldErrors(ov, {});
      const blocked = ov.mode.value === 'blocked';
      const done = busy(ov.querySelector('button[type=submit]'), 'Saving…');
      try { await api('PUT', `/api/admin/overrides/${ov.date.value}`, blocked ? { blocked: true } : { ranges: readRanges(ov) }); toast('Date saved.'); route(); }
      catch (x) { done(); err.textContent = MS.errorMessage(x); }
    });
    main.querySelectorAll('[data-rm-date]').forEach(b => b.addEventListener('click', async () => {
      const ok = await confirmDialog({ title: `Remove ${MS.fmtDateStr(b.dataset.rmDate, { year: 'numeric' })}?`, body: 'The special hours for this date are removed and your weekly hours apply to it again.', yes: 'Remove date', no: 'Keep it' });
      if (!ok) return;
      const done = busy(b, 'Removing…');
      try { await api('DELETE', `/api/admin/overrides/${b.dataset.rmDate}`); toast('Date removed. Weekly hours apply again.'); route(); }
      catch (x) { done(); toastError(x); }
    }));
  }

  // ---------- Meeting links ----------
  // Mirrors slugify in src/server.js: what the server makes of the Link ending (or of the Name when it is blank).
  const slugify = s => String(s).toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
  // Under Link ending: the link clients will get, following the Name and Link ending fields as they are typed.
  // An existing link keeps its private code; a new one gets its code when it is saved.
  function wireLinkPreview(form, t) {
    const out = form.querySelector('[data-link-preview]');
    const key = t?.slug?.split('-').pop();
    const base = overview.clientBaseUrl.replace(/^https?:\/\//, '');
    const draw = () => {
      const ending = slugify(form.slug.value || form.title.value);
      out.textContent = !ending ? 'Use letters and numbers.'
        : key ? `Clients get ${base}/${ending}-${key}. Links you sent before keep working.`
        : `Clients get ${base}/${ending}- and a private code, added when you save.`;
    };
    form.title.addEventListener('input', draw);
    form.slug.addEventListener('input', draw);
    draw();
  }
  // The link form: its link preview, and the Address field shown while the meeting type is not Google Meet.
  function wireTypeForm(form, t) {
    wireLinkPreview(form, t);
    const addr = form.querySelector('[data-address-field]');
    form.format.addEventListener('change', () => {
      addr.hidden = form.format.value === 'meet';
      if (!addr.hidden && !form.address.value) form.address.focus();
    });
  }
  function typeForm(t = {}) {
    const id = t.id || 'new';
    return `<form class="inline-form" data-type-form="${id}" novalidate>
      <div class="grid-2">
        <div class="field"><label for="tf-title-${id}">Name</label><input id="tf-title-${id}" name="title" type="text" maxlength="80" value="${esc(t.title || '')}" required><span class="field-error" data-error-for="title"></span></div>
        <div class="field"><label for="tf-slug-${id}">Link ending</label><input id="tf-slug-${id}" name="slug" type="text" maxlength="60" value="${esc(t.linkName || '')}" placeholder="made from the name" aria-describedby="tf-slug-hint-${id}"><span class="hint" id="tf-slug-hint-${id}" data-link-preview aria-live="polite"></span><span class="field-error" data-error-for="slug"></span></div>
        <div class="field"><label for="tf-dur-${id}">Length (minutes)</label><input id="tf-dur-${id}" name="durationMin" type="number" min="5" max="480" step="5" value="${t.durationMin || 30}" required><span class="field-error" data-error-for="durationMin"></span></div>
        <div class="field"><label for="tf-buf-${id}">Gap before and after (minutes)</label><input id="tf-buf-${id}" name="bufferMin" type="number" min="0" max="240" step="5" value="${t.bufferMin ?? 10}"><span class="field-error" data-error-for="bufferMin"></span></div>
      </div>
      <div class="grid-2">
        <div class="field"><label for="tf-format-${id}">Meeting type</label>
          <select id="tf-format-${id}" name="format">${Object.entries({ meet: 'Google Meet', in_person: 'In person', choice: 'Client chooses' })
            .map(([v, l]) => `<option value="${v}"${(t.format || 'choice') === v ? ' selected' : ''}>${l}</option>`).join('')}</select>
          <span class="field-error" data-error-for="format"></span></div>
        <div class="field" data-address-field${(t.format || 'choice') === 'meet' ? ' hidden' : ''}><label for="tf-addr-${id}">Address <span class="hint">(optional)</span></label>
          <input id="tf-addr-${id}" name="address" type="text" maxlength="300" value="${esc(t.address || '')}" placeholder="Leave blank to email it to each client yourself">
          <span class="field-error" data-error-for="address"></span></div>
      </div>
      <div class="field"><label for="tf-desc-${id}">Description shown to clients</label><textarea id="tf-desc-${id}" name="description" maxlength="500">${esc(t.description || '')}</textarea></div>
      <div class="notice notice-error gap-top" role="alert" data-err></div>
      <div class="form-actions"><button class="btn btn-small" type="submit">${t.id ? 'Save changes' : 'Create meeting type'}</button><button class="btn btn-quiet btn-small" type="button" data-act="close">Cancel</button></div>
    </form>`;
  }

  function sendForm(t) {
    return `<form class="inline-form" data-send-form="${t.id}" novalidate>
      <div class="grid-2">
        <div class="field"><label for="sf-email-${t.id}">Client email</label><input id="sf-email-${t.id}" name="email" type="email" required><span class="field-error" data-error-for="email"></span></div>
        <div class="field"><label for="sf-name-${t.id}">Client name <span class="hint">(optional)</span></label><input id="sf-name-${t.id}" name="name" type="text" maxlength="100"></div>
      </div>
      <div class="field"><label for="sf-msg-${t.id}">Message <span class="hint">(optional, replaces the default line)</span></label><textarea id="sf-msg-${t.id}" name="message" maxlength="1000"></textarea></div>
      <div class="notice notice-error gap-top" role="alert" data-err></div>
      <div class="form-actions"><button class="btn btn-small" type="submit">Send booking link</button><button class="btn btn-quiet btn-small" type="button" data-act="close">Cancel</button></div>
    </form>`;
  }

  async function linksView(main, { h = 'h1', types: preloaded } = {}) {
    const types = preloaded || await api('GET', '/api/admin/types');
    main.innerHTML = `<div id="links-view">
      <${h}>Booking links</${h}>
      <ul class="type-list block">${types.map(t => `
        <li class="box type-card${t.active ? '' : ' is-off'}" data-type="${t.id}">
          <div class="type-head">
            <span class="type-icon">${ICON.clock}</span>
            <div class="type-head-text">
              <p class="type-title">${esc(t.title)}</p>
              <p class="type-meta">${t.durationMin} min${t.bufferMin ? `<span class="sep">${t.bufferMin} min gap</span>` : ''}<span class="sep">${FORMAT_LABEL[t.format] || FORMAT_LABEL.meet}</span>${t.isDefault ? '<span class="tag accent" title="Schedule a meeting starts on this one">Default</span>' : ''}${t.active ? '' : '<span class="tag">Off</span>'}</p>
            </div>
            <button type="button" class="switch" role="switch" aria-checked="${t.active}" aria-label="Link on" title="${t.active ? 'Turn off' : 'Turn on'}" data-act="toggle"></button>
          </div>
          <div class="link-field">
            <label class="sr-only" for="url-${t.id}">Booking link</label>
            <input id="url-${t.id}" type="text" readonly value="${esc(t.url.replace(/^https?:\/\//, ''))}">
            <button type="button" class="icon-btn" data-act="copy" aria-label="Copy link" title="Copy link">${ICON.copy}</button>
            ${t.active ? `<a class="icon-btn" href="${esc(t.url)}" target="_blank" rel="noopener" aria-label="Open booking page" title="Open booking page">${ICON.open}</a>` : ''}
          </div>
          <div class="type-actions">
            ${t.active ? `<button type="button" class="btn btn-small" data-act="send">${ICON.mail}Email link</button>` : ''}
            <span class="type-actions-end">
              ${t.active && !t.isDefault ? `<button type="button" class="btn btn-quiet btn-small" data-act="default" title="Schedule a meeting starts on this one">Make default</button>` : ''}
              <button type="button" class="btn btn-quiet btn-small" data-act="edit">${ICON.edit}Edit</button>
              ${t.deletable ? `<button type="button" class="icon-btn icon-btn-danger" data-act="delete" aria-label="Delete link" title="Delete link">${ICON.trash}</button>` : ''}
            </span>
          </div>
          <div data-slot></div>
        </li>`).join('')}
        <li class="type-add"><button type="button" class="type-add-btn" id="new-type"><span aria-hidden="true">+</span>New meeting type</button></li></ul>
      <div id="new-slot"></div></div>`;

    const byId = id => types.find(t => t.id === +id);
    async function saveType(form, t) {
      const body = { title: form.title.value, slug: form.slug.value, durationMin: +form.durationMin.value, bufferMin: +form.bufferMin.value, description: form.description.value,
        format: form.format.value, address: form.address.value, active: t ? t.active : true };
      const done = busy(form.querySelector('button[type=submit]'), 'Saving…');
      try { await api(t ? 'PUT' : 'POST', t ? `/api/admin/types/${t.id}` : '/api/admin/types', body); toast(t ? 'Meeting type saved.' : 'Meeting type created.'); route(); }
      catch (e) { done(); if (e.fields) MS.showFieldErrors(form, e.fields); form.querySelector('[data-err]').textContent = e.fields ? '' : e.message; }
    }

    document.getElementById('links-view').addEventListener('click', async e => {
      const btn = e.target.closest('[data-act]'); if (!btn) return;
      const act = btn.dataset.act;
      const li = btn.closest('li[data-type]');
      if (act === 'close') { btn.closest('form').remove(); return; }
      if (!li) return;
      const t = byId(li.dataset.type);
      if (!t) { route(); return; }
      if (act === 'copy') {
        const input = li.querySelector('input[readonly]');
        try {
          await navigator.clipboard.writeText(t.url); toast('Link copied.');
          // The icon turns into a check for a moment (.is-done in admin.css).
          btn.innerHTML = MS.check(); btn.classList.add('is-done');
          setTimeout(() => { btn.innerHTML = ICON.copy; btn.classList.remove('is-done'); }, 1600);
        }
        catch { input.value = t.url; input.select(); toast('Press Ctrl+C to copy the selected link.'); }
      }
      if (act === 'edit' || act === 'send') {
        const slot = li.querySelector('[data-slot]');
        slot.innerHTML = act === 'edit' ? typeForm(t) : sendForm(t);
        const form = slot.querySelector('form'); form.querySelector('input').focus();
        if (act === 'edit') wireTypeForm(form, t);
        form.addEventListener('submit', async ev => {
          ev.preventDefault();
          if (act === 'edit') return saveType(form, t);
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email.value.trim())) return MS.showFieldErrors(form, { email: 'Enter a valid email address.' });
          const done = busy(form.querySelector('button[type=submit]'), 'Sending…');
          try {
            const r = await api('POST', `/api/admin/types/${t.id}/send-link`, { email: form.email.value, name: form.name.value, message: form.message.value });
            if (r.status === 'sent') { toast(r.simulated ? 'Simulation mode: email logged, not sent.' : `Link sent to ${form.email.value}.`); form.remove(); }
            else { done(); form.querySelector('[data-err]').textContent = `Gmail did not accept the email: ${r.error || 'unknown error'}. It will retry automatically; see Email activity.`; }
          } catch (x) { done(); form.querySelector('[data-err]').textContent = MS.errorMessage(x); }
        });
      }
      if (act === 'toggle') {
        if (t.active && !await confirmDialog({ title: `Turn off "${t.title}"?`, body: 'Clients who open this link see a not-active message and cannot book until you turn it on again.', yes: 'Turn off', no: 'Keep it on' })) return;
        btn.disabled = true; btn.setAttribute('aria-busy', 'true');
        try { await api('PUT', `/api/admin/types/${t.id}`, { ...t, active: !t.active }); toast(t.active ? 'Turned off. The link now shows a not-active message.' : 'Turned on.'); route(); }
        catch (x) { btn.disabled = false; btn.removeAttribute('aria-busy'); toastError(x); }
      }
      if (act === 'default') {
        if (!await confirmDialog({ title: `Make "${t.title}" the default?`, body: 'Schedule a meeting starts on it. You can still pick another meeting there.', yes: 'Make default', no: 'Cancel', danger: false })) return;
        const done = busy(btn, 'Saving…');
        try { await api('PUT', `/api/admin/types/${t.id}/default`); toast(`"${t.title}" is now the default meeting.`); route(); }
        catch (x) { done(); toastError(x); }
      }
      if (act === 'delete') {
        const ok = await confirmDialog({ title: `Delete "${t.title}"?`, body: 'The link stops working at once and leaves this list. Meetings already booked through it stay booked and keep their history.', yes: 'Delete link', no: 'Keep it' });
        if (!ok) return;
        btn.disabled = true; btn.setAttribute('aria-busy', 'true');
        const done = () => { btn.disabled = false; btn.removeAttribute('aria-busy'); };
        try { await api('DELETE', `/api/admin/types/${t.id}`); toast('Booking link deleted.'); route(); }
        catch (x) { done(); toastError(x); }
      }
    });
    document.getElementById('new-type').addEventListener('click', () => {
      const slot = document.getElementById('new-slot');
      slot.innerHTML = typeForm();
      const form = slot.querySelector('form'); form.querySelector('input').focus();
      wireTypeForm(form, null);
      form.addEventListener('submit', ev => { ev.preventDefault(); saveType(form, null); });
    });
  }

  // ---------- Emails ----------
  const KIND = { client_confirmation: 'Booking confirmation', client_reminder: 'Reminder', host_new_booking: 'New booking alert (admin)', client_cancelled: 'Cancellation (client)', host_cancelled: 'Cancellation alert (admin)', invite_link: 'Booking link' };
  async function emailsView(main) {
    const rows = await api('GET', '/api/admin/emails');
    const tag = n => n.status === 'sent' ? (n.simulated ? '<span class="tag warn">Simulated</span>' : '<span class="tag good">Sent</span>')
      : n.status === 'pending' ? `<span class="tag">Scheduled</span>${n.attempts ? ` <span class="tag warn">Retrying</span>` : ''}`
      : n.status === 'failed' ? '<span class="tag bad">Failed</span>' : '<span class="tag">Skipped</span>';
    main.innerHTML = `
      <h1>Email activity</h1>
      <p class="sub">Confirmations, reminders and alerts sent from your Gmail account. Scheduled reminders are listed first. Failed sends retry up to five times.</p>
      <p class="gap-top"><button type="button" class="btn btn-quiet btn-small" id="refresh">Refresh</button></p>
      ${rows.length ? `<div class="table-wrap"><table class="data">
        <thead><tr><th scope="col">Time</th><th scope="col">Type</th><th scope="col">To</th><th scope="col">Subject</th><th scope="col">Status</th></tr></thead>
        <tbody>${rows.map(n => `<tr>
          <td class="tnum">${esc(MS.fmtDate(n.sent_at || n.send_at, hostTz(), { weekday: 'short', month: 'short' }))}, ${esc(fmtHost(n.sent_at || n.send_at))}</td>
          <td>${esc(KIND[n.kind] || n.kind)}</td>
          <td>${esc(n.to_email)}</td>
          <td>${esc(n.subject || 'Written when sent')}</td>
          <td>${tag(n)}${n.last_error ? `<br><span class="row-meta">${esc(n.last_error)}</span>` : ''}</td></tr>`).join('')}
        </tbody></table></div>` : '<div class="empty"><strong>No emails yet.</strong>They appear here as soon as someone books or you send a link.</div>'}`;
    document.getElementById('refresh').onclick = route;
  }

  // ---------- Settings ----------
  function offsetRow(min) {
    const unit = min !== 0 && min % 1440 === 0 ? 1440 : min !== 0 && min % 60 === 0 ? 60 : 1;
    return `<div class="offset"><label class="sr-only">Amount</label><input type="number" min="0" max="10080" value="${min / unit}" aria-label="How long before">
      <select aria-label="Unit"><option value="1"${unit === 1 ? ' selected' : ''}>minutes</option><option value="60"${unit === 60 ? ' selected' : ''}>hours</option><option value="1440"${unit === 1440 ? ' selected' : ''}>days</option></select>
      <span class="row-meta">before</span><button type="button" class="btn btn-quiet btn-small" data-act="rm-off">Remove</button></div>`;
  }

  async function settingsView(main) {
    overview = await api('GET', '/api/admin/overview');
    const s = overview.settings;
    main.innerHTML = `
      <h1>Settings</h1>
      <form class="box block narrow" id="set" novalidate>
        <div class="field"><label for="st-tz">Your time zone</label><select id="st-tz" name="timezone">${MS.timeZoneOptions(s.timezone)}</select>
          <span class="hint">Availability hours are read in this zone. Clients see times in their own zone.</span><span class="field-error" data-error-for="timezone"></span></div>
        <div class="field"><label for="st-host">Your name</label><input id="st-host" name="host_name" type="text" maxlength="80" value="${esc(s.host_name)}" placeholder="${esc(overview.companyName)}">
          <span class="hint">Clients see it on your booking page and in their emails.</span><span class="field-error" data-error-for="host_name"></span></div>
        <div class="field"><label for="st-notify">Send new-booking alerts to</label><input id="st-notify" name="notify_email" type="email" value="${esc(s.notify_email)}" placeholder="you@yourcompany.com">
          <span class="hint">Leave blank to turn alerts off.</span><span class="field-error" data-error-for="notify_email"></span></div>
        <fieldset class="field plain-fieldset"><legend class="label">Reminder emails to the client</legend>
          <span class="hint">0 minutes sends one at the start time. Up to 5 reminders.</span>
          <div class="offsets" id="offsets">${s.reminder_offsets.map(offsetRow).join('')}</div>
          <p><button type="button" class="linklike" data-act="add-off">Add reminder</button></p>
          <span class="field-error" data-error-for="reminder_offsets"></span></fieldset>
        <div class="grid-2 gap-top">
          <div class="field"><label for="st-notice">Minimum notice (hours)</label><input id="st-notice" name="min_notice_min" type="number" min="0" max="336" step="0.5" value="${s.min_notice_min / 60}"><span class="field-error" data-error-for="min_notice_min"></span></div>
          <div class="field"><label for="st-window">Clients can book up to (days ahead)</label><input id="st-window" name="window_days" type="number" min="1" max="365" value="${s.window_days}"><span class="field-error" data-error-for="window_days"></span></div>
        </div>
        <div class="field"><label for="st-step">Offer a start time every</label>
          <select id="st-step" name="slot_interval_min">${[15, 20, 30, 45, 60].map(v => `<option value="${v}"${v === s.slot_interval_min ? ' selected' : ''}>${v} minutes</option>`).join('')}</select></div>
        <div class="notice notice-error gap-top" role="alert" id="st-err"></div>
        <div class="form-actions"><button class="btn" type="submit">Save settings</button></div>
      </form>
      ${googleSection(overview.google)}`;
    renderGoogleStatus();
    wireGoogleSection(overview.google);
    const f = document.getElementById('set');
    f.addEventListener('click', e => {
      if (e.target.dataset.act === 'add-off') { const o = document.getElementById('offsets'); if (o.children.length < 5) o.insertAdjacentHTML('beforeend', offsetRow(15)); }
      if (e.target.dataset.act === 'rm-off') e.target.closest('.offset').remove();
    });
    f.addEventListener('submit', async e => {
      e.preventDefault();
      document.getElementById('st-err').textContent = '';
      const offsets = [...f.querySelectorAll('.offset')].map(o => Math.round(+o.querySelector('input').value * +o.querySelector('select').value));
      const body = { timezone: f.timezone.value, host_name: f.host_name.value, notify_email: f.notify_email.value, reminder_offsets: offsets,
        min_notice_min: Math.round(+f.min_notice_min.value * 60), window_days: +f.window_days.value, slot_interval_min: +f.slot_interval_min.value };
      const done = busy(f.querySelector('button[type=submit]'), 'Saving…');
      try { await api('PUT', '/api/admin/settings', body); done(); toast('Settings saved. New reminder times apply to new bookings.'); overview = await api('GET', '/api/admin/overview'); }
      catch (x) { done(); if (x.fields) MS.showFieldErrors(f, x.fields); document.getElementById('st-err').textContent = MS.errorMessage(x); }
    });
  }

  // Coming back from Google (/auth/google/callback) through the portal page as /admin?google=<result>:
  // said once, then dropped from the address so a reload does not repeat it. On the Connect Google step
  // it is a notice; in the panel (after Change account or Reconnect) a toast.
  const GOOGLE_RESULT = {
    connected: 'Google connected.',
    'check-failed': 'Google connected, but the calendar check failed.',
    denied: 'Google sign-in cancelled.',
    expired: 'Google sign-in expired. Try again.',
    failed: 'Google did not connect. Try again.',
    partial: 'Allow all permissions and try again.',
    unverified: 'That Google account is not verified. Use another one.',
    'no-key': 'MEET_TOKEN_KEY is missing in the portal\'s backend/.env.',
    'no-client': 'MEET_GOOGLE_CLIENT_ID and MEET_GOOGLE_CLIENT_SECRET are missing in the portal\'s backend/.env.',
    taken: 'That Google account is used by another dashboard.',
  };
  const params = new URLSearchParams(location.search);
  const googleResult = params.get('google');
  // welcome=new: the first Connect Google just made this dashboard for that Google account;
  // welcome=back: that Google account already had this one. Said once too.
  const welcome = params.get('welcome');
  if (location.search) history.replaceState(null, '', MS.url(`/admin${location.hash}`));

  // Why the connected account cannot be used, in words (google.status().problem).
  const problemText = g => ({
    'no-token': `${g.account} was disconnected.`,
    'other-client': `MEET_GOOGLE_CLIENT_ID changed since ${g.account} was connected.`,
    unreadable: `The saved sign-in of ${g.account} cannot be read (MEET_TOKEN_KEY changed).`,
  }[g.problem] || '');

  // Step two after signing in: until a Google account is connected (once the client is in .env), the
  // panel shows only this. The server refuses everything else with code google_required meanwhile.
  function renderConnectStep() {
    const g = overview.google;
    // Only who is signed in: the Google status and the booking page wait for this step.
    document.getElementById('google-status').hidden = true;
    document.getElementById('who').textContent = overview.me.email || 'Google not connected yet';
    document.getElementById('view-booking').hidden = true;
    document.getElementById('top-status').hidden = false;
    const problems = [
      g.tokenKey ? null : GOOGLE_RESULT['no-key'],
      g.account ? problemText(g) : null,
      GOOGLE_RESULT[googleResult] && googleResult !== 'connected' ? GOOGLE_RESULT[googleResult] : null,
      g.setupError,
    ].filter((m, i, a) => m && a.indexOf(m) === i);
    const hint = g.account ? `?hint=${encodeURIComponent(g.account)}` : '';
    app.innerHTML = `
      <main id="main" class="signin-wrap">
        <div class="signin">
          <div class="signin-body">
            <div class="signin-intro">
              <h1>Connect Google</h1>
              <p>Connect your Google account to schedule meetings.</p>
            </div>
            ${problems.map(m => `<div class="notice notice-error gap-top" role="alert">${esc(m)}</div>`).join('')}
            <div class="form-actions signin-action"><a class="btn btn-block btn-google" id="connect-google" href="${MS.url(`/auth/google${hint}`)}" target="_top" aria-label="Continue with Google"><img src="${MS.url('/img/google-g.svg')}" alt="" width="24" height="24">Google</a></div>
            <p class="signin-note">Allow all permissions on Google's screen.</p>
          </div>
        </div>
      </main>`;
  }

  // Google account in Settings: which account holds the meetings and sends the emails, Change account and
  // Reconnect (both through /auth/google), Check connection and Disconnect. The client is in .env; the
  // client secret and the token never come to the browser.
  function googleSection(g) {
    const acc = g.account ? `<strong>${esc(g.account)}</strong>` : '';
    const state = !g.hasClient
      ? '<span class="tag warn">Not set up</span>Simulation mode: add MEET_GOOGLE_CLIENT_ID and MEET_GOOGLE_CLIENT_SECRET to the portal\'s backend/.env.'
      : g.authError ? `<span class="tag bad">Needs reconnecting</span>Google refuses the saved sign-in of ${acc}.`
      : `<span class="tag good">Connected</span>Meetings and emails use ${acc}.`;
    const problems = [g.authError, g.setupError].filter((m, i, a) => m && a.indexOf(m) === i);
    const actions = g.hasClient ? [
      g.authError ? `<a class="btn" href="${MS.url(`/auth/google?hint=${encodeURIComponent(g.account)}`)}" target="_top">Reconnect</a>` : '',
      `<a class="btn btn-quiet" href="${MS.url('/auth/google')}" target="_top">Change account</a>`,
      g.connected ? '<button type="button" class="btn btn-quiet" data-act="g-check">Check connection</button>' : '',
      g.tokenFrom === 'google' ? '<button type="button" class="btn btn-danger" data-act="g-disconnect">Disconnect</button>' : '',
    ].join('') : '';
    return `<section class="block box narrow" aria-labelledby="g-title" id="google">
        <h2 id="g-title">Google account</h2>
        <p class="g-state gap-top">${state}</p>
        ${problems.map(m => `<div class="notice notice-error gap-top" role="alert">${esc(m)}</div>`).join('')}
        ${actions ? `<div class="form-actions">${actions}</div>` : ''}
        <div class="field gap-top"><label for="g-redirect">Redirect URI for the Google OAuth client</label>
          <div class="link-row"><input id="g-redirect" type="text" readonly value="${esc(g.redirectUri)}"><button type="button" class="btn btn-quiet btn-small" data-act="g-copy">Copy</button></div></div>
        <p class="row-meta gap-top">Links for clients use ${esc(overview.clientBaseUrl)}.</p>
      </section>`;
  }

  function wireGoogleSection(g) {
    document.getElementById('google').addEventListener('click', async e => {
      const b = e.target.closest('button[data-act]'); if (!b) return;
      const act = b.dataset.act;
      if (act === 'g-copy') {
        const input = document.getElementById('g-redirect');
        try { await navigator.clipboard.writeText(input.value); toast('Redirect URI copied.'); }
        catch { input.select(); toast('Press Ctrl+C to copy the selected address.'); }
      }
      if (act === 'g-check') {
        const done = busy(b, 'Checking…');
        try { const r = await api('POST', '/api/admin/google/check'); toast(r.ok ? 'Google works: the calendar can be read.' : 'The check failed. See the message above.'); route(); }
        catch (x) { done(); toastError(x); }
      }
      if (act === 'g-disconnect') {
        if (!await confirmDialog({ title: 'Disconnect Google?', body: `Meetings and emails stop using ${g.account}. You will need to connect a Google account again before using the panel. Meetings already in Google Calendar stay there.`, yes: 'Disconnect', no: 'Stay connected' })) return;
        const done = busy(b, 'Disconnecting…');
        try { await api('POST', '/api/admin/google/disconnect'); location.reload(); }
        catch (x) { done(); toastError(x); }
      }
    });
  }

  const VIEWS = { home: homeView, bookings: bookingsView, activity: activityView, schedule: scheduleView, availability: availabilityView, links: linksView, emails: emailsView, settings: settingsView };

  async function boot() {
    try { overview = await api('GET', '/api/admin/overview'); }
    catch (e) {
      if (e.status === 401) return toSignIn();
      app.innerHTML = `<main id="main" class="signin-wrap">${MS.errorState(e, { title: e.retryable ? "Couldn't open Meetings" : undefined })}</main>`;
      app.querySelector('[data-act=retry]')?.addEventListener('click', () => location.reload());
      return;
    }
    if (overview.google.required) return renderConnectStep();
    renderShell();
    await route();
    if (welcome === 'new') toast(`Google connected. This dashboard is yours: ${overview.me.email}.`, 10000);
    else if (welcome === 'back') toast(`Welcome back. This is your dashboard: ${overview.me.email}.`, 6000);
    else if (GOOGLE_RESULT[googleResult]) toast(GOOGLE_RESULT[googleResult]);
  }

  // A new section takes the focus, except an address with a block ("#settings/google"), whose field has it.
  // "#instant" is an action, not a section: the address goes back to the section on screen (so the
  // next click changes the hash again) and the dialog opens over it.
  window.addEventListener('hashchange', e => {
    if (location.hash === '#instant') {
      history.replaceState(null, '', new URL(e.oldURL).hash || `${location.pathname}${location.search}`);
      if (overview && document.getElementById('main')?.classList.contains('panel')) instantDialog();
      return;
    }
    if (overview && document.getElementById('main')?.classList.contains('panel')) route().then(() => { if (!location.hash.includes('/')) document.getElementById('main')?.focus({ preventScroll: true }); });
  });
  // Offline: a bar at the top says so while it lasts (nothing can be saved meanwhile). Back online, the
  // section on screen is read again (or the panel starts, if it could not), and a snackbar says so.
  const netBar = document.createElement('div');
  netBar.className = 'net-banner'; netBar.setAttribute('role', 'status'); netBar.hidden = navigator.onLine !== false;
  netBar.textContent = "You're offline. Changes can't be saved until you're back online.";
  document.body.prepend(netBar);
  window.addEventListener('offline', () => { netBar.hidden = false; });
  window.addEventListener('online', () => {
    netBar.hidden = true;
    toast("You're back online.");
    if (!overview) boot();
    else if (document.getElementById('main')?.classList.contains('panel')) route();
  });
  // The last net: a failure nothing above caught still tells the person once, in plain words (the
  // details go to the console), instead of a button that silently does nothing.
  window.addEventListener('unhandledrejection', e => toastError(e.reason));
  window.addEventListener('error', e => { if (e.error) toastError(e.error); });
  boot();
})();
