'use strict';
// Date and time fields for the admin panel. Each field is a button shaped like an input that opens
// a small month calendar or a list of times (15-minute steps). The chosen value lives in a hidden
// input (YYYY-MM-DD or HH:MM), so forms read it as before, and picking fires a bubbling "change"
// on that input. One set of document listeners drives every picker, so views can re-render their
// markup freely. Only one picker is open at a time.
window.Pickers = (() => {
  const esc = MS.esc;
  const svg = body => `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
  const CALENDAR = svg('<rect x="3.5" y="5" width="17" height="15.5" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4"/>');
  const CLOCK = svg('<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>');
  const DAY = 864e5;

  const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
  const pad = n => String(n).padStart(2, '0');
  const toMin = v => { const [h, m] = v.split(':').map(Number); return h * 60 + m; };
  const toHHMM = min => `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;

  function dateLabel(v) {
    return new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${v}T12:00:00Z`));
  }
  function timeLabel(v) {
    if (v === '24:00') return 'End of day';
    const [h, m] = v.split(':').map(Number);
    return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }).format(Date.UTC(2000, 0, 1, h, m));
  }

  // labelId: the visible label; the button reads as "<label> <value>".
  function dateField({ id, name, value = '', min = '', labelId, placeholder = 'Choose a date' }) {
    return `<div class="picker" data-picker="date">
      <input type="hidden" id="${id}" name="${name}" value="${esc(value)}" data-min="${esc(min)}">
      <button type="button" class="picker-btn${value ? '' : ' is-empty'}" id="${id}-btn" aria-haspopup="dialog" aria-expanded="false" aria-labelledby="${labelId} ${id}-val" data-placeholder="${esc(placeholder)}">${CALENDAR}<span class="picker-value" id="${id}-val">${esc(value ? dateLabel(value) : placeholder)}</span></button>
    </div>`;
  }

  // k: "start" or "end" (end lists run to 24:00). label: what the button is called, for example "From".
  function timeField({ k, value, label }) {
    return `<div class="picker picker-time" data-picker="time">
      <input type="hidden" data-k="${k}" value="${esc(value)}">
      <button type="button" class="picker-btn" aria-haspopup="listbox" aria-expanded="false" data-label="${esc(label)}" aria-label="${esc(`${label} ${timeLabel(value)}`)}">${CLOCK}<span class="picker-value tnum">${esc(timeLabel(value))}</span></button>
    </div>`;
  }

  // Redraws a field's button after its hidden input was set from code.
  function refresh(input) {
    const btn = input.closest('.picker').querySelector('.picker-btn');
    const out = btn.querySelector('.picker-value');
    if (input.closest('[data-picker=date]')) {
      out.textContent = input.value ? dateLabel(input.value) : btn.dataset.placeholder;
      btn.classList.toggle('is-empty', !input.value);
    } else {
      out.textContent = timeLabel(input.value);
      btn.setAttribute('aria-label', `${btn.dataset.label} ${timeLabel(input.value)}`);
    }
  }

  function setValue(input, v) {
    input.value = v; refresh(input);
    input.dispatchEvent(new Event('change', { bubbles: true }));
    // In an hours row, an end time that is no longer after the start moves to an hour later.
    if (input.dataset.k === 'start') {
      const end = input.closest('.range')?.querySelector('[data-k=end]');
      if (end && toMin(end.value) <= toMin(v)) { end.value = toHHMM(Math.min(toMin(v) + 60, 1440)); refresh(end); }
    }
  }

  let open = null; // { root, btn, input, pop, month? }
  function close(returnFocus) {
    if (!open) return;
    const { btn, pop } = open; open = null;
    pop.remove(); btn.setAttribute('aria-expanded', 'false');
    if (returnFocus) btn.focus();
  }

  function place(pop, btn) {
    // Open upwards when there is no room below, and line up with the right edge near the screen edge.
    const r = btn.getBoundingClientRect(), p = pop.getBoundingClientRect();
    pop.classList.toggle('up', r.bottom + p.height + 12 > innerHeight && r.top > p.height + 12);
    pop.classList.toggle('end', r.left + p.width > document.documentElement.clientWidth - 8);
  }

  // ---------- Date ----------
  function renderMonth() {
    const { input, pop } = open, { y, m } = open.month;
    const min = input.dataset.min, today = min || MS.todayIn(Intl.DateTimeFormat().resolvedOptions().timeZone);
    const key = `${y}-${pad(m)}`;
    const first = (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7;
    const count = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const focus = open.focus && open.focus.startsWith(key) ? open.focus : (input.value.startsWith(key) ? input.value : (today.startsWith(key) ? today : `${key}-01`));
    let cells = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(d => `<span class="picker-dow" aria-hidden="true">${d.slice(0, 2)}</span>`).join('');
    cells += '<span></span>'.repeat(first);
    for (let d = 1; d <= count; d++) {
      const date = `${key}-${pad(d)}`, off = Boolean(min && date < min);
      cells += `<button type="button" class="picker-day${date === today ? ' today' : ''}" data-date="${date}" aria-pressed="${date === input.value}" aria-label="${esc(dateLabel(date))}" tabindex="${date === focus ? 0 : -1}"${off ? ' disabled' : ''}>${d}</button>`;
    }
    pop.innerHTML = `
      <div class="picker-head">
        <span class="picker-month" aria-live="polite">${esc(new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(Date.UTC(y, m - 1, 15)))}</span>
        <span class="picker-nav">
          <button type="button" class="icon-btn" data-nav="prev" aria-label="Previous month"${min && key <= min.slice(0, 7) ? ' disabled' : ''}>${MS.chevron('left')}</button>
          <button type="button" class="icon-btn" data-nav="next" aria-label="Next month">${MS.chevron('right')}</button>
        </span>
      </div>
      <div class="picker-grid">${cells}</div>`;
  }
  function shiftMonth(n) {
    let { y, m } = open.month; m += n;
    if (m > 12) { m = 1; y++; } if (m < 1) { m = 12; y--; }
    open.month = { y, m }; open.focus = null; renderMonth();
  }
  function moveFocus(date) {
    const min = open.input.dataset.min;
    if (min && date < min) date = min;
    open.focus = date;
    const [y, m] = date.split('-').map(Number);
    if (y !== open.month.y || m !== open.month.m) { open.month = { y, m }; renderMonth(); }
    else open.pop.querySelectorAll('.picker-day').forEach(b => { b.tabIndex = b.dataset.date === date ? 0 : -1; });
    open.pop.querySelector(`[data-date="${date}"]`)?.focus();
  }

  // ---------- Time ----------
  function renderTimes() {
    const { input, pop } = open, isEnd = input.dataset.k === 'end';
    const values = [];
    for (let t = isEnd ? 15 : 0; t <= (isEnd ? 1440 : 1425); t += 15) values.push(toHHMM(t));
    if (!values.includes(input.value)) { values.push(input.value); values.sort(); }
    pop.innerHTML = `<ul class="picker-list" role="listbox" aria-label="${esc(open.btn.dataset.label)}">${values.map(v =>
      `<li role="option" class="tnum" data-value="${v}" aria-selected="${v === input.value}" tabindex="${v === input.value ? 0 : -1}">${esc(timeLabel(v))}</li>`).join('')}</ul>`;
  }

  function openPicker(root) {
    const btn = root.querySelector('.picker-btn'), input = root.querySelector('input[type=hidden]');
    const kind = root.dataset.picker;
    const pop = document.createElement('div');
    pop.className = `picker-pop picker-pop-${kind}`;
    if (kind === 'date') { pop.setAttribute('role', 'dialog'); pop.setAttribute('aria-label', 'Choose a date'); }
    root.append(pop);
    open = { root, btn, input, pop };
    btn.setAttribute('aria-expanded', 'true');
    if (kind === 'date') {
      const start = input.value || input.dataset.min || MS.todayIn(Intl.DateTimeFormat().resolvedOptions().timeZone);
      open.month = { y: +start.slice(0, 4), m: +start.slice(5, 7) };
      renderMonth(); place(pop, btn);
      pop.querySelector('.picker-day[tabindex="0"]')?.focus();
    } else {
      renderTimes(); place(pop, btn);
      const sel = pop.querySelector('[aria-selected=true]');
      // Centre the current time in the list, the way calendar apps open their time lists.
      const list = pop.querySelector('.picker-list');
      list.scrollTop = sel.offsetTop - list.clientHeight / 2 + sel.offsetHeight / 2;
      sel.focus({ preventScroll: true });
    }
  }

  document.addEventListener('click', e => {
    const btn = e.target.closest('.picker-btn');
    if (btn) {
      const root = btn.closest('.picker'), same = open?.root === root;
      close(false);
      if (!same) openPicker(root);
      return;
    }
    if (!open) return;
    if (!open.pop.contains(e.target)) { close(false); return; }
    const nav = e.target.closest('[data-nav]');
    if (nav) { shiftMonth(nav.dataset.nav === 'next' ? 1 : -1); open.pop.querySelector(`[data-nav=${nav.dataset.nav}]`).focus(); return; }
    const day = e.target.closest('.picker-day:not([disabled])');
    if (day) { const input = open.input; close(true); setValue(input, day.dataset.date); return; }
    const opt = e.target.closest('[role=option]');
    if (opt) { const input = open.input; close(true); setValue(input, opt.dataset.value); }
  });

  document.addEventListener('keydown', e => {
    if (!open) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); return; }
    if (e.key === 'Tab') { close(false); return; }
    if (!open.pop.contains(document.activeElement)) return;
    const day = document.activeElement.closest('.picker-day');
    if (day) {
      const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
      if (step) { e.preventDefault(); moveFocus(addDays(day.dataset.date, step)); }
      else if (e.key === 'PageUp' || e.key === 'PageDown') { e.preventDefault(); shiftMonth(e.key === 'PageDown' ? 1 : -1); open.pop.querySelector('.picker-day[tabindex="0"]')?.focus(); }
      return;
    }
    const opt = document.activeElement.closest('[role=option]');
    if (opt) {
      const opts = [...open.pop.querySelectorAll('[role=option]')], i = opts.indexOf(opt);
      const next = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: opts.length - 1, PageDown: i + 4, PageUp: i - 4 }[e.key];
      if (next !== undefined) {
        e.preventDefault();
        const to = opts[Math.max(0, Math.min(opts.length - 1, next))];
        opt.tabIndex = -1; to.tabIndex = 0; to.focus(); to.scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault(); const input = open.input; close(true); setValue(input, opt.dataset.value);
      }
    }
  });

  return { dateField, timeField, refresh, timeLabel };
})();
