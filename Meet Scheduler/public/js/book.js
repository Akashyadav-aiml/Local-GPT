'use strict';
(async () => {
  const root = document.getElementById('booker');
  const slug = decodeURIComponent(location.pathname.split('/').filter(Boolean).at(-1) || '');
  try {
    const [cfg, type] = await Promise.all([MS.api('GET', '/api/public/config'), MS.api('GET', `/api/public/types/${encodeURIComponent(slug)}`)]);
    document.title = `${type.title} | ${cfg.companyName}`;
    // The link's own dashboard: who clients meet (with the company), and whether its Google is connected.
    new Booker(root, { types: [type], slug: type.slug, googleConnected: type.googleConnected, hostName: type.hostName, company: cfg.companyName });
  } catch (e) {
    // A link that is off or wrong is not worth retrying; a connection problem is.
    root.innerHTML = MS.errorState(e, { title: e.status === 404 ? 'This link is not available' : undefined });
    root.querySelector('[data-act=retry]')?.addEventListener('click', () => location.reload());
  }
})();
