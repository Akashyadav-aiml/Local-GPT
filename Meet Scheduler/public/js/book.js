'use strict';
(async () => {
  const root = document.getElementById('booker');
  const slug = decodeURIComponent(location.pathname.split('/').filter(Boolean).at(-1) || '');
  try {
    const [cfg, type] = await Promise.all([MS.api('GET', '/api/public/config'), MS.api('GET', `/api/public/types/${encodeURIComponent(slug)}`)]);
    document.title = `${type.title} | ${cfg.companyName}`;
    // The link's own dashboard: who clients meet, and whether its Google is connected.
    new Booker(root, { types: [type], slug: type.slug, googleConnected: type.googleConnected, hostName: type.hostName });
  } catch (e) {
    root.innerHTML = `<div class="notice notice-error" role="alert">${MS.esc(e.message)}</div>`;
  }
})();
