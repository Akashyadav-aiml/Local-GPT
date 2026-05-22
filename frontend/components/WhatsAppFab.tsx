"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { MessageSquare, Settings, RotateCcw } from "lucide-react";

type Corner = "bl" | "br" | "tl" | "tr";

type FabPrefs = {
  size: number;     // button diameter px
  offset: number;   // distance from edge px
  corner: Corner;   // anchor corner
  iconScale: number;// 0.45–0.75 (icon vs button)
};

const STORAGE_KEY = "chatFab:v1";
const DEFAULTS: FabPrefs = { size: 56, offset: 24, corner: "br", iconScale: 0.55 };
const MIN_SIZE = 40;
const MAX_SIZE = 96;
const MIN_OFFSET = 8;
const MAX_OFFSET = 64;
const MIN_SCALE = 0.4;
const MAX_SCALE = 0.75;

function clamp(n: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, n));
}

function loadPrefs(): FabPrefs {
  if (typeof window === "undefined") return DEFAULTS;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULTS;
    const p = JSON.parse(raw);
    return {
      size: clamp(Number(p.size) || DEFAULTS.size, MIN_SIZE, MAX_SIZE),
      offset: clamp(Number(p.offset) || DEFAULTS.offset, MIN_OFFSET, MAX_OFFSET),
      corner: (["bl", "br", "tl", "tr"] as Corner[]).includes(p.corner) ? p.corner : DEFAULTS.corner,
      iconScale: clamp(Number(p.iconScale) || DEFAULTS.iconScale, MIN_SCALE, MAX_SCALE),
    };
  } catch {
    return DEFAULTS;
  }
}

function savePrefs(p: FabPrefs) {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(p));
}

export default function WhatsAppFab({
  unreadCount,
  onToggle,
  hideBadge,
}: {
  unreadCount: number;
  onToggle: () => void;
  hideBadge?: boolean;
}) {
  const [prefs, setPrefs] = useState<FabPrefs>(DEFAULTS);
  const [hydrated, setHydrated] = useState(false);
  const [open, setOpen] = useState(false);
  const popRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setPrefs(loadPrefs());
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (hydrated) savePrefs(prefs);
  }, [prefs, hydrated]);

  // Close popover on outside click.
  useEffect(() => {
    if (!open) return;
    function onDoc(e: MouseEvent) {
      if (!popRef.current?.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  const fabStyle = useMemo<React.CSSProperties>(() => {
    const base: React.CSSProperties = {
      width: prefs.size,
      height: prefs.size,
    };
    switch (prefs.corner) {
      case "br": return { ...base, bottom: prefs.offset, right: prefs.offset };
      case "bl": return { ...base, bottom: prefs.offset, left: prefs.offset };
      case "tr": return { ...base, top: prefs.offset, right: prefs.offset };
      case "tl": return { ...base, top: prefs.offset, left: prefs.offset };
    }
  }, [prefs]);

  const popStyle = useMemo<React.CSSProperties>(() => {
    // Place the popover on the inner side of the FAB so it doesn't clip.
    const gap = prefs.size + prefs.offset + 8;
    switch (prefs.corner) {
      case "br": return { bottom: prefs.offset, right: gap };
      case "bl": return { bottom: prefs.offset, left: gap };
      case "tr": return { top: prefs.offset, right: gap };
      case "tl": return { top: prefs.offset, left: gap };
    }
  }, [prefs]);

  const iconPx = Math.round(prefs.size * prefs.iconScale);

  function set<K extends keyof FabPrefs>(key: K, val: FabPrefs[K]) {
    setPrefs((p) => ({ ...p, [key]: val }));
  }

  return (
    <>
      <button
        onClick={onToggle}
        style={fabStyle}
        className="fixed z-30 rounded-full bg-text-accent text-bg-base flex items-center justify-center hover:opacity-90 transition-opacity"
        title="Messages — right-click to adjust"
        aria-label="Open messages"
        onContextMenu={(e) => {
          e.preventDefault();
          setOpen((v) => !v);
        }}
      >
        <MessageSquare size={iconPx} />
        {unreadCount > 0 && !hideBadge && (
          <span className="absolute -top-1 -right-1 bg-text-accent text-bg-base text-[10px] font-semibold rounded-full min-w-5 h-5 px-1.5 flex items-center justify-center border-2 border-bg-base">
            {unreadCount > 99 ? "99+" : unreadCount}
          </span>
        )}

        {/* Gear — hover-revealed, opens the adjust popover. */}
        <span
          role="button"
          tabIndex={0}
          aria-label="Adjust button"
          title="Adjust button"
          onClick={(e) => {
            e.stopPropagation();
            setOpen((v) => !v);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              e.stopPropagation();
              setOpen((v) => !v);
            }
          }}
          className="absolute -bottom-1 -left-1 w-6 h-6 rounded-full bg-bg-elevated border border-border-subtle flex items-center justify-center text-text-secondary opacity-0 hover:opacity-100 focus-within:opacity-100 group-hover:opacity-100 transition-opacity"
          style={{ opacity: open ? 1 : undefined }}
        >
          <Settings size={12} />
        </span>
      </button>

      {open && (
        <div
          ref={popRef}
          role="dialog"
          aria-label="Adjust messages button"
          style={popStyle}
          className="fixed z-40 w-72 bg-bg-surface border border-border-subtle rounded-lg p-4 space-y-4 shadow-xl"
        >
          <div className="flex items-center justify-between">
            <div className="text-xs font-semibold uppercase tracking-wider text-text-secondary">
              Adjust button
            </div>
            <button
              type="button"
              onClick={() => setPrefs(DEFAULTS)}
              className="inline-flex items-center gap-1 text-[11px] text-text-tertiary hover:text-text-primary transition-colors"
              title="Reset to defaults"
            >
              <RotateCcw size={11} /> Reset
            </button>
          </div>

          <Slider
            label="Size"
            value={prefs.size}
            unit="px"
            min={MIN_SIZE}
            max={MAX_SIZE}
            step={2}
            onChange={(v) => set("size", v)}
          />
          <Slider
            label="Distance from edge"
            value={prefs.offset}
            unit="px"
            min={MIN_OFFSET}
            max={MAX_OFFSET}
            step={2}
            onChange={(v) => set("offset", v)}
          />
          <Slider
            label="Icon size"
            value={Math.round(prefs.iconScale * 100)}
            unit="%"
            min={Math.round(MIN_SCALE * 100)}
            max={Math.round(MAX_SCALE * 100)}
            step={5}
            onChange={(v) => set("iconScale", clamp(v / 100, MIN_SCALE, MAX_SCALE))}
          />

          <div>
            <div className="text-[11px] font-semibold uppercase tracking-wider text-text-secondary mb-1.5">
              Corner
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              <CornerBtn current={prefs.corner} value="tl" label="Top left" onPick={(v) => set("corner", v)} />
              <CornerBtn current={prefs.corner} value="tr" label="Top right" onPick={(v) => set("corner", v)} />
              <CornerBtn current={prefs.corner} value="bl" label="Bottom left" onPick={(v) => set("corner", v)} />
              <CornerBtn current={prefs.corner} value="br" label="Bottom right" onPick={(v) => set("corner", v)} />
            </div>
          </div>

          <p className="text-[11px] text-text-tertiary leading-relaxed">
            Right-click the button anytime to reopen this panel. Settings persist in this browser.
          </p>
        </div>
      )}
    </>
  );
}

function Slider({
  label,
  value,
  unit,
  min,
  max,
  step,
  onChange,
}: {
  label: string;
  value: number;
  unit: string;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
}) {
  return (
    <label className="block">
      <div className="flex items-center justify-between mb-1">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-text-secondary">
          {label}
        </span>
        <span className="text-xs text-text-tertiary tabular-nums">{value}{unit}</span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full accent-[var(--text-accent)] cursor-pointer"
      />
    </label>
  );
}

function CornerBtn({
  current,
  value,
  label,
  onPick,
}: {
  current: Corner;
  value: Corner;
  label: string;
  onPick: (v: Corner) => void;
}) {
  const active = current === value;
  return (
    <button
      type="button"
      onClick={() => onPick(value)}
      aria-pressed={active}
      className={clsx(
        "text-xs px-2 py-1.5 rounded-md border transition-colors",
        active
          ? "bg-text-accent border-text-accent text-bg-base font-medium"
          : "bg-bg-base border-border-subtle text-text-secondary hover:bg-bg-elevated hover:text-text-primary"
      )}
    >
      {label}
    </button>
  );
}
