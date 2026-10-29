"use client";

/**
 * Download Apps — installers for the native shells around this portal.
 *
 * Both apps are thin wrappers that load https://chat.4xbo.com, so they never
 * need a rebuild for a web deploy; only a native change ships a new file.
 *
 * The files are NOT part of the Next build. nginx serves them from
 * /var/www/4xbo-downloads at /app-files/, gated by an auth_request to
 * /api/auth/me, and `manifest.json` in that directory describes what's
 * available. Publishing a new version = copy the file + edit the manifest;
 * no frontend rebuild, no restart.
 */

import { useEffect, useState } from "react";
import { Download, Monitor, Smartphone } from "lucide-react";

// manifest.json also carries version, size and updatedAt per file; the page
// shows only the download itself.
type AppFile = {
  file: string;
};

type Manifest = {
  windows?: AppFile | null;
  android?: AppFile | null;
};

const FILES_BASE = "/app-files/";

export default function DownloadAppsPage() {
  const [manifest, setManifest] = useState<Manifest | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch(`${FILES_BASE}manifest.json`, { cache: "no-store", credentials: "include" })
      .then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
      .then((m: Manifest) => !cancelled && setManifest(m))
      .catch(() => !cancelled && setError(true));
    return () => {
      cancelled = true;
    };
  }, []);

  const loading = !manifest && !error;

  return (
    <div className="p-4 md:p-6 max-w-2xl">
      <div className="space-y-3">
        <AppCard
          icon={<Monitor size={18} />}
          title="Windows App"
          description="Desktop app for Windows 10/11 with tray icon and start-with-Windows."
          app={manifest?.windows}
          loading={loading}
        />
        <AppCard
          icon={<Smartphone size={18} />}
          title="Android App"
          description="Android app with native push notifications."
          app={manifest?.android}
          loading={loading}
        />
      </div>
      {error && (
        <p className="mt-3 text-[12px] text-text-tertiary">
          Couldn’t load the download list. Refresh the page to try again.
        </p>
      )}
    </div>
  );
}

function AppCard({
  icon,
  title,
  description,
  app,
  loading,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
  app: AppFile | null | undefined;
  loading: boolean;
}) {
  return (
    <section className="rounded-lg border border-border-subtle bg-bg-surface p-4">
      <div className="flex flex-wrap items-start gap-3">
        <span className="mt-0.5 shrink-0 text-text-tertiary">{icon}</span>
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-text-primary">{title}</h2>
          <p className="mt-1 text-[13px] text-text-tertiary leading-relaxed">
            {description}
          </p>
        </div>
        {app ? (
          <a
            href={`${FILES_BASE}${encodeURIComponent(app.file)}`}
            download={app.file}
            className="shrink-0 inline-flex items-center gap-2 h-9 px-4 rounded-full border border-border-subtle bg-bg-elevated text-text-secondary hover:text-text-primary hover:bg-bg-base transition-colors text-sm font-medium"
          >
            <Download size={16} />
            Download
          </a>
        ) : (
          <span className="shrink-0 inline-flex items-center h-9 px-4 rounded-full border border-border-subtle text-text-tertiary text-sm">
            {loading ? "Loading…" : "Not available yet"}
          </span>
        )}
      </div>
    </section>
  );
}
