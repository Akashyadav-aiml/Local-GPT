"use client";

import { useEffect, useState } from "react";

/**
 * SSR-safe media-query hook. Returns `false` until mounted on the client to
 * avoid hydration mismatches, then tracks the query's match state by
 * subscribing to `change` events on the MediaQueryList.
 */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState<boolean>(false);

  useEffect(() => {
    if (typeof window === "undefined" || !("matchMedia" in window)) {
      return;
    }

    const mediaQueryList = window.matchMedia(query);

    // Sync immediately in case the query already matches at mount time.
    setMatches(mediaQueryList.matches);

    const handleChange = (event: MediaQueryListEvent) => {
      setMatches(event.matches);
    };

    mediaQueryList.addEventListener("change", handleChange);

    return () => {
      mediaQueryList.removeEventListener("change", handleChange);
    };
  }, [query]);

  return matches;
}
