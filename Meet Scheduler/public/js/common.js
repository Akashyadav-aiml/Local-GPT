'use strict';
// Shared helpers for every page. No framework, no build step.
window.MS = (() => {
  // The path the app is served under ('' on its own host, '/meet' inside 4XBO Portal). The server puts
  // it on <html data-base>; every root-relative address the scripts write goes through url().
  const base = document.documentElement.dataset.base || '';
  const url = p => (p.startsWith('/') && !p.startsWith('//') ? base + p : p);

  async function api(method, path, body) {
    let res;
    try {
      res = await fetch(url(path), { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
    } catch {
      const e = new Error('You appear to be offline. Check your connection and try again.'); e.status = 0; throw e;
    }
    let data = null;
    try { data = await res.json(); } catch {}
    if (!res.ok) {
      const e = new Error(data?.error || `Request failed (${res.status}).`);
      e.status = res.status; e.fields = data?.fields; e.code = data?.code; throw e;
    }
    return data;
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

  // Clock and check, for the booking page's black panel (same 24 px grid and stroke as the admin icons).
  const clock = () => '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>';
  const check = () => '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';

  return { base, url, zonedToIso, api, esc, fmtTime, fmtDate, fmtDateStr, todayIn, browserTz, timeZoneOptions, showFieldErrors, chevron, videocam, clock, check };
})();
