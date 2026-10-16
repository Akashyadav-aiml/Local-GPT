'use strict';
// The reschedule link (/reschedule/<token>, sent in every client email). The booking calendar again, on
// the times this booking can move to: its booking link's hours, minimum notice and window, where its own
// time does not block it. Picking a time asks once, then moves the meeting; the Meet link (or the place
// of an in-person meeting) stays the same.
class Rescheduler extends Booker {
  availabilityUrl(from, to) {
    return `/api/public/bookings/${encodeURIComponent(this.opts.token)}/availability?from=${from}&to=${to}&tz=${encodeURIComponent(this.tz)}`;
  }

  // Instead of the booking form: the new time next to the current one, and one button.
  renderForm() {
    const { esc } = MS;
    const t = this.selectedTime, now = this.opts.booking.start;
    this.$('main').innerHTML = `
      <div class="booker-cal reveal" data-el="form">
        <div class="chosen">
          <div><p class="fine">New time</p>
            <strong class="tnum">${esc(MS.fmtDate(t, this.tz))}, ${esc(MS.fmtTime(t, this.tz))}</strong>
            <p class="fine">${this.type.durationMin} minutes, ${esc(this.tz.replace(/_/g, ' '))} time. Now ${esc(MS.fmtDate(now, this.tz))}, ${esc(MS.fmtTime(now, this.tz))}.</p></div>
          <button type="button" class="linklike" data-act="back">Change time</button>
        </div>
        <div class="notice notice-error" role="alert" data-el="formerr"></div>
        <div class="form-actions"><button class="btn" type="button" data-el="submit">Move meeting</button></div>
      </div>`;
    this.$('submit').focus();
    this.$('main').querySelector('[data-act=back]').addEventListener('click', () => { this.renderPicker(); this.$('times').querySelector(`[data-time="${t}"]`)?.focus(); });
    this.$('submit').addEventListener('click', () => this.move());
  }

  async move() {
    const btn = this.$('submit'), err = this.$('formerr');
    err.textContent = '';
    btn.disabled = true; btn.textContent = 'Moving…'; btn.setAttribute('aria-busy', 'true');
    try {
      const b = await MS.api('POST', `/api/public/bookings/${encodeURIComponent(this.opts.token)}/reschedule`, { start: this.selectedTime });
      this.renderDone(b);
    } catch (e) {
      btn.disabled = false; btn.textContent = 'Move meeting'; btn.removeAttribute('aria-busy');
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
        <h3><span class="done-icon">${MS.check()}</span>Your meeting is moved</h3>
        <dl>
          <dt>New time</dt><dd class="tnum">${esc(MS.fmtDate(b.start, this.tz))}, ${esc(MS.fmtTime(b.start, this.tz))} to ${esc(MS.fmtTime(b.end, this.tz))}<br><span class="fine">${esc(this.tz.replace(/_/g, ' '))} time</span></dd>
          ${b.format === 'in_person' ? `<dt>Where</dt><dd>${esc(b.location || `In person. ${MS.ADDRESS_TO_FOLLOW}`)}</dd>`
            : b.meetLink ? `<dt>Google Meet</dt><dd><a href="${esc(b.meetLink)}" target="_blank" rel="noopener">${esc(b.meetLink)}</a></dd>` : ''}
          <dt>Email</dt><dd>The new time is on its way to ${esc(b.clientEmail)}</dd>
        </dl>
        <p class="next">Need to change it? <a href="${esc(b.rescheduleUrl)}">Reschedule</a> or <a href="${esc(b.cancelUrl)}">cancel</a>.</p>
      </div>`;
    this.$('done').focus();
  }
}

(async () => {
  const root = document.getElementById('booker');
  const token = decodeURIComponent(location.pathname.split('/').filter(Boolean).at(-1) || '');
  const { esc } = MS;
  try {
    const [cfg, b] = await Promise.all([MS.api('GET', '/api/public/config'), MS.api('GET', `/api/public/bookings/${encodeURIComponent(token)}`)]);
    document.title = `Change the time of ${b.title} | ${cfg.companyName}`;
    if (b.status !== 'confirmed') {
      root.innerHTML = `<div class="page"><h1>This meeting is cancelled</h1><p>It can no longer be moved.</p><p class="gap-top"><a class="btn" href="${esc(b.bookUrl)}">Book a new time</a></p></div>`;
      return;
    }
    if (Date.parse(b.start) <= Date.now()) {
      root.innerHTML = `<div class="page"><h1>This meeting has started</h1><p>It can no longer be moved here.</p></div>`;
      return;
    }
    // One "type": this booking, with its own length. Times open in the zone the client booked in.
    new Rescheduler(root, {
      types: [{ id: 'move', slug: '', title: b.title, durationMin: b.durationMin, description: '', format: b.format, address: b.location }], slug: '',
      googleConnected: Boolean(b.meetLink) || cfg.googleConnected, hostName: b.hostName, company: cfg.companyName, tz: b.clientTimezone, token, booking: b,
    });
  } catch (e) {
    root.innerHTML = MS.errorState(e, { title: e.status === 404 ? 'Booking not found' : undefined });
    root.querySelector('[data-act=retry]')?.addEventListener('click', () => location.reload());
  }
})();
