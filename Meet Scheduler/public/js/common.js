'use strict';
// Shared helpers for every page. No framework, no build step.
window.MS = (() => {
  // The path the app is served under ('' on its own host, '/meet' inside 4XBO Portal). The server puts
  // it on <html data-base>; every root-relative address the scripts write goes through url().
  const base = document.documentElement.dataset.base || '';
  const url = p => (p.startsWith('/') && !p.startsWith('//') ? base + p : p);

  // Every request of every page. A failure is an Error with a message a person can act on, and:
  // status (0 when nothing came back), code ('offline', 'network', 'timeout', 'unavailable' for a
  // missing or broken service, else the server's own code), fields (per-field errors) and retryable
  // (true when the same request may work later, so the page can offer Try again). A server's own
  // message is always shown as it is; only answers with none get one of the sentences below.
  const TIMEOUT_MS = 20000;
  const FAIL = {
    offline: "You're offline. Check your internet connection and try again.",
    network: "Can't reach 4XBO Meetings right now. Check your connection and try again.",
    timeout: 'This is taking too long. Check your connection and try again.',
    unavailable: '4XBO Meetings is not responding right now. Please try again in a minute.',
    server: 'Something went wrong on our side. Please try again.',
    other: 'Something went wrong. Please try again.',
  };
  const failure = (message, props) => Object.assign(new Error(message), { status: 0, retryable: true }, props);
  async function api(method, path, body) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    let res;
    try {
      res = await fetch(url(path), { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin', signal: ctrl.signal });
    } catch (err) {
      const code = err?.name === 'AbortError' ? 'timeout' : navigator.onLine === false ? 'offline' : 'network';
      throw failure(FAIL[code], { code });
    } finally { clearTimeout(timer); }
    let data = null;
    try { data = await res.json(); } catch {}
    if (!res.ok) {
      const retryable = res.status >= 500 || res.status === 429;
      // No readable answer: the portal's proxy or a gateway speaking for a stopped or broken service.
      if (!data?.error) {
        const code = [502, 503, 504].includes(res.status) ? 'unavailable' : res.status >= 500 ? 'server' : 'other';
        throw failure(FAIL[code], { status: res.status, code, retryable });
      }
      throw failure(data.error, { status: res.status, code: data.code, fields: data.fields, retryable });
    }
    return data;
  }

  // The full-size error of a page or section, like other apps show it: an icon, a title, what happened,
  // and Try again when trying again can help ([data-act=retry]; the caller wires it). An error that did
  // not come from api() is a bug: the person sees the plain sentence, the console gets the details.
  const ICON_ALERT = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.5h.01"/></svg>';
  const ICON_OFFLINE = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3l18 18M8.5 16.4a5 5 0 0 1 7 0M5 12.9a10 10 0 0 1 4.3-2.6M14.9 10.4A10 10 0 0 1 19 12.9M2 9.3a15 15 0 0 1 4.2-2.7M17.8 6.6A15 15 0 0 1 22 9.3M12 20h.01"/></svg>';
  function errorMessage(e) {
    if (e && 'status' in e) return e.message;
    console.error(e);
    return FAIL.other;
  }
  function errorState(e, { title, retryLabel = 'Try again' } = {}) {
    const offline = e?.code === 'offline';
    const head = title || (offline ? "You're offline" : e?.retryable ? "Couldn't load this" : 'Something went wrong');
    return `<div class="state-card" role="alert">
      <span class="state-icon">${offline ? ICON_OFFLINE : ICON_ALERT}</span>
      <h2 class="state-title">${esc(head)}</h2>
      <p class="state-text">${esc(offline ? 'Check your internet connection and try again.' : errorMessage(e))}</p>
      ${e?.retryable === false ? '' : `<button type="button" class="btn" data-act="retry">${esc(retryLabel)}</button>`}
    </div>`;
  }

  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const fmtTime = (iso, tz) => new Intl.DateTimeFormat(undefined, { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
  const fmtDate = (iso, tz, opts = {}) => new Intl.DateTimeFormat(undefined, { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long', ...opts }).format(new Date(iso));
  const fmtDateStr = (dateStr, opts = {}) => new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', ...opts }).format(new Date(dateStr + 'T12:00:00Z'));
  const todayIn = tz => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

  const LEGACY = { 'Asia/Calcutta': 'Asia/Kolkata', 'Asia/Katmandu': 'Asia/Kathmandu', 'Asia/Saigon': 'Asia/Ho_Chi_Minh', 'Asia/Rangoon': 'Asia/Yangon', 'Europe/Kiev': 'Europe/Kyiv' };
  function browserTz() { try { const z = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; return LEGACY[z] || z; } catch { return 'UTC'; } }

  function timeZoneOptions(selected) {
    let zones = [];
    try { zones = Intl.supportedValuesOf('timeZone'); } catch { zones = ['UTC']; }
    if (selected && !zones.includes(selected)) zones = [selected, ...zones];
    return zones.map(z => `<option value="${esc(z)}"${z === selected ? ' selected' : ''}>${esc(z.replace(/_/g, ' '))}</option>`).join('');
  }

  function showFieldErrors(form, fields = {}) {
    form.querySelectorAll('[aria-invalid]').forEach(el => el.removeAttribute('aria-invalid'));
    form.querySelectorAll('.field-error').forEach(el => { el.textContent = ''; });
    let first = null;
    for (const [name, msg] of Object.entries(fields || {})) {
      const input = form.querySelector(`[name="${name}"]`);
      const err = form.querySelector(`[data-error-for="${name}"]`);
      if (input) { input.setAttribute('aria-invalid', 'true'); first ||= input; }
      if (err) err.textContent = msg;
    }
    first?.focus();
  }

  const chevron = dir => `<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${dir === 'left' ? 'M10 3 5 8l5 5' : 'M6 3l5 5-5 5'}"/></svg>`;
  // Video camera, shown on "Join Meet" buttons only.
  const videocam = () => '<svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><path d="M4 6h11a1 1 0 0 1 1 1v3.5l4-3v9l-4-3V17a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1z"/></svg>';
  // Map pin, shown next to an in-person meeting's address.
  const pin = () => '<svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><path d="M12 2a7 7 0 0 0-7 7c0 5.2 7 13 7 13s7-7.8 7-13a7 7 0 0 0-7-7zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5z"/></svg>';
  // An in-person meeting's place on Google Maps (mirrors mapsUrl in src/mailer.js): the client's map pin
  // ({ lat, lng }) when there is one, else a search for the address.
  const mapsUrl = (address, geo = null) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(geo ? `${geo.lat},${geo.lng}` : address)}`;
  // In person with no address yet (src/bookings.js resolveFormat): the host emails it.
  const ADDRESS_TO_FOLLOW = 'We will email you the address before the meeting.';
  // In person on a link without an address: at the client's, which the booking form asks for.
  const ADDRESS_FROM_CLIENT = 'At your address. You add it when you book.';

  // Wall-clock date + "HH:MM" in a zone -> ISO instant (mirrors src/time.js zonedToUtc and
  // existsInTz). Returns null for a time skipped by a daylight-saving change.
  function zonedToIso(dateStr, hhmm, tz) {
    const fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const parts = ms => { const p = {}; for (const x of fmt.formatToParts(new Date(ms))) p[x.type] = +x.value; return p; };
    const off = ms => { const p = parts(ms); return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000; };
    const [y, m, d] = dateStr.split('-').map(Number); const [h, mi] = hhmm.split(':').map(Number);
    const naive = Date.UTC(y, m - 1, d, h, mi);
    let u = naive - off(naive); const u2 = naive - off(u); if (u2 !== u) u = u2;
    const back = parts(u);
    if (back.year !== y || back.month !== m || back.day !== d || back.hour !== h || back.minute !== mi) return null;
    return new Date(u).toISOString();
  }

  // "120 / 1000" under a textarea with a maxlength, kept current as the person types. Linked with
  // aria-describedby instead of being read out on every key. from: hidden until that many characters (the
  // client booking page shows it only near the limit). Returns the update function, for code that sets
  // the value itself (a form reset fires no input event).
  function charCount(textarea, { from = 0 } = {}) {
    const max = Number(textarea?.maxLength) || 0;
    if (max <= 0) return () => {};
    const out = document.createElement('span');
    out.className = 'char-count tnum';
    out.id = `${textarea.id}-count`;
    textarea.setAttribute('aria-describedby', [textarea.getAttribute('aria-describedby'), out.id].filter(Boolean).join(' '));
    textarea.after(out);
    const update = () => {
      const n = textarea.value.length;
      out.textContent = `${n} / ${max}`;
      out.hidden = n < from;
      out.classList.toggle('is-near', n >= max * 0.9);
    };
    textarea.addEventListener('input', update);
    update();
    return update;
  }

  // Clock and check, for the booking page's black panel (same 24 px grid and stroke as the admin icons).
  const clock = () => '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>';
  const check = () => '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  // Crosshair, on "Use my location".
  const locateIcon = () => '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="6.5"/><circle cx="12" cy="12" r="2" fill="currentColor"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3"/></svg>';

  return { base, url, zonedToIso, api, FAIL, errorMessage, errorState, esc, fmtTime, fmtDate, fmtDateStr, todayIn, browserTz, timeZoneOptions, showFieldErrors, charCount, chevron, videocam, pin, locateIcon, mapsUrl, ADDRESS_TO_FOLLOW, ADDRESS_FROM_CLIENT, clock, check };
})();
