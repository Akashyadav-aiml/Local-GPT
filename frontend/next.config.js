/** @type {import('next').NextConfig} */
const BACKEND_URL = (process.env.BACKEND_URL || "").replace(/\/$/, "");
// Meet Scheduler (`Meet Scheduler/`, its own Node process) is served under
// /meet on this origin, so its pages share the portal's cookies: it reads the
// portal session to know who is signed in (Meet Scheduler/src/crm.js) and the
// /meetings page frames it same-origin. MEET_URL= (empty) turns the proxy off.
const MEET_URL = (process.env.MEET_URL ?? "http://127.0.0.1:3100").replace(/\/$/, "");

const nextConfig = {
  // scripts/deploy.sh builds into a side directory (NEXT_DIST_DIR=.next-build)
  // while `next start` keeps serving .next, then swaps the two. Unset = .next.
  distDir: process.env.NEXT_DIST_DIR || ".next",
  reactStrictMode: true,
  poweredByHeader: false,
  images: { unoptimized: true },
  // Next 14's default `trailingSlash: false` issues a 308 from `/socket.io/`
  // to `/socket.io`. After the strip, the URL no longer matches the
  // `/socket.io/:path*` rewrite below — Socket.IO's polling handshake (always
  // sent with a trailing slash) then dead-ends in a 404 and the client
  // retries forever, surfacing as a permanent "Reconnecting…" banner in the
  // chat widget. Skipping the redirect lets the rewrite see the slash intact.
  skipTrailingSlashRedirect: true,
  async rewrites() {
    const meet = MEET_URL
      ? [
          { source: "/meet", destination: `${MEET_URL}/` },
          { source: "/meet/:path*", destination: `${MEET_URL}/:path*` },
        ]
      : [];
    if (!BACKEND_URL) return meet;
    return [
      { source: "/api/:path*", destination: `${BACKEND_URL}/api/:path*` },
      { source: "/media/:path*", destination: `${BACKEND_URL}/media/:path*` },
      // Two rewrites for Socket.IO because Next 14 collapses the trailing
      // slash when `:path*` matches empty — the polling handshake URL
      // `/socket.io/?EIO=4&...` would otherwise hit Express as `/socket.io`
      // (no slash) and 404. The explicit root rewrite forwards with the
      // slash preserved; the path-only rewrite handles upgrade/poll traffic
      // with a real path segment.
      { source: "/socket.io/", destination: `${BACKEND_URL}/socket.io/` },
      { source: "/socket.io/:path+", destination: `${BACKEND_URL}/socket.io/:path+` },
      ...meet,
    ];
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          // `microphone=(self)` allows the voice-note recorder and
          // `camera=(self)` the Face unlock check (components/face/) to call
          // getUserMedia on this origin. An empty `camera=()`/`microphone=()`
          // here disables the feature at the page level — the browser then
          // blocks getUserMedia with NotAllowedError and shows NO permission
          // popup, regardless of the Chrome site/OS setting. Geolocation stays
          // disabled because the app does not use it.
          { key: "Permissions-Policy", value: "camera=(self), microphone=(self), geolocation=()" },
        ],
      },
      // The /meetings page shows the scheduler in a same-origin frame. The later
      // rule wins for the same key, so only /meet/* relaxes DENY.
      {
        source: "/meet/:path*",
        headers: [{ key: "X-Frame-Options", value: "SAMEORIGIN" }],
      },
    ];
  },
};
module.exports = nextConfig;
