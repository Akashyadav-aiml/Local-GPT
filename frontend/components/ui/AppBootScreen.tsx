"use client";

/**
 * Branded 4XBO loading experience.
 *
 *  - <AppBootScreen/>   full-screen startup loader (used by AuthGate while the
 *                       session check is in flight).
 *  - <BrandedLoader/>   fills its parent container; reused for in-app areas
 *                       that are still resolving state (e.g. the WhatsApp panel
 *                       before the company-session is confirmed).
 *
 * Purely presentational — no data fetching, no side effects beyond a local
 * text-rotation interval. Lightweight (CSS animations + one timer).
 */

import { useEffect, useState } from "react";

const PHRASES = ["Loading 4XBO…", "Connecting services…", "Preparing workspace…"];

function useRotatingPhrase(active: boolean) {
  const [i, setI] = useState(0);
  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => setI((n) => (n + 1) % PHRASES.length), 1400);
    return () => window.clearInterval(id);
  }, [active]);
  return PHRASES[i];
}

function Brand({ size = 64 }: { size?: number }) {
  return (
    <div className="relative" style={{ width: size, height: size }}>
      {/* Spinning accent ring around the logo. */}
      <span
        className="absolute inset-0 rounded-2xl border-2 border-transparent border-t-text-accent border-r-text-accent animate-spin"
        style={{ animationDuration: "0.9s" }}
        aria-hidden
      />
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src="/icons/icon.jpg"
        alt="4XBO"
        className="absolute inset-1 rounded-xl object-cover"
        style={{ width: size - 8, height: size - 8 }}
      />
    </div>
  );
}

export function BrandedLoader({
  label,
  className = "",
}: {
  label?: string;
  className?: string;
}) {
  const rotating = useRotatingPhrase(!label);
  const text = label ?? rotating;
  return (
    <div
      className={`flex flex-col items-center justify-center gap-4 bg-bg-base ${className}`}
      role="status"
      aria-live="polite"
    >
      <div className="app-boot-fade flex flex-col items-center gap-4">
        <Brand />
        <div className="flex flex-col items-center gap-2">
          <span className="text-sm font-medium text-text-secondary tabular-nums">{text}</span>
          <span className="inline-flex gap-1" aria-hidden>
            <Dot delay="0ms" />
            <Dot delay="150ms" />
            <Dot delay="300ms" />
          </span>
        </div>
      </div>
      <style jsx>{`
        .app-boot-fade {
          animation: app-boot-in 280ms ease-out;
        }
        @keyframes app-boot-in {
          from {
            opacity: 0;
            transform: translateY(6px);
          }
          to {
            opacity: 1;
            transform: translateY(0);
          }
        }
      `}</style>
    </div>
  );
}

function Dot({ delay }: { delay: string }) {
  return (
    <span
      className="w-1.5 h-1.5 rounded-full bg-text-accent/70 animate-pulse"
      style={{ animationDelay: delay, animationDuration: "1s" }}
    />
  );
}

export default function AppBootScreen() {
  return <BrandedLoader className="h-screen w-screen" />;
}
