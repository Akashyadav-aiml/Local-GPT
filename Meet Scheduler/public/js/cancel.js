'use strict';
(async () => {
  const root = document.getElementById('cancel-root');
  const token = decodeURIComponent(location.pathname.split('/').filter(Boolean).at(-1) || '');
  const { esc } = MS;
  let b;
  try { b = await MS.api('GET', `/api/public/bookings/${encodeURIComponent(token)}`); }
  catch (e) {
    root.innerHTML = MS.errorState(e, { title: e.status === 404 ? 'Booking not found' : undefined });
    root.querySelector('[data-act=retry]')?.addEventListener('click', () => location.reload());
    return;
  }

  const tz = b.clientTimezone;
  const when = `${MS.fmtDate(b.start, tz)}, ${MS.fmtTime(b.start, tz)} to ${MS.fmtTime(b.end, tz)} (${tz.replace(/_/g, ' ')})`;
  const started = Date.parse(b.start) < Date.now();

  function render(state, message = '') {
    if (b.status === 'cancelled') {
      root.innerHTML = `<h1>This meeting is cancelled</h1>
        <p>${esc(b.title)} on ${esc(when)} will not take place.${state === 'justCancelled' ? ` A confirmation is on its way to ${esc(b.clientEmail)}.` : ''}</p>
        <p class="gap-top"><a class="btn" href="${esc(b.bookUrl)}">Book a new time</a></p>`;
      root.querySelector('h1').focus?.();
      return;
    }
    root.innerHTML = `<h1>Your booking</h1>
      <p><strong>${esc(b.title)}</strong></p>
      <p class="tnum">${esc(when)}</p>
      ${b.format === 'in_person' ? (b.location ? `<p>In person: ${esc(b.location)} (<a href="${esc(MS.mapsUrl(b.location, b.locationGeo))}" target="_blank" rel="noopener">directions</a>)</p>` : `<p>In person. ${esc(MS.ADDRESS_TO_FOLLOW)}</p>`)
        : b.meetLink ? `<p>Google Meet: <a href="${esc(b.meetLink)}" target="_blank" rel="noopener">${esc(b.meetLink)}</a></p>` : ''}
      <div class="notice notice-error gap-top" role="alert" id="cerr">${esc(message)}</div>
      ${started ? `<p class="gap-top">This meeting has already started, so it can no longer be cancelled here.</p>` :
        state === 'confirm'
          ? `<p class="gap-top">Cancel this meeting? The time will be released and you will get an email confirming it.</p>
             <div class="form-actions"><button class="btn btn-danger" id="yes">Yes, cancel meeting</button><button class="btn btn-quiet" id="no">Keep meeting</button></div>`
          : `<div class="form-actions"><a class="btn" href="${esc(b.rescheduleUrl)}">Change time</a><button class="btn btn-quiet" id="cancel">Cancel meeting</button></div>`}`;
    root.querySelector('#cancel')?.addEventListener('click', () => { render('confirm'); root.querySelector('#no').focus(); });
    root.querySelector('#no')?.addEventListener('click', () => { render('idle'); root.querySelector('#cancel').focus(); });
    root.querySelector('#yes')?.addEventListener('click', async e => {
      e.target.disabled = true; e.target.textContent = 'Cancelling…'; e.target.setAttribute('aria-busy', 'true');
      try { b = await MS.api('POST', `/api/public/bookings/${encodeURIComponent(token)}/cancel`); render('justCancelled'); }
      catch (err) { render('confirm', MS.errorMessage(err)); }
    });
  }
  render('idle');
})();
