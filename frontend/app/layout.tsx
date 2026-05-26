import "./globals.css";
import type { Metadata, Viewport } from "next";
import AuthGate from "@/components/AuthGate";
import { AppShell } from "@/components/shell/AppShell";
import { ThemeProvider, themeInitScript } from "@/lib/theme";
import { Toaster } from "sonner";

export const metadata: Metadata = {
  title: "4XBO Portal",
  description: "Shared WhatsApp support inbox for the 4XBO team.",
  manifest: "/manifest.webmanifest",
  applicationName: "4XBO Portal",
  appleWebApp: {
    capable: true,
    title: "4XBO",
    statusBarStyle: "black-translucent",
  },
  icons: {
    icon: [
      { url: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: [
      { url: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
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

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <head>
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
