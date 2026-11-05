'use strict';
// The client's address for an in-person meeting at their place (booking page, booker.js renderForm). The
// client types it, or finds it on a map: search, tap the map or drag the pin, or "Use my location". The
// pin goes with the booking (src/bookings.js geoOf), so the confirmation, reminders and Calendar event
// link the exact spot. The map is Leaflet (public/js/vendor, loaded only when opened) on the tiles of
// config.map; search and "address from the pin" go through /api/public/places (src/geocode.js), which
// allows one request a second in all, so the page asks only on Search and when the pin stops.
// Without tiles there is no map button; without the geocoder no search and no address from the pin;
// the typed address always works.
window.PlacePicker = class PlacePicker {
  // field: the .field holding textarea[name=location] and the [data-el=addr-*] parts booker.js renders.
  // map: /api/public/types/:slug's map ({ tiles, attribution, search }).
  constructor(field, { typeSlug, map }) {
    this.field = field;
    this.typeSlug = typeSlug;
    this.cfg = map || {};
    this.text = field.querySelector('textarea[name=location]');
    this.status = field.querySelector('[data-el=addr-status]');
    this.panel = field.querySelector('[data-el=addr-map]');
    this.mapBtn = field.querySelector('[data-act=map]');
    this.locateBtn = field.querySelector('[data-act=locate]');
    this.q = field.querySelector('[data-el=addr-q]');
    this.results = field.querySelector('[data-el=addr-results]');
    this.geo = null;      // { lat, lng } once pinned
    this.autoText = null; // the text last filled in from the map: replacing it again is fine, typed text is kept
    this.suggestion = '';
    this.places = [];
    this.seq = 0;
    this.map = null;
    this.marker = null;

    this.mapBtn.hidden = !this.cfg.tiles;
    this.mapBtn.addEventListener('click', () => (this.panel.hidden ? this.showMap({ focusSearch: true }) : this.hideMap()));
    this.locateBtn.hidden = !('geolocation' in navigator);
    this.locateBtn.addEventListener('click', () => this.locate());
    field.querySelector('[data-el=addr-search]').hidden = !this.cfg.search;
    field.querySelector('[data-act=search]').addEventListener('click', () => this.search());
    // Enter in the search box searches; it must not submit the booking form.
    this.q.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); this.search(); } });
    this.results.addEventListener('click', e => {
      const b = e.target.closest('button[data-i]'); if (!b) return;
      const p = this.places[+b.dataset.i];
      this.results.innerHTML = '';
      this.setPin(p, { zoom: 18, label: p.label });
    });
    this.status.addEventListener('click', e => {
      const act = e.target.closest('button[data-act]')?.dataset.act;
      if (act === 'unpin') this.unpin();
      if (act === 'use') { this.fill(this.suggestion); this.renderStatus(); }
    });
  }

  // What the booking sends: the text and the pin (null without one).
  value() { return { location: this.text.value.trim(), geo: this.geo }; }

  loadLeaflet() {
    if (window.L) return Promise.resolve();
    PlacePicker.loading ||= new Promise((resolve, reject) => {
      const css = document.createElement('link');
      css.rel = 'stylesheet';
      css.href = MS.url('/css/vendor/leaflet.css');
      document.head.append(css);
      const s = document.createElement('script');
      s.src = MS.url('/js/vendor/leaflet.js');
      s.onload = () => resolve();
      s.onerror = () => { PlacePicker.loading = null; s.remove(); reject(new Error('The map could not load.')); };
      document.head.append(s);
    });
    return PlacePicker.loading;
  }

  async showMap({ focusSearch = false } = {}) {
    if (!this.cfg.tiles) return false;
    this.panel.hidden = false;
    this.mapBtn.setAttribute('aria-expanded', 'true');
    try { await this.loadLeaflet(); }
    catch { this.hideMap(); this.renderStatus('The map could not load. Type the address instead.'); return false; }
    if (!this.map) this.makeMap();
    this.map.invalidateSize();
    if (focusSearch && this.cfg.search) {
      // Start from what was typed, so the first search is one click away.
      if (!this.q.value && this.text.value.trim()) this.q.value = this.text.value.trim();
      this.q.focus();
    }
    return true;
  }

  hideMap() {
    this.panel.hidden = true;
    this.mapBtn.setAttribute('aria-expanded', 'false');
  }

  makeMap() {
    const L = window.L;
    const box = this.panel.querySelector('[data-el=map]');
    this.map = L.map(box, { worldCopyJump: true }).setView(this.geo ? [this.geo.lat, this.geo.lng] : [20, 0], this.geo ? 17 : 2);
    this.map.attributionControl.setPrefix('<a href="https://leafletjs.com" target="_blank" rel="noopener">Leaflet</a>');
    const credit = MS.esc(this.cfg.attribution || '');
    L.tileLayer(this.cfg.tiles, {
      maxZoom: 19,
      // OpenStreetMap's tile servers want to know the site asking: send its origin, never the page's path.
      referrerPolicy: 'strict-origin-when-cross-origin',
      attribution: /openstreetmap/i.test(credit) ? `<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">${credit}</a>` : credit,
    }).addTo(this.map);
    this.map.on('click', e => this.setPin(e.latlng));
    if (this.geo) this.placeMarker();
  }

  placeMarker() {
    if (!this.map) return;
    const at = [this.geo.lat, this.geo.lng];
    if (this.marker) { this.marker.setLatLng(at); return; }
    this.marker = window.L.marker(at, {
      draggable: true, autoPan: true, keyboard: true, title: 'Meeting place', alt: 'Meeting place',
      icon: window.L.divIcon({ className: 'map-pin', html: MS.pin(), iconSize: [36, 36], iconAnchor: [18, 34] }),
    }).addTo(this.map);
    this.marker.on('dragend', () => this.setPin(this.marker.getLatLng()));
  }

  // A new pin. label: the address that comes with it (a search result), else it is looked up.
  setPin({ lat, lng }, { zoom = null, label = null } = {}) {
    this.geo = { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6 };
    this.placeMarker();
    if (this.map && zoom) this.map.setView([this.geo.lat, this.geo.lng], zoom);
    this.clearError();
    if (label !== null) { this.fill(label); this.renderStatus(); return; }
    if (this.cfg.search) this.lookup(); else this.renderStatus();
  }

  unpin() {
    this.seq++;
    this.geo = null;
    if (this.marker) { this.marker.remove(); this.marker = null; }
    this.renderStatus();
  }

  // The address at the pin. It fills the box unless the client typed their own, which is kept and the
  // map's offered next to it.
  async lookup() {
    const n = ++this.seq;
    this.renderStatus('Finding the address…');
    try {
      const { label } = await MS.api('GET', `/api/public/places/reverse?type=${encodeURIComponent(this.typeSlug)}&lat=${this.geo.lat}&lng=${this.geo.lng}`);
      if (n !== this.seq) return;
      const typed = this.text.value.trim();
      if (!label) this.renderStatus('No street address is known at this spot. Type it in the box above.');
      else if (!typed || typed === this.autoText) { this.fill(label); this.renderStatus(); }
      else this.renderStatus('', label);
    } catch (e) {
      if (n === this.seq) this.renderStatus(MS.errorMessage(e));
    }
  }

  async search() {
    const q = this.q.value.trim();
    if (q.length < 3) return this.showResults(null, 'Type at least 3 characters.');
    const btn = this.field.querySelector('[data-act=search]');
    btn.disabled = true; btn.setAttribute('aria-busy', 'true');
    try {
      const { places } = await MS.api('GET', `/api/public/places?type=${encodeURIComponent(this.typeSlug)}&q=${encodeURIComponent(q)}`);
      this.showResults(places);
    } catch (e) {
      this.showResults(null, MS.errorMessage(e));
    } finally { btn.disabled = false; btn.removeAttribute('aria-busy'); }
  }

  showResults(places, message) {
    const { esc } = MS;
    this.places = places || [];
    this.results.innerHTML = this.places.length
      ? this.places.map((p, i) => `<li><button type="button" data-i="${i}">${MS.pin()}<span>${esc(p.label)}</span></button></li>`).join('')
      : `<li class="fine">${esc(message || 'No places found. Try a street or a landmark nearby, or tap the map.')}</li>`;
  }

  locate() {
    const btn = this.locateBtn;
    btn.disabled = true; btn.setAttribute('aria-busy', 'true');
    this.renderStatus('Finding your location…');
    const done = () => { btn.disabled = false; btn.removeAttribute('aria-busy'); };
    navigator.geolocation.getCurrentPosition(async pos => {
      done();
      await this.showMap();
      this.setPin({ lat: pos.coords.latitude, lng: pos.coords.longitude }, { zoom: 18 });
    }, err => {
      done();
      this.renderStatus(err.code === 1
        ? 'This page is not allowed to see your location. Allow it in your browser, or find the place on the map.'
        : 'Your location could not be found. Find the place on the map, or type the address.');
    }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
  }

  fill(label) {
    this.text.value = label;
    this.autoText = label;
    this.text.dispatchEvent(new Event('input', { bubbles: true }));
    this.clearError();
  }

  clearError() {
    this.text.removeAttribute('aria-invalid');
    const err = this.field.querySelector('[data-error-for=location]');
    if (err) err.textContent = '';
  }

  // The line under the buttons: the pin (with Remove pin), the map's address when the client typed
  // another (with Use it), and any note.
  renderStatus(note = '', suggestion = '') {
    const { esc } = MS;
    this.suggestion = suggestion;
    this.status.innerHTML = [
      this.geo ? `${MS.pin()}<span>Pinned on the map.</span> <button type="button" class="linklike" data-act="unpin">Remove pin</button>` : '',
      suggestion ? `<span>The map says: ${esc(suggestion)}</span> <button type="button" class="linklike" data-act="use">Use this address</button>` : '',
      note ? `<span>${esc(note)}</span>` : '',
    ].filter(Boolean).map(x => `<span class="addr-line">${x}</span>`).join('');
  }
};
