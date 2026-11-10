"use client";

import { useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { ChevronDown, Pin } from "lucide-react";
import { markedMessageText, type PinnedMessage } from "@/lib/message-marks";
import { useSelfDigits } from "@/lib/company-session";

/**
 * WhatsApp's pinned-message bar under the chat header. Shows one pin at a
 * time; the bars on the left show which one (a single full bar for one pin),
 * and a tap jumps to the shown message and moves the bar on to the next pin,
 * as WhatsApp does. The ⌄ on the right opens WhatsApp's pin menu: Go to
 * message, and Unpin for writers.
 */
export default function PinnedBanner({
  pins,
  isGroup,
  onJump,
  onUnpin,
}: {
  pins: PinnedMessage[];
  isGroup: boolean;
  onJump: (messageId: string) => void;
  /** Writers only; absent hides Unpin in the menu. */
  onUnpin?: (messageId: string) => void;
}) {
  const selfDigits = useSelfDigits();
  const [index, setIndex] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setIndex((i) => (i < pins.length ? i : 0));
  }, [pins.length]);

  // Close on an outside click, and claim Escape on `document` so the inbox's
  // window-level Esc doesn't also close the chat.
  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  if (!pins.length) return null;
  const pin = pins[Math.min(index, pins.length - 1)];
  const text = pin.found ? markedMessageText(pin, selfDigits) : "Pinned message";
  const who = !pin.found ? null : pin.fromMe ? "You" : isGroup ? pin.senderName : null;

  return (
    <div className="relative shrink-0 flex items-center gap-2.5 pl-3 pr-1.5 py-1.5 bg-wa-header border-b border-wa-divider">
      <div className="flex flex-col gap-0.5 h-8 shrink-0" aria-hidden>
        {pins.map((p, i) => (
          <span
            key={p.messageId}
            className={clsx(
              "w-[3px] flex-1 rounded-full",
              i === index ? "bg-wa-text" : "bg-wa-text-muted/50"
            )}
          />
        ))}
      </div>
      <button
        type="button"
        onClick={() => {
          onJump(pin.messageId);
          if (pins.length > 1) setIndex((i) => (i + 1) % pins.length);
        }}
        className="flex-1 min-w-0 flex items-center gap-3 text-left rounded-md px-1 py-1.5 hover:bg-wa-hover transition-colors"
        title={pin.pinnedBy ? `Pinned by ${pin.pinnedBy}` : "Pinned message"}
        aria-label={`Pinned message ${index + 1} of ${pins.length}: ${text}`}
      >
        <Pin size={18} className="shrink-0 text-wa-text-muted" />
        <span className="min-w-0 truncate text-[14px] text-wa-text-muted">
          {who ? <span>{who}: </span> : null}
          {text}
        </span>
      </button>
      <div ref={menuRef} className="relative shrink-0">
        <button
          type="button"
          onClick={() => setMenuOpen((v) => !v)}
          className="min-w-9 min-h-9 inline-flex items-center justify-center rounded-full text-wa-text-muted hover:text-wa-text hover:bg-wa-hover transition-colors"
          title="Pin options"
          aria-label="Pin options"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
        >
          <ChevronDown size={20} />
        </button>
        {menuOpen ? (
          <div
            role="menu"
            className="absolute right-0 top-full mt-1 z-30 min-w-[180px] rounded-md bg-wa-panel border border-wa-divider shadow-lg py-1.5 animate-[wa-menu-in_120ms_ease-out]"
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                onJump(pin.messageId);
              }}
              className="block w-full text-left px-4 py-2 text-[14px] text-wa-text hover:bg-wa-hover transition-colors"
            >
              Go to message
            </button>
            {onUnpin ? (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  onUnpin(pin.messageId);
                }}
                className="block w-full text-left px-4 py-2 text-[14px] text-wa-text hover:bg-wa-hover transition-colors"
              >
                Unpin
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
