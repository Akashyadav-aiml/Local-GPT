"use client";

import { useEffect, useId, useState } from "react";
import clsx from "clsx";
import { PIN_DURATIONS } from "@/lib/message-marks";

/**
 * WhatsApp's "Choose how long your pin lasts": 24 hours, 7 days (default) or
 * 30 days. The pin is sent to the chat, so everyone in it sees it.
 */
export default function PinDurationDialog({
  busy = false,
  onCancel,
  onConfirm,
}: {
  busy?: boolean;
  onCancel: () => void;
  onConfirm: (durationSecs: number) => void;
}) {
  const [secs, setSecs] = useState<number>(PIN_DURATIONS[1].secs);
  const titleId = useId();

  // Esc closes the dialog, not the chat: the widget's window-level Esc only
  // acts on an unclaimed key.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        onCancel();
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onCancel]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onCancel}
      role="presentation"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[380px] rounded-lg bg-wa-panel shadow-2xl p-5 animate-[wa-menu-in_120ms_ease-out]"
      >
        <h2 id={titleId} className="text-[16px] font-medium text-wa-text">
          Choose how long your pin lasts
        </h2>
        <p className="mt-1 text-[13px] text-wa-text-muted">
          Everyone in this chat will see it. You can unpin at any time.
        </p>
        <div role="radiogroup" className="mt-4 space-y-1">
          {PIN_DURATIONS.map((d) => (
            <label
              key={d.secs}
              className="flex items-center gap-3 px-2 py-2 rounded-md cursor-pointer hover:bg-wa-hover text-[14px] text-wa-text"
            >
              <input
                type="radio"
                name="pin-duration"
                checked={secs === d.secs}
                onChange={() => setSecs(d.secs)}
                className="accent-[var(--wa-primary)] w-4 h-4"
              />
              {d.label}
            </label>
          ))}
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="px-4 py-2 rounded text-[14px] font-medium text-wa-text-muted hover:bg-wa-hover transition-colors"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => onConfirm(secs)}
            className={clsx(
              "px-4 py-2 rounded text-[14px] font-medium text-status-online hover:bg-wa-hover transition-colors",
              busy && "opacity-50 cursor-wait"
            )}
          >
            Pin
          </button>
        </div>
      </div>
    </div>
  );
}
