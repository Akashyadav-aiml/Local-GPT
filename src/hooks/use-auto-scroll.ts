"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

/**
 * Distance (px) from the bottom within which we still consider the user
 * "pinned" to the latest content. A small slack avoids the pin flickering off
 * on sub-pixel scroll rounding while streaming.
 */
const PIN_THRESHOLD_PX = 64;

/** SSR-safe layout effect (falls back to a no-op effect on the server). */
const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

export interface UseAutoScrollResult<T extends HTMLElement> {
  /** Attach to the scrollable container element. */
  scrollRef: React.RefObject<T | null>;
  /** True while the viewport is at (or near) the bottom of the content. */
  isPinned: boolean;
  /** Programmatically scroll to the bottom (smooth by default). */
  scrollToBottom: (behavior?: ScrollBehavior) => void;
}

/**
 * Keeps a scroll container pinned to the bottom as its content grows (e.g. while
 * tokens stream in), but yields control the moment the user scrolls up. The
 * `deps` array should change whenever measurable content changes (message count,
 * streaming text length, …) so the hook can re-pin if appropriate.
 *
 * SSR-safe: all DOM access is guarded and runs only in layout/effect phases.
 */
export function useAutoScroll<T extends HTMLElement = HTMLDivElement>(
  deps: ReadonlyArray<unknown> = [],
): UseAutoScrollResult<T> {
  const scrollRef = useRef<T | null>(null);
  const [isPinned, setIsPinned] = useState(true);
  // Mirror `isPinned` in a ref so effects can read the latest value without
  // adding it to their dependency arrays (which would re-pin spuriously).
  const pinnedRef = useRef(true);

  const computePinned = useCallback((el: T): boolean => {
    const distanceFromBottom =
      el.scrollHeight - el.scrollTop - el.clientHeight;
    return distanceFromBottom <= PIN_THRESHOLD_PX;
  }, []);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
    pinnedRef.current = true;
    setIsPinned(true);
  }, []);

  // Track the user's scroll position to maintain the pinned flag.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const handleScroll = () => {
      const pinned = computePinned(el);
      pinnedRef.current = pinned;
      setIsPinned((prev) => (prev === pinned ? prev : pinned));
    };

    el.addEventListener("scroll", handleScroll, { passive: true });
    // Initialize from the current position.
    handleScroll();
    return () => el.removeEventListener("scroll", handleScroll);
  }, [computePinned]);

  // When tracked content grows, re-pin to the bottom if the user was pinned.
  useIsomorphicLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (pinnedRef.current) {
      el.scrollTop = el.scrollHeight;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  return { scrollRef, isPinned, scrollToBottom };
}
