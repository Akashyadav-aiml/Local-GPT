'use strict';
// The booking calendar on a booking link. Availability is only reachable through such a link, or through
// a booking's own reschedule link (reschedule.js extends this class: availabilityUrl, renderForm).
window.Booker = class Booker {
  constructor(root, opts) {
    const { types, slug, googleConnected, hostName = '', company = '', tz } = opts;
    this.opts = opts;
    this.root = root;
    this.types = types;
    this.type = types.find(t => t.slug === slug) || types[0];
    this.googleConnected = googleConnected;
    this.hostName = hostName;
    this.company = company;
    // A "Client chooses" link: 'meet' or 'in_person' once the client picks on the front panel or the form.
    this.format = null;
    this.tz = tz || MS.browserTz();
    const t = MS.todayIn(this.tz);
    this.month = { y: +t.slice(0, 4), m: +t.slice(5, 7) };
    this.days = {};
    this.lastBookable = null;
    this.selectedDate = null;
    this.selectedTime = null;
    this.loading = false;
    this.req = 0;
    this.renderShell();
    this.load();
  }

  renderShell() {
    const { esc } = MS;
    const multi = this.types.length > 1;
    this.root.innerHTML = `
      <div class="booker" aria-live="off">
        ${multi ? `<div class="type-picker" role="group" aria-label="Meeting type">${this.types.map(t =>
          `<button type="button" data-slug="${esc(t.slug)}" aria-pressed="${t.slug === this.type.slug}">${esc(t.title)}, ${t.durationMin} min</button>`).join('')}</div>` : ''}
        <div class="booker-head">
          <div class="booker-intro">
            ${this.hostName ? `<p class="booker-kicker">Meeting with ${esc(this.hostName)}${this.company && this.company.toLowerCase() !== this.hostName.toLowerCase() ? `, ${esc(this.company)}` : ''}</p>` : ''}
            <h2 class="booker-title" data-el="title"></h2>
            <ul class="booker-facts">
              <li>${MS.clock()}<span class="booker-meta" data-el="meta"></span></li>
              <li data-el="where"></li>
            </ul>
            <div class="booker-formats" data-el="formats" hidden></div>
            <p class="booker-desc" data-el="desc"></p>
          </div>
        </div>
        <div data-el="main"></div>
        <p class="sr-only" aria-live="polite" data-el="live"></p>
      </div>`;
    this.$ = name => this.root.querySelector(`[data-el="${name}"]`);
    // The front panel's Google Meet / In person buttons; the form's Meeting type follows the pick.
    this.$('formats').addEventListener('click', e => {
      const b = e.target.closest('button[data-format]'); if (!b) return;
      this.pickFormat(b.dataset.format);
    });
    if (multi) this.root.querySelector('.type-picker').addEventListener('click', e => {
      const b = e.target.closest('button[data-slug]'); if (!b) return;
      this.type = this.types.find(t => t.slug === b.dataset.slug);
      this.root.querySelectorAll('.type-picker button').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
      this.selectedDate = null; this.selectedTime = null; this.format = null;
      this.load();
    });
    this.renderPicker();
  }

  availabilityUrl(from, to) {
    return `/api/public/availability?type=${encodeURIComponent(this.type.slug)}&from=${from}&to=${to}&tz=${encodeURIComponent(this.tz)}`;
  }

  renderHead() {
    const t = this.type, { esc } = MS;
    this.$('title').textContent = t.title;
    this.$('meta').textContent = `${t.durationMin} minutes`;
    this.$('desc').textContent = t.description || '';
    this.$('desc').hidden = !t.description;
    // Where it happens: the link's format (src/bookings.js resolveFormat). A 'choice' link lets the client
    // pick on the front panel (and again in the form, where the pick is required). A link without an
    // address meets at the client's (clientAddress), which the form asks for.
    const choice = t.format === 'choice';
    const inPersonText = t.address || (t.clientAddress ? MS.ADDRESS_FROM_CLIENT : MS.ADDRESS_TO_FOLLOW);
    this.$('where').hidden = choice;
    this.$('where').innerHTML = t.format === 'in_person' ? `${MS.pin()}<span>In person${t.address ? `, ${esc(t.address)}` : t.clientAddress ? ', at your address' : ''}</span>`
      : choice ? '' : `${MS.videocam()}<span>Google Meet</span>`;
    const box = this.$('formats');
    box.hidden = !choice;
    box.innerHTML = !choice ? '' : `
      <p class="booker-formats-label" id="fmt-label-${t.id}">Meeting type</p>
      <div class="booker-formats-row" role="group" aria-labelledby="fmt-label-${t.id}">
        <button type="button" data-format="meet" aria-pressed="${this.format === 'meet'}">${MS.videocam()}<span>Google Meet</span></button>
        <button type="button" data-format="in_person" aria-pressed="${this.format === 'in_person'}">${MS.pin()}<span>In person</span></button>
      </div>
      ${this.format === 'in_person' ? `<p class="booker-formats-addr">${esc(inPersonText)}</p>` : ''}`;
  }

  // The form asks for the client's address: an in-person meeting on a link without one.
  needsAddress() {
    return Boolean(this.type.clientAddress) && (this.type.format === 'in_person' || (this.type.format === 'choice' && this.format === 'in_person'));
  }

  // The client's pick on a 'choice' link, kept in step between the front panel and the form.
  pickFormat(f) {
    if (f !== 'meet' && f !== 'in_person') return;
    this.format = f;
    this.renderHead();
    const form = this.$('form');
    if (!form) return;
    const radio = form.querySelector(`input[name=format][value="${f}"]`);
    if (radio) radio.checked = true;
    form.querySelectorAll('input[name=format]').forEach(x => x.removeAttribute('aria-invalid'));
    const err = form.querySelector('[data-error-for=format]');
    if (err) err.textContent = '';
    const addr = this.$('addr-field');
    if (addr) addr.hidden = !this.needsAddress();
  }

  renderPicker() {
    this.renderHead();
    this.$('main').innerHTML = `
      <h3 class="pick-title">Select a date and time</h3>
      <div class="booker-body">
        <div class="booker-cal">
          <div class="cal-head">
            <p class="cal-month" data-el="month" aria-live="polite"></p>
            <div class="cal-nav">
              <button type="button" class="icon-btn" data-el="prev" aria-label="Previous month">${MS.chevron('left')}</button>
              <button type="button" class="icon-btn" data-el="next" aria-label="Next month">${MS.chevron('right')}</button>
            </div>
          </div>
          <div class="cal-grid" data-el="grid" role="group" aria-label="Choose a date"></div>
          <div class="tz-row">
            <label for="tz-${this.type.id}">Times are shown in</label>
            <select id="tz-${this.type.id}" data-el="tz">${MS.timeZoneOptions(this.tz)}</select>
          </div>
        </div>
        <div class="booker-times" data-el="times"></div>
      </div>`;
    this.$('prev').addEventListener('click', () => this.shiftMonth(-1));
    this.$('next').addEventListener('click', () => this.shiftMonth(1));
    this.$('tz').addEventListener('change', e => { this.tz = e.target.value; this.selectedDate = null; this.selectedTime = null; this.load(); });
    this.$('grid').addEventListener('click', e => {
      const b = e.target.closest('button.cal-day.open'); if (!b) return;
      this.selectedDate = b.dataset.date; this.selectedTime = null;
      this.renderCalendar(); this.renderTimes();
      this.$('times').querySelector('.time-btn')?.focus();
    });
    this.$('times').addEventListener('click', e => {
      const t = e.target.closest('.time-btn');
      if (t) { this.selectedTime = t.dataset.time; this.renderForm(); return; }
      if (e.target.closest('[data-act=next-month]')) this.shiftMonth(1);
    });
    this.renderCalendar(); this.renderTimes();
  }

  monthKey(y = this.month.y, m = this.month.m) { return `${y}-${String(m).padStart(2, '0')}`; }

  shiftMonth(n) {
    let { y, m } = this.month; m += n;
    if (m > 12) { m = 1; y++; } if (m < 1) { m = 12; y--; }
    this.month = { y, m }; this.selectedDate = null; this.selectedTime = null;
    this.load();
  }

  async load() {
    const id = ++this.req;
    this.loading = true; this.error = null;
    this.renderHead();
    if (this.$('grid')) { this.renderCalendar(); this.renderTimes(); } else this.renderPicker();
    const last = new Date(Date.UTC(this.month.y, this.month.m, 0)).getUTCDate();
    const from = `${this.monthKey()}-01`, to = `${this.monthKey()}-${String(last).padStart(2, '0')}`;
    try {
      const r = await MS.api('GET', this.availabilityUrl(from, to));
      if (id !== this.req) return;
      this.days = r.days; this.lastBookable = r.lastBookableDate;
      if (!this.selectedDate || !this.days[this.selectedDate]) this.selectedDate = Object.keys(this.days).sort()[0] || null;
    } catch (e) {
      if (id !== this.req) return;
      this.days = {}; this.error = MS.errorMessage(e);
    }
    this.loading = false;
    this.renderCalendar(); this.renderTimes();
    const n = Object.keys(this.days).length;
    this.$('live').textContent = this.error ? this.error : `${n} ${n === 1 ? 'day has' : 'days have'} open times in ${this.$('month').textContent}.`;
  }

  renderCalendar() {
    const grid = this.$('grid'); if (!grid) return;
    const { y, m } = this.month;
    this.$('month').textContent = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(Date.UTC(y, m - 1, 15));
    const today = MS.todayIn(this.tz);
    this.$('prev').disabled = this.monthKey() <= today.slice(0, 7);
    const nextFirst = `${this.monthKey(m === 12 ? y + 1 : y, m === 12 ? 1 : m + 1)}-01`;
    this.$('next').disabled = Boolean(this.lastBookable && nextFirst > this.lastBookable) && !this.loading;
    const dows = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const first = (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7;
    const count = new Date(Date.UTC(y, m, 0)).getUTCDate();
    let html = dows.map(d => `<div class="cal-dow" aria-hidden="true">${d}</div>`).join('');
    html += '<div class="cal-day pad"></div>'.repeat(first);
    for (let d = 1; d <= count; d++) {
      const date = `${this.monthKey()}-${String(d).padStart(2, '0')}`;
      if (this.loading) { html += `<div class="sk sk-day" aria-hidden="true"></div>`; continue; }
      const open = Boolean(this.days[date]);
      const label = MS.fmtDateStr(date) + (open ? `, ${this.days[date].length} times available` : ', no times');
      html += `<button type="button" class="cal-day${open ? ' open' : ''}${date === today ? ' today' : ''}" data-date="${date}"
        ${open ? `aria-pressed="${date === this.selectedDate}"` : 'disabled'} aria-label="${MS.esc(label)}">${d}</button>`;
    }
    grid.innerHTML = html;
    grid.setAttribute('aria-busy', String(this.loading));
  }

  renderTimes() {
    const box = this.$('times'); if (!box) return;
    if (this.loading) {
      box.innerHTML = `<div class="sk sk-line sk-gap" aria-hidden="true"></div><div class="times-list" aria-hidden="true">${'<div class="sk sk-time"></div>'.repeat(8)}</div><p class="sr-only">Loading open times</p>`;
      return;
    }
    if (this.error) {
      box.innerHTML = `<div class="notice notice-error" role="alert">${MS.esc(this.error)}</div><p class="gap-top"><button type="button" class="btn btn-quiet btn-small" data-act="retry">Try again</button></p>`;
      box.querySelector('[data-act=retry]').addEventListener('click', () => this.load());
      return;
    }
    if (!this.selectedDate) {
      const monthName = this.$('month').textContent;
      const canNext = !this.$('next').disabled;
      box.innerHTML = `<div class="times-empty">
        <p class="times-head">No open times in ${MS.esc(monthName)}.</p>
        ${canNext ? `<p>The next month may have space.</p><button type="button" class="btn btn-quiet btn-small" data-act="next-month">Show next month</button>`
                  : `<p>Times open up to ${MS.esc(MS.fmtDateStr(this.lastBookable || MS.todayIn(this.tz), { weekday: undefined }))}. Check back soon for new dates.</p>`}
      </div>`;
      return;
    }
    const times = this.days[this.selectedDate] || [];
    box.innerHTML = `
      <p class="times-head">${MS.esc(MS.fmtDateStr(this.selectedDate))}</p>
      <div class="times-list" role="group" aria-label="Available start times">
        ${times.map(t => `<button type="button" class="time-btn" data-time="${t}" aria-pressed="${t === this.selectedTime}">${MS.esc(MS.fmtTime(t, this.tz))}</button>`).join('')}
      </div>`;
  }

  renderForm() {
    const { esc } = MS;
    const t = this.selectedTime;
    this.$('main').innerHTML = `
      <form class="booker-cal reveal" novalidate data-el="form">
        <div class="chosen">
          <div><strong class="tnum">${esc(MS.fmtDate(t, this.tz))}, ${esc(MS.fmtTime(t, this.tz))}</strong>
            <p class="fine">${this.type.durationMin} minutes, ${esc(this.tz.replace(/_/g, ' '))} time</p></div>
          <button type="button" class="linklike" data-act="back">Change time</button>
        </div>
        ${this.type.format === 'choice' ? `<fieldset class="format-pick">
          <legend>Meeting type</legend>
          <label class="format-opt"><input type="radio" name="format" value="meet"${this.format === 'meet' ? ' checked' : ''}>
            <span><strong>${MS.videocam()}Google Meet</strong><span class="fine">A video call. The link comes with your confirmation.</span></span></label>
          <label class="format-opt"><input type="radio" name="format" value="in_person"${this.format === 'in_person' ? ' checked' : ''}>
            <span><strong>${MS.pin()}In person</strong><span class="fine">${esc(this.type.address || (this.type.clientAddress ? 'We meet you at your address. Add it below.' : MS.ADDRESS_TO_FOLLOW))}</span></span></label>
          <span class="field-error" data-error-for="format"></span></fieldset>` : ''}
        ${this.type.clientAddress ? `<div class="field addr-field" data-el="addr-field"${this.needsAddress() ? '' : ' hidden'}>
          <label for="bk-location">Your address</label>
          <p class="fine" id="bk-location-hint">Where we should meet you. Type it, or find it on the map so we come to the exact place.</p>
          <textarea id="bk-location" name="location" rows="3" maxlength="300" autocomplete="street-address" aria-describedby="bk-location-hint"></textarea>
          <div class="addr-actions">
            <button type="button" class="btn btn-quiet btn-small" data-act="map" aria-expanded="false" aria-controls="bk-map-panel">${MS.pin()}Pick on map</button>
            <button type="button" class="btn btn-quiet btn-small" data-act="locate">${MS.locateIcon()}Use my location</button>
          </div>
          <p class="addr-status" data-el="addr-status" role="status"></p>
          <div class="addr-map-panel" id="bk-map-panel" data-el="addr-map" hidden>
            <div class="addr-search" data-el="addr-search">
              <input type="search" data-el="addr-q" aria-label="Search for a place or address" placeholder="Search for a place or address" maxlength="200" autocomplete="off" enterkeyhint="search">
              <button type="button" class="btn btn-small" data-act="search">Search</button>
            </div>
            <ul class="addr-results" data-el="addr-results" aria-live="polite"></ul>
            <div class="addr-map" data-el="map" role="application" aria-label="Map: tap or drag the pin to the meeting place"></div>
            <p class="fine">Tap the map or drag the pin to the exact place, such as your building's entrance.</p>
          </div>
          <span class="field-error" data-error-for="location"></span></div>` : ''}
        <div class="field"><label for="bk-name">Name</label>
          <input id="bk-name" name="name" type="text" autocomplete="name" required maxlength="100">
          <span class="field-error" data-error-for="name"></span></div>
        <div class="field"><label for="bk-email">Email</label>
          <input id="bk-email" name="email" type="email" autocomplete="email" required maxlength="200">
          <span class="field-error" data-error-for="email"></span></div>
        <div class="field"><label for="bk-notes">Reason</label>
          <textarea id="bk-notes" name="notes" required maxlength="1000"></textarea>
          <span class="field-error" data-error-for="notes"></span></div>
        <div class="notice notice-error" role="alert" data-el="formerr"></div>
        <div class="form-actions">
          <button class="btn" type="submit" data-el="submit">Book meeting</button>
        </div>
      </form>`;
    const form = this.$('form');
    // The count appears only close to the limit, so the form stays plain.
    MS.charCount(form.querySelector('#bk-notes'), { from: 900 });
    this.picker = this.type.clientAddress ? new PlacePicker(this.$('addr-field'), { typeSlug: this.type.slug, map: this.type.map }) : null;
    form.querySelector('#bk-name').focus();
    // Picking a meeting type clears its "choose one" error at once and updates the front panel.
    form.querySelectorAll('input[name=format]').forEach(r => r.addEventListener('change', () => this.pickFormat(r.value)));
    form.querySelector('[data-act=back]').addEventListener('click', () => { this.renderPicker(); this.$('times').querySelector(`[data-time="${t}"]`)?.focus(); });
    form.addEventListener('submit', e => { e.preventDefault(); this.submit(form); });
  }

  async submit(form) {
    const fd = new FormData(form);
    const btn = this.$('submit');
    const err = this.$('formerr');
    err.textContent = '';
    const local = {};
    if (!fd.get('name').trim()) local.name = 'Enter your name.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fd.get('email').trim())) local.email = 'Enter an email address like name@gmail.com.';
    if (!fd.get('notes').trim()) local.notes = 'Tell us the reason for the meeting.';
    if (this.type.format === 'choice' && !fd.get('format')) local.format = 'Choose Google Meet or in person.';
    const where = this.needsAddress() ? this.picker.value() : null;
    if (where && !where.location) local.location = 'Enter the address where we should meet you.';
    if (Object.keys(local).length) return MS.showFieldErrors(form, local);
    MS.showFieldErrors(form, {});
    btn.disabled = true; btn.textContent = 'Booking…'; btn.setAttribute('aria-busy', 'true');
    try {
      const b = await MS.api('POST', '/api/public/bookings', {
        type: this.type.slug, start: this.selectedTime, timezone: this.tz,
        name: fd.get('name'), email: fd.get('email'), notes: fd.get('notes'), format: fd.get('format') || undefined,
        ...(where ? { location: where.location, geo: where.geo || undefined } : {}),
      });
      this.renderDone(b);
    } catch (e) {
      btn.disabled = false; btn.textContent = 'Book meeting'; btn.removeAttribute('aria-busy');
      if (e.fields) return MS.showFieldErrors(form, e.fields);
      err.textContent = MS.errorMessage(e);
      if (e.status === 409) {
        err.innerHTML = `${MS.esc(MS.errorMessage(e))} <button type="button" class="linklike" data-act="pick">See open times</button>`;
        err.querySelector('[data-act=pick]').addEventListener('click', () => { this.selectedTime = null; this.renderPicker(); this.load(); });
      }
    }
  }

  renderDone(b) {
    const { esc } = MS;
    this.$('main').innerHTML = `
      <div class="done reveal" tabindex="-1" data-el="done">
        <h3><span class="done-icon">${MS.check()}</span>You are booked</h3>
        <dl>
          <dt>When</dt><dd class="tnum">${esc(MS.fmtDate(b.start, this.tz))}, ${esc(MS.fmtTime(b.start, this.tz))} to ${esc(MS.fmtTime(b.end, this.tz))}<br><span class="fine">${esc(this.tz.replace(/_/g, ' '))} time</span></dd>
          ${b.format === 'in_person'
            ? `<dt>Where</dt><dd>${b.location ? `${esc(b.location)}<br><a href="${esc(MS.mapsUrl(b.location, b.locationGeo))}" target="_blank" rel="noopener">Get directions</a>` : `In person. ${esc(MS.ADDRESS_TO_FOLLOW)}`}</dd>`
            : `<dt>Google Meet</dt><dd>${b.meetLink
              ? `<a href="${esc(b.meetLink)}" target="_blank" rel="noopener">${esc(b.meetLink)}</a>`
              : this.googleConnected
                ? `<span class="notice notice-info notice-inline">Google is still creating the Meet link. We will email it to you before the meeting.</span>`
                : `<span class="notice notice-info notice-inline">Simulation mode: Google is not connected on this server, so no Meet link was created.</span>`}</dd>`}
          <dt>Confirmation</dt><dd>Sent to ${esc(b.clientEmail)}</dd>
        </dl>
        <p class="next">Need to change it? <a href="${esc(b.rescheduleUrl)}">Reschedule</a> or <a href="${esc(b.cancelUrl)}">cancel</a>.</p>
      </div>`;
    this.$('done').focus();
  }
};
