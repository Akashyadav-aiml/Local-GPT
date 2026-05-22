// Hand-rolled security headers. Covers OWASP secure-headers cheat-sheet basics.
// If you front this with a CDN, set CSP / HSTS there too — these are defaults.
const isProd = process.env.NODE_ENV === "production";

// Content-Security-Policy.
//
// Same-origin frontend (Next.js 14 App Router) + Socket.IO WebSocket + media
// inlined as <img src>. Threat model is XSS reflection / dependency injection
// in the dashboard. Notes per directive:
//
//   script-src 'self' 'unsafe-inline' — Next inlines hydration JSON in
//     <script id="__NEXT_DATA__"> on every page. Strict CSP with nonces
//     requires custom middleware to inject the nonce on each render; we
//     opt for 'unsafe-inline' until that's wired. In dev we also need
//     'unsafe-eval' for HMR.
//
//   style-src 'self' 'unsafe-inline' — Tailwind generates utility classes
//     at build time (no runtime CSS-in-JS) but Next inlines critical CSS
//     hashes. 'unsafe-inline' is unavoidable without a hash list.
//
//   connect-src 'self' ws: wss: — Socket.IO opens a WebSocket upgrade
//     against the same origin. 'self' already permits same-origin WS in
//     modern browsers, but listing ws:/wss: explicitly is safer across
//     UA variations.
//
//   img-src 'self' blob: data: — chat thumbnails are <img src="/media/...">
//     (same-origin, gated by auth). Avatar previews are blob: URLs from
//     File API; emoji rendering occasionally uses data: URLs.
//
//   frame-ancestors 'none' — anti-clickjacking. Mirrors X-Frame-Options
//     DENY for browsers that ignore the header in favor of CSP.
function cspValue() {
  const dirs = [
    "default-src 'self'",
    "img-src 'self' blob: data:",
    "font-src 'self' data:",
    "connect-src 'self' ws: wss:",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
    "style-src 'self' 'unsafe-inline'",
  ];
  if (isProd) {
    dirs.push("script-src 'self' 'unsafe-inline'");
  } else {
    // HMR + Fast Refresh require 'unsafe-eval' in dev. Browsers reject the
    // page without it.
    dirs.push("script-src 'self' 'unsafe-inline' 'unsafe-eval'");
  }
  return dirs.join("; ");
}

const CSP_VALUE = cspValue();

export function securityHeaders() {
  return function (req, res, next) {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("X-DNS-Prefetch-Control", "off");
    res.setHeader("X-Permitted-Cross-Domain-Policies", "none");
    res.setHeader("Content-Security-Policy", CSP_VALUE);
    res.setHeader(
      "Permissions-Policy",
      "camera=(), microphone=(), geolocation=(), interest-cohort=()"
    );
    // /media is consumed from the Next.js (Vercel) origin via <img src>.
    // Other routes are JSON for the same browser context — keep them locked
    // to same-site so a misconfigured cross-origin page can't read them.
    if (req.path.startsWith("/media")) {
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    } else {
      res.setHeader("Cross-Origin-Resource-Policy", "same-site");
    }
    res.removeHeader("X-Powered-By");
    if (isProd) {
      res.setHeader(
        "Strict-Transport-Security",
        "max-age=31536000; includeSubDomains"
      );
    }
    next();
  };
}
