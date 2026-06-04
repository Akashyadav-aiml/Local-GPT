"use client";

/**
 * Anti-flicker branded route loader for Next.js route-level `loading.tsx`
 * Suspense boundaries (route transitions + first page load).
 *
 * Reuses the existing 4XBO splash (<BrandedLoader/> — logo + spinner +
 * "Loading 4XBO…") instead of skeletons, so a page that isn't ready shows the
 * branded screen rather than partially-rendered cards.
 *
 * Anti-flicker: renders nothing for `delayMs` (default 250ms). Fast
 * navigations resolve before the delay elapses, so the loader never flashes;
 * only genuinely slow loads (> delay) reveal the splash. The boundary unmounts
 * the instant the page is ready, so there is no skeleton/empty-state in between.
 *
 * Presentation only — no data fetching, routing, or side effects beyond one
 * local timer. `bg-bg-base` (inherited from BrandedLoader) prevents white
 * flashes on Android/web.
 */

import { useEffect, useState } from "react";
import { BrandedLoader } from "@/components/ui/AppBootScreen";

export default function RouteLoader({
  delayMs = 250,
  label,
}: {
  delayMs?: number;
  label?: string;
}) {
  const [show, setShow] = useState(false);
  useEffect(() => {
    const id = window.setTimeout(() => setShow(true), delayMs);
    return () => window.clearTimeout(id);
  }, [delayMs]);

  if (!show) return null;
  // Fills the content area (sidebar/topbar persist during route changes) and
  // stays centered; min-height guarantees a sensible splash even in short panes.
  return <BrandedLoader label={label} className="h-full w-full min-h-[60vh]" />;
}
