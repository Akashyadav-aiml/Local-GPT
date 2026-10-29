"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * A left pane whose width the user drags, as in WhatsApp Web: a share (%) of
 * the container, remembered on this device (localStorage). Double-click or
 * Home on the divider puts the default back; arrow keys nudge it.
 *
 * Pixel limits keep both panes usable at any window size: the pane is never
 * narrower than `minPx`, and the space to its right never under `minRestPx`.
 */
export function useResizablePane({
  storageKey,
  defaultPct,
  minPx,
  minRestPx,
  stepPct = 2,
}: {
  storageKey: string;
  defaultPct: number;
  minPx: number;
  minRestPx: number;
  stepPct?: number;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [pct, setPct] = useState(defaultPct);
  const [dragging, setDragging] = useState(false);
  // The latest width for pointerup, which runs before React re-renders.
  const pctRef = useRef(defaultPct);

  // The share that keeps both panes within their pixel limits right now.
  const clamp = useCallback(
    (v: number) => {
      const width = containerRef.current?.getBoundingClientRect().width || 0;
      if (!width) return v;
      const min = (minPx / width) * 100;
      const max = Math.max(min, ((width - minRestPx) / width) * 100);
      return Math.min(max, Math.max(min, v));
    },
    [minPx, minRestPx]
  );

  const apply = useCallback((v: number) => {
    pctRef.current = v;
    setPct(v);
  }, []);

  const save = useCallback(
    (v: number) => {
      try {
        if (Math.abs(v - defaultPct) < 0.5) window.localStorage.removeItem(storageKey);
        else window.localStorage.setItem(storageKey, v.toFixed(1));
      } catch {
        // Private mode / storage full: the width just isn't remembered.
      }
    },
    [defaultPct, storageKey]
  );

  useEffect(() => {
    let saved: number | null = null;
    try {
      const raw = window.localStorage.getItem(storageKey);
      saved = raw == null ? null : Number(raw);
    } catch {
      saved = null;
    }
    if (saved != null && Number.isFinite(saved) && saved > 0 && saved < 100) apply(saved);
  }, [storageKey, apply]);

  // While dragging, the whole page shows the resize cursor and doesn't
  // select text under the pointer.
  useEffect(() => {
    if (!dragging) return;
    const body = document.body.style;
    const prev = { cursor: body.cursor, userSelect: body.userSelect };
    body.cursor = "col-resize";
    body.userSelect = "none";
    return () => {
      body.cursor = prev.cursor;
      body.userSelect = prev.userSelect;
    };
  }, [dragging]);

  const reset = useCallback(() => {
    apply(defaultPct);
    save(defaultPct);
  }, [apply, defaultPct, save]);

  const separatorProps = {
    role: "separator" as const,
    "aria-orientation": "vertical" as const,
    "aria-label": "Resize chat list (double-click to reset)",
    "aria-valuenow": Math.round(pct),
    "aria-valuemin": 0,
    "aria-valuemax": 100,
    tabIndex: 0,
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      setDragging(true);
    },
    onPointerMove: (e: React.PointerEvent<HTMLElement>) => {
      if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect?.width) return;
      apply(clamp(((e.clientX - rect.left) / rect.width) * 100));
    },
    onPointerUp: (e: React.PointerEvent<HTMLElement>) => {
      if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
      e.currentTarget.releasePointerCapture(e.pointerId);
      setDragging(false);
      save(pctRef.current);
    },
    onPointerCancel: () => {
      setDragging(false);
      save(pctRef.current);
    },
    onDoubleClick: reset,
    onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
      let next: number | null = null;
      if (e.key === "ArrowLeft") next = clamp(pctRef.current - stepPct);
      else if (e.key === "ArrowRight") next = clamp(pctRef.current + stepPct);
      else if (e.key === "Home") next = defaultPct;
      if (next == null) return;
      e.preventDefault();
      apply(next);
      save(next);
    },
  };

  return { containerRef, pct, dragging, separatorProps };
}
