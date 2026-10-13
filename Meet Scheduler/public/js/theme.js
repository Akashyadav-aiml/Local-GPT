'use strict';
// Light or dark theme for the admin panel. Loaded in <head> (not deferred) so a saved choice applies
// before the page paints. The choice lives in this browser only; the default is light.
(() => {
  const KEY = 'ms-theme';
  const root = document.documentElement;
  // Framed by 4XBO Portal's /meetings page, which has its own header with the Google status and
  // shortcuts: `in-portal` hides this panel's top bar (admin.css) before the first paint.
  if (window.top !== window) root.classList.add('in-portal');
  let saved = null;
  try { saved = localStorage.getItem(KEY); } catch {}
  if (saved === 'dark') root.dataset.theme = 'dark';

  document.addEventListener('DOMContentLoaded', () => {
    const btn = document.getElementById('theme-toggle');
    if (!btn) return;
    const sync = () => {
      const dark = root.dataset.theme === 'dark';
      btn.setAttribute('aria-pressed', String(dark));
      btn.title = dark ? 'Switch to light theme' : 'Switch to dark theme';
    };
    sync();
    let fadeTimer;
    btn.addEventListener('click', () => {
      // .theme-fade (admin.css) cross-fades the colors for a moment instead of snapping.
      root.classList.add('theme-fade'); clearTimeout(fadeTimer);
      fadeTimer = setTimeout(() => root.classList.remove('theme-fade'), 350);
      const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
      if (next === 'dark') root.dataset.theme = 'dark'; else delete root.dataset.theme;
      try { localStorage.setItem(KEY, next); } catch {}
      sync();
    });
  });
})();
