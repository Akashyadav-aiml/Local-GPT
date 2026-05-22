"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { Minus, Square, Maximize2, X, MessageSquare } from "lucide-react";

type WindowPrefs = {
  x: number;
  y: number;
  w: number;
  h: number;
  maximized: boolean;
};

const STORAGE_KEY = "chatWindow:v2";
const MIN_W = 380;
const MIN_H = 420;
const TITLE_H = 40;
const TASKBAR_H = 36;

function clamp(n: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, n));
}

function loadPrefs(fallback: WindowPrefs): WindowPrefs {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const p = JSON.parse(raw);
    return {
      x: Number(p.x) || fallback.x,
      y: Number(p.y) || fallback.y,
      w: clamp(Number(p.w) || fallback.w, MIN_W, 4000),
      h: clamp(Number(p.h) || fallback.h, MIN_H, 4000),
      maximized: !!p.maximized,
    };
  } catch {
    return fallback;
  }
}

function savePrefs(p: WindowPrefs) {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(p));
}

export default function WhatsAppWindow({
  open,
  onClose,
  unreadCount,
  preferredWidth,
  children,
}: {
  open: boolean;
  onClose: () => void;
  unreadCount: number;
  preferredWidth: number;
  children: React.ReactNode;
}) {
  const [hydrated, setHydrated] = useState(false);
  const [minimized, setMinimized] = useState(false);
  const [prefs, setPrefs] = useState<WindowPrefs>({
    x: 80,
    y: 80,
    w: preferredWidth,
    h: 640,
    maximized: false,
  });
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
  const resizeRef = useRef<{ startX: number; startY: number; origW: number; origH: number } | null>(null);
  const winRef = useRef<HTMLDivElement>(null);

  // Hydrate from localStorage AFTER mount (SSR safety). First-time default
  // is full-screen so the WhatsApp window matches the portal layout.
  useEffect(() => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const defaultW = Math.min(preferredWidth, vw - 80);
    const defaultH = Math.min(640, vh - 80);
    const fallback: WindowPrefs = {
      x: Math.max(20, vw - defaultW - 24),
      y: Math.max(20, vh - defaultH - 40),
      w: defaultW,
      h: defaultH,
      maximized: true,
    };
    setPrefs(loadPrefs(fallback));
    setHydrated(true);
  }, [preferredWidth]);

  // Persist.
  useEffect(() => {
    if (hydrated) savePrefs(prefs);
  }, [prefs, hydrated]);

  // Keep window inside viewport when the page is resized.
  useEffect(() => {
    function onResize() {
      setPrefs((p) => {
        if (p.maximized) return p;
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        return {
          ...p,
          x: clamp(p.x, 0, Math.max(0, vw - p.w)),
          y: clamp(p.y, 0, Math.max(0, vh - p.h)),
          w: Math.min(p.w, vw - 8),
          h: Math.min(p.h, vh - 8),
        };
      });
    }
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Drag handlers (mouse-only is fine for desktop WhatsApp-Web style).
  const onDragMove = useCallback((e: MouseEvent) => {
    const d = dragRef.current;
    if (!d) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    setPrefs((p) => ({
      ...p,
      x: clamp(d.origX + (e.clientX - d.startX), 0, Math.max(0, vw - p.w)),
      y: clamp(d.origY + (e.clientY - d.startY), 0, Math.max(0, vh - p.h)),
    }));
  }, []);
  const onDragEnd = useCallback(() => {
    dragRef.current = null;
    document.removeEventListener("mousemove", onDragMove);
    document.removeEventListener("mouseup", onDragEnd);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  }, [onDragMove]);
  const onDragStart = useCallback(
    (e: React.MouseEvent) => {
      if (prefs.maximized || minimized) return;
      // Ignore drag if click landed on a control button inside the header.
      if ((e.target as HTMLElement).closest("[data-window-control]")) return;
      dragRef.current = {
        startX: e.clientX,
        startY: e.clientY,
        origX: prefs.x,
        origY: prefs.y,
      };
      document.addEventListener("mousemove", onDragMove);
      document.addEventListener("mouseup", onDragEnd);
      document.body.style.cursor = "grabbing";
      document.body.style.userSelect = "none";
    },
    [prefs.maximized, prefs.x, prefs.y, minimized, onDragMove, onDragEnd]
  );

  // Resize handlers (bottom-right corner).
  const onResizeMove = useCallback((e: MouseEvent) => {
    const r = resizeRef.current;
    if (!r) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    setPrefs((p) => ({
      ...p,
      w: clamp(r.origW + (e.clientX - r.startX), MIN_W, vw - p.x - 4),
      h: clamp(r.origH + (e.clientY - r.startY), MIN_H, vh - p.y - 4),
    }));
  }, []);
  const onResizeEnd = useCallback(() => {
    resizeRef.current = null;
    document.removeEventListener("mousemove", onResizeMove);
    document.removeEventListener("mouseup", onResizeEnd);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  }, [onResizeMove]);
  const onResizeStart = useCallback(
    (e: React.MouseEvent) => {
      if (prefs.maximized || minimized) return;
      e.preventDefault();
      e.stopPropagation();
      resizeRef.current = {
        startX: e.clientX,
        startY: e.clientY,
        origW: prefs.w,
        origH: prefs.h,
      };
      document.addEventListener("mousemove", onResizeMove);
      document.addEventListener("mouseup", onResizeEnd);
      document.body.style.cursor = "nwse-resize";
      document.body.style.userSelect = "none";
    },
    [prefs.maximized, prefs.w, prefs.h, minimized, onResizeMove, onResizeEnd]
  );

  const toggleMax = useCallback(() => {
    setPrefs((p) => ({ ...p, maximized: !p.maximized }));
  }, []);

  // Double-click on title bar toggles maximize (windows convention).
  const onTitleDoubleClick = useCallback(
    (e: React.MouseEvent) => {
      if ((e.target as HTMLElement).closest("[data-window-control]")) return;
      toggleMax();
    },
    [toggleMax]
  );

  if (!open && !minimized) return null;

  // Minimized: floating "taskbar" tab at bottom-right.
  if (minimized) {
    return (
      <button
        type="button"
        onClick={() => setMinimized(false)}
        className="fixed bottom-4 right-4 z-40 inline-flex items-center gap-2 h-9 px-3 rounded-md bg-wa-header text-wa-text border border-wa-divider shadow-lg hover:bg-wa-out transition-colors"
        title="Restore Messages window"
        aria-label="Restore Messages window"
      >
        <MessageSquare size={14} />
        <span className="text-sm font-medium">Messages</span>
        {unreadCount > 0 && (
          <span className="ml-1 bg-status-online text-wa-text text-[10px] font-semibold rounded-full min-w-[18px] h-4 px-1.5 inline-flex items-center justify-center">
            {unreadCount > 99 ? "99+" : unreadCount}
          </span>
        )}
      </button>
    );
  }

  // Compute window style.
  const winStyle: React.CSSProperties = prefs.maximized
    ? { left: 0, top: 0, width: "100vw", height: "100vh", borderRadius: 0 }
    : { left: prefs.x, top: prefs.y, width: prefs.w, height: prefs.h };

  return (
    <div
      ref={winRef}
      role="dialog"
      aria-label="WhatsApp messages"
      className={clsx(
        "fixed z-30 flex flex-col bg-wa-panel border border-wa-divider shadow-2xl overflow-hidden",
        !prefs.maximized && "rounded-lg"
      )}
      style={winStyle}
    >
      {/* Title bar — drag + window controls. */}
      <div
        onMouseDown={onDragStart}
        onDoubleClick={onTitleDoubleClick}
        className={clsx(
          "shrink-0 flex items-center justify-between gap-2 px-3 bg-wa-header border-b border-wa-divider select-none",
          !prefs.maximized && !minimized && "cursor-grab active:cursor-grabbing"
        )}
        style={{ height: TITLE_H }}
      >
        <div className="flex items-center gap-2 text-wa-text">
          <MessageSquare size={16} />
          <span className="text-sm font-medium">Messages</span>
          {unreadCount > 0 && (
            <span className="ml-1 bg-status-online text-wa-text text-[10px] font-semibold rounded-full min-w-[18px] h-4 px-1.5 inline-flex items-center justify-center">
              {unreadCount > 99 ? "99+" : unreadCount}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          <WinBtn
            label="Minimize"
            onClick={() => setMinimized(true)}
          >
            <Minus size={14} />
          </WinBtn>
          <WinBtn
            label={prefs.maximized ? "Restore" : "Maximize"}
            onClick={toggleMax}
          >
            {prefs.maximized ? <Square size={12} /> : <Maximize2 size={12} />}
          </WinBtn>
          <WinBtn label="Close" onClick={onClose} variant="danger">
            <X size={14} />
          </WinBtn>
        </div>
      </div>

      {/* Body */}
      <div className="flex-1 min-h-0 flex">{children}</div>

      {/* Bottom-right resize handle */}
      {!prefs.maximized && (
        <div
          onMouseDown={onResizeStart}
          title="Drag to resize"
          aria-label="Resize"
          className="absolute bottom-0 right-0 w-4 h-4 cursor-nwse-resize"
          style={{
            backgroundImage:
              "linear-gradient(135deg, transparent 0%, transparent 50%, var(--wa-text-muted) 50%, var(--wa-text-muted) 60%, transparent 60%, transparent 75%, var(--wa-text-muted) 75%, var(--wa-text-muted) 85%, transparent 85%)",
          }}
        />
      )}
    </div>
  );
}

function WinBtn({
  label,
  onClick,
  variant = "default",
  children,
}: {
  label: string;
  onClick: () => void;
  variant?: "default" | "danger";
  children: React.ReactNode;
}) {
  return (
    <button
      data-window-control
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      className={clsx(
        "inline-flex items-center justify-center w-7 h-7 rounded transition-colors text-wa-text-muted hover:text-wa-text",
        variant === "danger" ? "hover:bg-status-offline" : "hover:bg-wa-hover"
      )}
    >
      {children}
    </button>
  );
}
