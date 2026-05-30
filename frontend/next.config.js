/** @type {import('next').NextConfig} */
const BACKEND_URL = (process.env.BACKEND_URL || "").replace(/\/$/, "");

const nextConfig = {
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
    if (!BACKEND_URL) return [];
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
          // `microphone=(self)` allows the voice-note recorder to call
          // getUserMedia on this origin. An empty `microphone=()` here disables
          // the mic feature at the page level — the browser then blocks
          // getUserMedia with NotAllowedError and shows NO permission popup,
          // regardless of the Chrome site/OS setting. camera + geolocation stay
          // disabled because the app does not use them.
          { key: "Permissions-Policy", value: "camera=(), microphone=(self), geolocation=()" },
        ],
      },
    ];
  },
};
module.exports = nextConfig;
