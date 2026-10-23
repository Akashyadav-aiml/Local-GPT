import "./globals.css";
import "./emoji-font.css";
import type { Metadata, Viewport } from "next";
import AuthGate from "@/components/AuthGate";
import { AppShell } from "@/components/shell/AppShell";
import { ThemeProvider, themeInitScript } from "@/lib/theme";
import { Toaster } from "sonner";

export const metadata: Metadata = {
  title: "4XBO Support",
  description: "Shared WhatsApp support inbox for the 4XBO team.",
  manifest: "/manifest.webmanifest",
  applicationName: "4XBO Support",
  appleWebApp: {
    capable: true,
    title: "4XBO",
    statusBarStyle: "black-translucent",
  },
  icons: {
    icon: [
      { url: "/icons/icon.jpg", sizes: "any", type: "image/jpeg" },
    ],
    apple: [
      { url: "/icons/icon.jpg", sizes: "any", type: "image/jpeg" },
    ],
  },
};

// `viewport-fit: cover` extends the viewport under the iOS notch/home
// indicator so `env(safe-area-inset-*)` returns non-zero values — that's
// the only way the composer can pad itself away from the home bar.
//
// `maximumScale: 1` + `userScalable: false` are NOT set because we want
// accessibility-tier pinch-zoom to keep working on small text. The input
// font-size=16px rule in globals.css already blocks the accidental
// "tap-an-input → auto-zoom" jump that mobile Safari does at <16px.
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: [
    { media: "(prefers-color-scheme: dark)", color: "#0A0A0A" },
    { media: "(prefers-color-scheme: light)", color: "#F7F7F5" },
  ],
};

// Force the root layout to render dynamically — every page in this app reads
// session state from cookies and live data from the socket, so caching the
// rendered shell at the edge would serve a stale "Loading…" splash on first
// hit. App Router defaults to static when it can; we explicitly opt out.
export const dynamic = "force-dynamic";
export const revalidate = 0;

// Pre-paint native detection. The Capacitor Android/iOS bridge injects
// `window.Capacitor` at document start (before this script runs), so we can
// tag <html> with `capacitor-app` before first paint — the safe-area padding
// in globals.css then applies with no layout flash. In a desktop browser or
// installed PWA `window.Capacitor` is undefined, the class is never added, and
// the native-only CSS stays inert. (BackButtonProvider re-adds it on mount as
// a belt-and-suspenders fallback.)
const nativeAppDetectScript = `(function(){try{var c=window.Capacitor;if(c&&typeof c.isNativePlatform==="function"&&c.isNativePlatform()){document.documentElement.classList.add("capacitor-app");}}catch(e){}})();`;

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <head>
        {/* Tag <html> as native BEFORE paint so the Capacitor safe-area
            padding applies without a layout flash. No-op on web/PWA. */}
        <script dangerouslySetInnerHTML={{ __html: nativeAppDetectScript }} />
        {/* Pre-paint theme to avoid flash of wrong colour scheme. */}
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
      </head>
      <body className="bg-bg-base text-text-secondary min-h-screen">
        <ThemeProvider>
          <AuthGate>
            <AppShell>{children}</AppShell>
            <Toaster
              position="top-right"
              richColors
              closeButton
              toastOptions={{
                className: "!bg-bg-surface !text-text-primary !border-border-subtle",
              }}
            />
          </AuthGate>
        </ThemeProvider>
      </body>
    </html>
  );
}
